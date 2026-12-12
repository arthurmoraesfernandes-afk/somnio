import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

import type { RepoPolicy } from "./github-rules.js";
import { guarded, isProtected } from "./github-rules.js";
import { demandSameWorkflows, type ObjectSource } from "./github-workflows.js";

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

/**
 * The receive-pack advertisement with `no-thin` added to its capabilities, so git sends a pack
 * that holds every object it needs (no deltas against objects only GitHub has) and Somnio can
 * read it whole.
 */
export function advertiseNoThin(buf: Buffer): Buffer {
  const out: Buffer[] = [];
  let i = 0;
  let done = false;
  while (i + 4 <= buf.length) {
    const len = Number.parseInt(buf.subarray(i, i + 4).toString("ascii"), 16);
    if (!Number.isFinite(len)) break;
    const size = len === 0 ? 4 : len;
    const line = buf.subarray(i, i + size);
    i += size;
    const nul = len > 4 ? line.indexOf(0, 4) : -1;
    if (!done && nul >= 0) {
      done = true;
      const text = line.subarray(4).toString("latin1").replace(/\n$/, "");
      const caps = text.slice(nul - 3).split(" ").filter((c) => c && c !== "no-thin");
      out.push(pkt(Buffer.from(`${text.slice(0, nul - 4)}\0${[...caps, "no-thin"].join(" ")}\n`, "latin1")));
    } else out.push(line);
  }
  out.push(buf.subarray(i));
  return Buffer.concat(out);
}

/** git in Somnio's own process on a scratch repository: none of Somnio's GIT_* variables. */
function scratchGit(gitDir: string, args: string[], input?: NodeJS.ReadableStream | Buffer): Promise<Buffer> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string" && !k.startsWith("GIT_")) env[k] = v;
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" });
  return new Promise((resolve, reject) => {
    const child = spawn("git", [`--git-dir=${gitDir}`, "-c", `core.hooksPath=${os.devNull}`, ...args], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 600_000);
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(Buffer.concat(err).toString("utf8").trim().split(/\r?\n/).slice(-3).join(" ") || `git exited with ${code}`));
    });
    child.stdin.on("error", () => undefined);
    if (Buffer.isBuffer(input)) child.stdin.end(input);
    else if (input) input.pipe(child.stdin);
    else child.stdin.end();
  });
}

/** Objects by id from `git cat-file --batch`, for the ids present. */
async function catBatch(gitDir: string, ids: string[]): Promise<Map<string, Buffer>> {
  return new Map([...(await catTyped(gitDir, ids))].map(([id, o]) => [id, o.raw]));
}

async function catTyped(gitDir: string, ids: string[]): Promise<Map<string, { type: string; raw: Buffer }>> {
  const found = new Map<string, { type: string; raw: Buffer }>();
  if (!ids.length) return found;
  const buf = await scratchGit(gitDir, ["cat-file", "--batch"], Buffer.from(`${ids.join("\n")}\n`));
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    if (nl < 0) break;
    const head = buf.subarray(i, nl).toString("latin1").split(" ");
    i = nl + 1;
    if (head[1] === "missing" || head.length < 3) continue;
    const size = Number(head[2]);
    found.set(head[0], { type: head[1], raw: buf.subarray(i, i + size) });
    i += size + 1;
  }
  return found;
}

/** Entries of a raw tree object: mode, name and object id. */
function treeEntries(raw: Buffer, idLength: number): { mode: string; name: string; id: string }[] {
  const out: { mode: string; name: string; id: string }[] = [];
  let i = 0;
  while (i < raw.length) {
    const sp = raw.indexOf(32, i);
    const nul = raw.indexOf(0, sp);
    if (sp < 0 || nul < 0) break;
    out.push({ mode: raw.subarray(i, sp).toString("latin1"), name: raw.subarray(sp + 1, nul).toString("utf8"), id: raw.subarray(nul + 1, nul + 1 + idLength).toString("hex") });
    i = nul + 1 + idLength;
  }
  return out;
}

/** Objects of a scratch repository holding a push's pack. */
function packObjects(dir: string): ObjectSource {
  const get = async (id: string) => (/^[0-9a-f]{40,64}$/.test(id) ? (await catTyped(dir, [id])).get(id) : undefined);
  const commitTree = async (id: string, depth = 0): Promise<string | undefined> => {
    const o = await get(id);
    if (!o || depth > 4) return undefined;
    const text = o.raw.toString("latin1");
    if (o.type === "commit") return text.match(/^tree ([0-9a-f]+)/)?.[1];
    if (o.type === "tag") {
      const target = text.match(/^object ([0-9a-f]+)/)?.[1];
      return target ? commitTree(target, depth + 1) : undefined;
    }
    return undefined;
  };
  return {
    commitTree: (id) => commitTree(id),
    tree: async (id) => {
      const o = await get(id);
      return o?.type === "tree" ? treeEntries(o.raw, id.length / 2).map((e) => ({ name: e.name, type: e.mode === "40000" ? "tree" : e.mode === "160000" ? "commit" : "blob", id: e.id })) : undefined;
    },
  };
}

