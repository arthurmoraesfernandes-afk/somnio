import type http from "node:http";

import type { RepoPolicy } from "./github-rules.js";
import { isProtected } from "./github-rules.js";

/**
 * Somnio's GitHub access for git, the same for every agent's process, without touching the
 * person's git config: per-process GIT_CONFIG_* variables (git 2.31+) add
 *  - a credential helper for https://github.com that asks Somnio (fetches, clones), and
 *  - pushInsteadOf rules that send every push to github.com through Somnio's push gateway, which
 *    reads the ref updates, applies the person's rules (read-only, protected branches) and
 *    forwards the push to GitHub with Somnio's token.
 * Both name the calling session by its per-run token, so every grant is attributed and logged.
 */

export const GIT_PATH = "/git";

/**
 * The credential helper, run inline (`node -e`), so nothing on disk can be swapped for it. Git
 * runs it through sh (Git for Windows too) as `<helper> get`; only "get" asks Somnio. No single
 * quotes inside: the whole script sits in one sh single-quoted word.
 */
export function helperScript(url: string, token: string): string {
  return `const op=process.argv[process.argv.length-1];if(op!=="get")process.exit(0);let b="";process.stdin.setEncoding("utf8");process.stdin.on("data",(d)=>{b+=d});process.stdin.on("end",async()=>{try{const r=await fetch(${JSON.stringify(url + "/credential")},{method:"POST",headers:{authorization:${JSON.stringify("Bearer " + token)},"content-type":"text/plain"},body:b});if(r.ok)process.stdout.write(await r.text())}catch{}});`;
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Variables that give a process Somnio's git access. Appends to GIT_CONFIG_COUNT entries the person
 * set themselves. `base` is Somnio's HTTP origin, `token` the session's run token.
 */
export function gitAccessEnv(env: Record<string, string>, base: string, token: string, nodePath = process.execPath): Record<string, string> {
  const gw = `${base}${GIT_PATH}`;
  const helper = `!ELECTRON_RUN_AS_NODE=1 ${shQuote(nodePath)} -e ${shQuote(helperScript(gw, token))}`;
  const pushGw = `${gw}/${token}/`;
  const pairs: [string, string][] = [
    // An empty helper resets the list (the person's own helpers), then Somnio's answers.
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", helper],
    ["credential.https://github.com.useHttpPath", "true"],
    [`url.${pushGw}.pushInsteadOf`, "https://github.com/"],
    [`url.${pushGw}.pushInsteadOf`, "git@github.com:"],
    [`url.${pushGw}.pushInsteadOf`, "ssh://git@github.com/"],
  ];
  const n = Math.max(0, Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0);
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(n + pairs.length) };
  pairs.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = k;
    out[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  return out;
}

/** git credential protocol: key=value lines. */
export function parseCredential(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

/** owner/name from a credential or gateway path ("owner/name.git", "owner/name.git/info/refs"). */
export function repoOfPath(p: string | undefined): string | undefined {
  const m = (p ?? "").replace(/^\/+/, "").match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/|$)/);
  return m ? `${m[1]}/${m[2]}` : undefined;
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

/**
 * The ref updates at the start of a receive-pack request. `done` is false until the flush packet
 * that ends them has arrived; `caps` are the capabilities on the first command.
 */
export function parseCommands(buf: Buffer): { done: boolean; updates: RefUpdate[]; caps: string[] } {
  const updates: RefUpdate[] = [];
  let caps: string[] = [];
  let i = 0;
  while (i + 4 <= buf.length) {
    const len = Number.parseInt(buf.subarray(i, i + 4).toString("ascii"), 16);
    if (Number.isNaN(len)) return { done: true, updates, caps };
    if (len === 0) return { done: true, updates, caps };
    if (len < 4 || i + len > buf.length) break;
    let line = buf.subarray(i + 4, i + len).toString("utf8").replace(/\n$/, "");
    i += len;
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      if (!updates.length) caps = line.slice(nul + 1).trim().split(" ").filter(Boolean);
      line = line.slice(0, nul);
    }
    const m = line.match(/^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/);
    if (m) updates.push({ old: m[1], new: m[2], ref: m[3] });
  }
  return { done: false, updates, caps };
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

/** Handles Somnio's /git routes: the credential helper's questions and the push gateway. */
export class GitGateway {
  private granted = new Map<string, number>();

  constructor(private readonly host: GatewayHost) {}

  async handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    if (req.headers.origin) return void res.writeHead(403).end();
    const rest = pathname.slice(GIT_PATH.length);
    if (rest === "/credential") return this.credential(req, res);
    const m = rest.match(/^\/([0-9a-f]{16,})\/(.+)$/);
    const caller = m ? this.host.callerOf(m[1]) : undefined;
    if (!m || !caller) return void res.writeHead(401, { "content-type": "text/plain" }).end("Somnio: unknown or expired session\n");
    return this.proxy(req, res, caller, m[2] + new URL(req.url ?? "/", "http://x").search);
  }

  private async credential(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const caller = this.host.callerOf(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    if (!caller || req.method !== "POST") return void res.writeHead(401).end();
    let body = "";
    for await (const chunk of req) {
      body += String(chunk);
      if (body.length > 64 * 1024) return void res.writeHead(413).end();
    }
    const c = parseCredential(body);
    const token = this.host.token();
    const repo = repoOfPath(c.path);
    // Only github.com over https; anything else gets no answer, so git goes on as without Somnio.
    if (c.protocol !== "https" || c.host !== "github.com" || !token) return void res.writeHead(200).end();
    if (repo && this.host.policy(repo).access === "none") {
      this.host.audit({ sessionId: caller, action: "git-credential", repo, ok: false, error: "No access" });
      return void res.writeHead(200).end();
    }
    // A fetch asks on every run: one log line per session and repository every ten minutes.
    const key = `${caller}\0${repo ?? ""}`;
    if ((this.granted.get(key) ?? 0) < Date.now() - 600_000) {
      if (this.granted.size > 1000) this.granted.clear();
      this.granted.set(key, Date.now());
      this.host.audit({ sessionId: caller, action: "git-credential", repo, ok: true });
    }
    res.writeHead(200, { "content-type": "text/plain" }).end(`username=x-access-token\npassword=${token}\n`);
  }

  private async proxy(req: http.IncomingMessage, res: http.ServerResponse, caller: string, rest: string): Promise<void> {
    const url = new URL(rest, "http://x/");
    const repo = repoOfPath(url.pathname);
    const token = this.host.token();
    if (!repo) return void res.writeHead(404).end();
    if (!token) return void res.writeHead(401, { "content-type": "text/plain" }).end("Somnio: not signed in to GitHub\n");
    const policy = this.host.policy(repo);
    const service = url.pathname.endsWith("/info/refs") ? url.searchParams.get("service") : url.pathname.endsWith("/git-receive-pack") ? "git-receive-pack" : url.pathname.endsWith("/git-upload-pack") ? "git-upload-pack" : null;
    if (!service || (service !== "git-receive-pack" && service !== "git-upload-pack")) return void res.writeHead(404).end();
    if (policy.access === "none" || (service === "git-receive-pack" && url.pathname.endsWith("/info/refs") && policy.access !== "write")) {
      const reason = pushRefusal(policy, repo, []) ?? "Not allowed";
      this.host.audit({ sessionId: caller, action: "git-push", repo, ok: false, error: reason });
      return void res.writeHead(403, { "content-type": "text/plain" }).end(`Somnio: ${reason}\n`);
    }
    const suffix = url.pathname.match(/^\/[\w.-]+\/[\w.-]+?(?:\.git)?(\/.*)$/)?.[1] ?? "";
    const upstream = `${this.host.webBase.replace(/\/$/, "")}/${repo}.git${suffix}${url.search}`;
    const headers: Record<string, string> = { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, "user-agent": String(req.headers["user-agent"] ?? "git/somnio") };
    for (const h of ["content-type", "accept", "git-protocol", "content-encoding"]) if (typeof req.headers[h] === "string") headers[h] = req.headers[h] as string;

    // A push's ref updates come first: read up to their end, decide, then stream the pack on.
    let body: ReadableStream<Uint8Array> | undefined;
    let target: string | undefined;
    if (req.method === "POST") {
      const it = req[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      const head: Buffer[] = [];
      let ended = false;
      if (service === "git-receive-pack" && !/gzip/i.test(String(req.headers["content-encoding"] ?? ""))) {
        let parsed = parseCommands(Buffer.alloc(0));
        while (!parsed.done) {
          const next = await it.next();
          if (next.done) {
            ended = true;
            break;
          }
          head.push(next.value);
          parsed = parseCommands(Buffer.concat(head));
          if (Buffer.concat(head).length > 1024 * 1024) break;
        }
        target = parsed.updates.map((u) => u.ref.replace(/^refs\/heads\//, "")).join(", ") || undefined;
        const reason = pushRefusal(policy, repo, parsed.updates);
        if (reason) {
          this.host.audit({ sessionId: caller, action: "git-push", repo, target, ok: false, error: reason });
          req.resume();
          return void res.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" }).end(refusal(parsed.updates, parsed.caps, reason));
        }
      } else if (service === "git-receive-pack" && policy.protected.length) {
        // A compressed push can't be read here; with protected branches it isn't let through unread.
        this.host.audit({ sessionId: caller, action: "git-push", repo, ok: false, error: "Compressed push" });
        req.resume();
        return void res.writeHead(415).end();
      }
      body = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          const queued = head.shift();
          if (queued) return ctrl.enqueue(new Uint8Array(queued));
          if (ended) return ctrl.close();
          const next = await it.next();
          if (next.done) ctrl.close();
          else ctrl.enqueue(new Uint8Array(next.value));
        },
      });
    }
    try {
      const up = await fetch(upstream, { method: req.method, headers, body, redirect: "follow", ...(body ? { duplex: "half" } : {}) } as RequestInit);
      if (service === "git-receive-pack" && req.method === "POST") this.host.audit({ sessionId: caller, action: "git-push", repo, target, ok: up.ok, error: up.ok ? undefined : `GitHub answered ${up.status}` });
      const pass: Record<string, string> = {};
      for (const h of ["content-type", "cache-control", "expires", "pragma"]) {
        const v = up.headers.get(h);
        if (v) pass[h] = v;
      }
      res.writeHead(up.status, pass);
      if (!up.body) return void res.end();
      for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      res.end();
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (req.method === "POST") this.host.audit({ sessionId: caller, action: "git-push", repo, target, ok: false, error });
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`Somnio: GitHub is not reachable: ${error}\n`);
    }
  }
}
