import { randomBytes } from "node:crypto";
import type http from "node:http";
import zlib from "node:zlib";

import type { RepoPolicy } from "./github-rules.js";
import { isProtected } from "./github-rules.js";

/**
 * Somnio's GitHub access for git, the same for every agent's process, without touching the
 * person's git config: per-process GIT_CONFIG_* variables (git 2.31+) rewrite github.com URLs
 * (insteadOf, so fetches, clones and pushes alike) to Somnio's git gateway on its own server.
 * The gateway applies the person's rules (no access, read-only, protected branches) and talks to
 * GitHub with Somnio's token, which never reaches the session: the session only holds its run
 * token, sent in a header git adds for the gateway's URL alone, so it shows in no URL or log line.
 */

export const GIT_PATH = "/git";
/** The header that names the calling session (its run token) on the gateway's requests. */
export const RUN_HEADER = "x-somnio-run";

/**
 * github.com URL prefixes git rewrites to the gateway. Forms not listed here (another user name,
 * upper-case host) go straight to GitHub, where they get no Somnio credential: the person's own
 * helpers are reset for https://github.com.
 */
export const GITHUB_PREFIXES = [
  "https://github.com/",
  "https://github.com:443/",
  "https://github.com./",
  "https://github.com.:443/",
  "https://www.github.com/",
  "https://git@github.com/",
  "https://x-access-token@github.com/",
  "http://github.com/",
  "http://github.com:80/",
  "http://github.com./",
  "http://www.github.com/",
  "git://github.com/",
  "git@github.com:",
  "git@github.com.:",
  "github.com:",
  "ssh://git@github.com/",
  "ssh://git@github.com:22/",
  "ssh://git@github.com./",
  "ssh://github.com/",
  "git+ssh://git@github.com/",
  "ssh+git://git@github.com/",
];

/**
 * Variables that give a process Somnio's git access. Appends to GIT_CONFIG_COUNT entries the person
 * set themselves. `base` is Somnio's HTTP origin, `token` the session's run token.
 */
export function gitAccessEnv(env: Record<string, string>, base: string, token: string): Record<string, string> {
  const gw = `${base}${GIT_PATH}/`;
  const pairs: [string, string][] = [
    // An empty helper resets the person's own helpers for github.com, so a URL form the gateway
    // doesn't catch gets no credential instead of going around the rules.
    ["credential.https://github.com.helper", ""],
    [`http.${gw}.extraHeader`, `${RUN_HEADER}: ${token}`],
    ...GITHUB_PREFIXES.map((p): [string, string] => [`url.${gw}.insteadOf`, p]),
  ];
  const n = Math.max(0, Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0);
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(n + pairs.length) };
  pairs.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = k;
    out[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  return out;
}

/** owner/name from a gateway path ("owner/name.git/info/refs"); undefined for anything else. */
export function repoOfPath(p: string | undefined): string | undefined {
  const m = (p ?? "").replace(/^\/+/, "").match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/|$)/);
  if (!m || [m[1], m[2]].some((x) => x === "." || x === "..")) return undefined;
  return `${m[1]}/${m[2]}`;
}

// ---------------------------------------------------------------------------------------------
// pkt-line (git's wire framing) for the push gateway.

export function pkt(data: string | Buffer): Buffer {
  const body = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0"), "ascii"), body]);
}

export interface RefUpdate {
  old: string;
  new: string;
  ref: string;
}

export interface ParsedCommands {
  /** The flush packet that ends the commands has arrived. */
  done: boolean;
  /** The request isn't a command list Somnio can read: it is refused whole. */
  bad?: string;
  updates: RefUpdate[];
  caps: string[];
  /** Bytes up to and including the flush packet. */
  length: number;
}

/**
 * The ref updates at the start of a receive-pack request, read strictly: shallow lines and
 * commands only, up to the flush packet. Anything else is `bad`.
 */
export function parseCommands(buf: Buffer): ParsedCommands {
  const updates: RefUpdate[] = [];
  let caps: string[] = [];
  let i = 0;
  const bad = (why: string): ParsedCommands => ({ done: false, bad: why, updates, caps, length: i });
  while (i + 4 <= buf.length) {
    const hex = buf.subarray(i, i + 4).toString("ascii");
    if (!/^[0-9a-f]{4}$/i.test(hex)) return bad("malformed packet");
    const len = Number.parseInt(hex, 16);
    if (len === 0) return { done: true, updates, caps, length: i + 4 };
    if (len < 5) return bad("malformed packet");
    if (i + len > buf.length) break;
    let line = buf.subarray(i + 4, i + len).toString("utf8").replace(/\n$/, "");
    i += len;
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      if (updates.length) return bad("malformed command");
      caps = line.slice(nul + 1).trim().split(" ").filter(Boolean);
      line = line.slice(0, nul);
    }
    if (/^shallow [0-9a-f]{40,64}$/.test(line) && !updates.length) continue;
    if (line.startsWith("push-cert")) return bad("signed pushes are not supported through Somnio");
    const m = line.match(/^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (refs\/\S+)$/);
    if (!m) return bad("malformed command");
    updates.push({ old: m[1], new: m[2], ref: m[3] });
  }
  return { done: false, updates, caps, length: i };
}