/**
 * Reads a push's pack into the scratch repository `dir`. A pack Somnio can't read whole (a thin
 * pack, from a client that ignored `no-thin`) is an error.
 */
async function indexPack(dir: string, pack: NodeJS.ReadableStream): Promise<void> {
  await scratchGit(dir, ["init", "--bare", "-q", dir]);
  await scratchGit(dir, ["index-pack", "--stdin"], pack);
}

/**
 * Names a commit in the pack held by `dir` that brings a new `.github/workflows` tree, if any.
 * Objects GitHub already has aren't in the pack, so a workflow tree in it is one the push adds
 * or changes.
 */
async function packWorkflowChange(dir: string): Promise<string | undefined> {
  {
    const listed = (await scratchGit(dir, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"])).toString("latin1").split("\n").filter(Boolean);
    const inPack = new Map(listed.map((l) => l.split(" ") as [string, string]));
    const idLength = (listed[0]?.split(" ")[0].length ?? 40) / 2;
    const commits = [...inPack].filter(([, t]) => t === "commit").map(([id]) => id);
    const roots = new Map<string, string>();
    for (const [id, raw] of await catBatch(dir, commits)) {
      const tree = raw.toString("latin1").match(/^tree ([0-9a-f]+)/)?.[1];
      if (tree && inPack.get(tree) === "tree") roots.set(tree, id);
    }
    const dotGithub = new Map<string, string>();
    for (const [tree, raw] of await catBatch(dir, [...roots.keys()]))
      for (const e of treeEntries(raw, idLength)) if (e.name.toLowerCase() === ".github" && inPack.get(e.id) === "tree") dotGithub.set(e.id, roots.get(tree)!);
    for (const [tree, raw] of await catBatch(dir, [...dotGithub.keys()]))
      for (const e of treeEntries(raw, idLength)) if (e.name.toLowerCase() === "workflows" && inPack.has(e.id)) return dotGithub.get(tree);
    return undefined;
  }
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
  /** A GitHub REST call with Somnio's token (for the workflows a pushed ref would get). */
  api(method: string, route: string): Promise<any>;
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
    let scratch: string | undefined;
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
      if (guarded(policy) && parsed.updates.some((u) => !/^0+$/.test(u.new))) {
        // Protected branches could be walked around by a workflow pushed to another branch: the
        // pack is read whole first, and a push that adds or changes .github/workflows is refused.
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-push-"));
        const file = path.join(scratch, "request");
        let why: string | undefined;
        try {
          await pipeline(Readable.from(rest(source, head)), fs.createWriteStream(file));
          const start = packStart(file, parsed.length, parsed.caps);
          if (start === undefined) why = "push refused: unreadable push options";
          else {
            const dir = path.join(scratch, "pack.git");
            await indexPack(dir, fs.createReadStream(file, { start }));
            const commit = await packWorkflowChange(dir);
            if (commit) why = `${repo} has protected branches in Somnio's GitHub rules, so pushes may not change .github/workflows (commit ${commit.slice(0, 12)})`;
            // Every ref must also keep its workflows or take the default branch's: a commit from
            // the fork network brings its workflows without them being in the pack.
            const src = packObjects(dir);
            for (const u of parsed.updates) {
              if (why || /^0+$/.test(u.new)) continue;
              try {
                await demandSameWorkflows((m, r) => this.host.api(m, r), repo, u.ref.replace(/^refs\/heads\//, ""), u.new, u.old, src);
              } catch (e) {
                why = e instanceof Error ? e.message : String(e);
              }
            }
          }
        } catch (e) {
          why = `push refused: Somnio could not read the pack (${e instanceof Error ? e.message.slice(0, 200) : String(e)})`;
        }
        if (why) {
          fs.rmSync(scratch, { recursive: true, force: true });
          this.host.audit({ sessionId: who.caller, action, repo, target, ok: false, error: why });
          who.minted?.pushes.push({ repo, ok: false });
          return void res.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" }).end(refusal(parsed.updates, parsed.caps, why));
        }
        body = streamOf(fs.createReadStream(file)[Symbol.asyncIterator]() as AsyncIterator<Buffer>, []);
      } else body = streamOf(source, head);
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
      if (push && method === "GET" && up.ok && guarded(policy)) {
        // git is asked for a whole pack, which Somnio reads before passing it on.
        const adv = advertiseNoThin(Buffer.from(await up.arrayBuffer()));
        return void res.writeHead(up.status, pass).end(adv);
      }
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
    } finally {
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/** Where the pack starts in a saved receive-pack request: after the commands and any push options. */
function packStart(file: string, commandsEnd: number, caps: string[]): number | undefined {
  if (!caps.includes("push-options")) return commandsEnd;
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, commandsEnd);
    let i = 0;
    while (i + 4 <= n) {
      const len = Number.parseInt(buf.subarray(i, i + 4).toString("ascii"), 16);
      if (!Number.isFinite(len) || (len > 0 && len < 4)) return undefined;
      if (len === 0) return commandsEnd + i + 4;
      i += len;
    }
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

async function* rest(it: AsyncIterator<Buffer>, head: Buffer[]): AsyncGenerator<Buffer> {
  yield* head;
  for (let next = await it.next(); !next.done; next = await it.next()) yield next.value;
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