/** A receive-pack answer that refuses every update with `reason`, in the framing the client asked for. */
export function refusal(updates: RefUpdate[], caps: string[], reason: string): Buffer {
  const report = Buffer.concat([pkt("unpack ok\n"), ...updates.map((u) => pkt(`ng ${u.ref} ${reason}\n`)), Buffer.from("0000")]);
  const band = caps.includes("side-band-64k") || caps.includes("side-band");
  if (!band) return report;
  return Buffer.concat([pkt(Buffer.concat([Buffer.from([2]), Buffer.from(`Somnio: ${reason}\n`)])), pkt(Buffer.concat([Buffer.from([1]), report])), Buffer.from("0000")]);
}

/** Why a push breaks the policy, or undefined when it may go. */
export function pushRefusal(policy: RepoPolicy, repo: string, updates: RefUpdate[]): string | undefined {
  if (policy.access !== "write") return `${repo} is ${policy.access === "none" ? "not available" : "read-only"} in Somnio's GitHub rules`;
  const hit = updates.find((u) => u.ref.startsWith("refs/heads/") && isProtected(policy, u.ref));
  return hit ? `${hit.ref.slice("refs/heads/".length)} is protected in Somnio's GitHub rules` : undefined;
}

/** The most a push's command list may take before the pack; past it the push is refused. */
export const MAX_COMMANDS = 1024 * 1024;

// ---------------------------------------------------------------------------------------------

export interface GatewayHost {
  /** The session a run token names. */
  callerOf(token: string): string | undefined;
  token(): string | undefined;
  policy(repo: string): RepoPolicy;
  /** https://github.com, overridable for tests. */
  webBase: string;
  audit(entry: { sessionId?: string; action: string; repo?: string; target?: string; ok: boolean; error?: string }): void;
}

/** A one-off gateway token Somnio mints for its own pushes (github_push), and what went through it. */
interface Minted {
  caller: string;
  expires: number;
  pushes: { repo: string; ok: boolean }[];
}

/** Handles Somnio's /git routes: git's smart HTTP for github.com repositories, under the person's rules. */
export class GitGateway {
  private minted = new Map<string, Minted>();
  private fetched = new Map<string, number>();

  constructor(private readonly host: GatewayHost) {}

  /** A token good for `caller`'s requests for ten minutes, until revoked. */
  mint(caller: string): { token: string; pushes: Minted["pushes"] } {
    const now = Date.now();
    for (const [k, v] of this.minted) if (v.expires < now) this.minted.delete(k);
    const token = randomBytes(24).toString("hex");
    const m: Minted = { caller, expires: now + 600_000, pushes: [] };
    this.minted.set(token, m);
    return { token, pushes: m.pushes };
  }

  revoke(token: string): void {
    this.minted.delete(token);
  }

  /** A fetch asks on every run: one log line per session and repository every ten minutes. */
  private logFetch(caller: string, repo: string): void {
    const key = `${caller}\0${repo}`;
    if ((this.fetched.get(key) ?? 0) >= Date.now() - 600_000) return;
    if (this.fetched.size > 1000) this.fetched.clear();
    this.fetched.set(key, Date.now());
    this.host.audit({ sessionId: caller, action: "git-fetch", repo, ok: true });
  }

  private callerOf(token: string): { caller: string; minted?: Minted } | undefined {
    if (!token) return undefined;
    const m = this.minted.get(token);
    if (m && m.expires >= Date.now()) return { caller: m.caller, minted: m };
    const caller = this.host.callerOf(token);
    return caller ? { caller } : undefined;
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    const text = (status: number, msg: string) => void res.writeHead(status, { "content-type": "text/plain" }).end(`Somnio: ${msg}\n`);
    // No browser page may use it. 403 rather than 401, so git asks no credential helper.
    if (req.headers.origin) return text(403, "not allowed");
    const who = this.callerOf(String(req.headers[RUN_HEADER] ?? "").trim());
    if (!who) return text(403, "unknown or expired session");
    const m = pathname.slice(GIT_PATH.length).match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/);
    const repo = m ? repoOfPath(`${m[1]}/${m[2]}`) : undefined;
    if (!m || !repo) return text(404, "not a GitHub repository path");
    const search = new URL(req.url ?? "/", "http://x").searchParams;
    const service = m[3] === "info/refs" ? search.get("service") : m[3];
    const method = m[3] === "info/refs" ? "GET" : "POST";
    if ((service !== "git-upload-pack" && service !== "git-receive-pack") || req.method !== method) return text(404, "only git's smart HTTP is served");
    const push = service === "git-receive-pack";
    const token = this.host.token();
    if (!token) return text(403, "not signed in to GitHub");
    const policy = this.host.policy(repo);
    const action = push ? "git-push" : "git-fetch";
    // Every request is checked: fetches need read access, every push request write access.
    if (policy.access === "none" || (push && policy.access !== "write")) {
      const reason = pushRefusal(policy, repo, []) ?? "Not allowed";
      this.host.audit({ sessionId: who.caller, action, repo, ok: false, error: reason });
      req.resume();
      return text(403, reason);
    }
    const upstream = `${this.host.webBase.replace(/\/$/, "")}/${repo}.git/${m[3]}${m[3] === "info/refs" ? `?service=${service}` : ""}`;
    const headers: Record<string, string> = { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, "user-agent": String(req.headers["user-agent"] ?? "git/somnio") };
    for (const h of ["content-type", "accept", "git-protocol"]) if (typeof req.headers[h] === "string") headers[h] = req.headers[h] as string;

    let body: ReadableStream<Uint8Array> | undefined;
    let target: string | undefined;
    if (method === "POST" && !push) {
      // A fetch's request is forwarded as it is, compressed or not.
      if (typeof req.headers["content-encoding"] === "string") headers["content-encoding"] = req.headers["content-encoding"];
      body = streamOf(req[Symbol.asyncIterator]() as AsyncIterator<Buffer>, []);
    } else if (method === "POST") {
      // A push's ref updates come first: read all of them, decide, then stream the pack on. A
      // compressed request is decompressed here and forwarded plain.
      const encoding = String(req.headers["content-encoding"] ?? "identity").trim().toLowerCase();
      if (encoding !== "identity" && encoding !== "gzip" && encoding !== "x-gzip") {
        req.resume();
        return text(415, "unsupported content encoding");
      }
      const source: AsyncIterator<Buffer> = encoding === "identity" ? (req[Symbol.asyncIterator]() as AsyncIterator<Buffer>) : (req.pipe(zlib.createGunzip())[Symbol.asyncIterator]() as AsyncIterator<Buffer>);
      const head: Buffer[] = [];
      let size = 0;
      let parsed = parseCommands(Buffer.alloc(0));
      try {
        while (!parsed.done && !parsed.bad && size <= MAX_COMMANDS) {
          const next = await source.next();
          if (next.done) break;
          head.push(next.value);
          size += next.value.length;
          parsed = parseCommands(Buffer.concat(head));
        }
      } catch {
        parsed = { ...parsed, done: false, bad: "unreadable request" };
      }
      target = parsed.updates.map((u) => u.ref.replace(/^refs\/heads\//, "")).join(", ") || undefined;
      // Only a command list read to its end is let through: anything Somnio can't read is refused.
      const unread = parsed.bad ?? (parsed.done ? undefined : size > MAX_COMMANDS ? "too many ref updates" : "incomplete request");
      const reason = unread ? `push refused: ${unread}` : pushRefusal(policy, repo, parsed.updates);
      if (reason) {
        this.host.audit({ sessionId: who.caller, action, repo, target, ok: false, error: reason });
        who.minted?.pushes.push({ repo, ok: false });
        req.resume();
        if (unread) return text(400, reason);
        return void res.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" }).end(refusal(parsed.updates, parsed.caps, reason));
      }
      body = streamOf(source, head);
    }
    try {
      // Redirects aren't followed: a renamed repository would leave the rules for its old name.
      const up = await fetch(upstream, { method, headers, body, redirect: "manual", ...(body ? { duplex: "half" } : {}) } as RequestInit);
      if (up.status >= 300 && up.status < 400) {
        await up.body?.cancel();
        if (push && method === "POST") who.minted?.pushes.push({ repo, ok: false });
        return text(403, `GitHub moved ${repo}; use its new name`);
      }
      if (push && method === "POST") {
        this.host.audit({ sessionId: who.caller, action, repo, target, ok: up.ok, error: up.ok ? undefined : `GitHub answered ${up.status}` });
        who.minted?.pushes.push({ repo, ok: up.ok });
      }
      if (up.status === 401) {
        await up.body?.cancel();
        return text(403, "GitHub refused Somnio's sign-in");
      }
      const pass: Record<string, string> = {};
      for (const h of ["content-type", "cache-control", "expires", "pragma"]) {
        const v = up.headers.get(h);
        if (v) pass[h] = v;
      }
      if (!push && method === "GET" && up.ok) this.logFetch(who.caller, repo);
      res.writeHead(up.status, pass);
      if (!up.body) return void res.end();
      for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      res.end();
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (push && method === "POST") {
        this.host.audit({ sessionId: who.caller, action, repo, target, ok: false, error });
        who.minted?.pushes.push({ repo, ok: false });
      }
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`Somnio: GitHub is not reachable: ${error}\n`);
    }
  }
}

function streamOf(it: AsyncIterator<Buffer>, head: Buffer[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const queued = head.shift();
      if (queued) return ctrl.enqueue(new Uint8Array(queued));
      const next = await it.next();
      if (next.done) ctrl.close();
      else ctrl.enqueue(new Uint8Array(next.value));
    },
  });
}
