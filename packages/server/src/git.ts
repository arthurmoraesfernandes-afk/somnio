import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { GitBranches, GitWorktree, GitFile, GitStatus } from "@somnio/protocol";

const MAX_PATCH = 2 * 1024 * 1024;

export class GitError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

/** How long git's output may stay open after git exited before what it wrote is taken as all of it. */
export const gitPipeGrace = { ms: 1000 };

/**
 * Run git in `cwd`. Prompts are off so a push without credentials fails instead of hanging.
 *
 * Settles when git exits, not only when its output pipes close: on Windows a program another thread
 * starts at the same moment (agents start from worker threads there) can inherit git's pipe ends and
 * keep them open as long as it runs, so waiting for the pipes alone held a call until the timeout.
 */
export function git(cwd: string, args: string[], opts: { okCodes?: number[]; timeout?: number; maxBuffer?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const max = opts.maxBuffer ?? 16 * 1024 * 1024;
    let child: ChildProcess;
    try {
      child = spawn("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } });
    } catch (e) {
      return reject(new GitError((e as Error).message, null));
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const sizes = new Map<Buffer[], number>();
    let failure: string | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let done = false;
    let grace: NodeJS.Timeout | undefined;
    const text = (b: Buffer[]) => Buffer.concat(b).toString("utf8");
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      clearTimeout(grace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const stdout = text(out);
      const code = failure ? null : (exit?.code ?? null);
      if (failure || code !== 0) {
        if (code !== null && opts.okCodes?.includes(code)) return resolve(stdout);
        const why = failure ?? `Command failed: git ${args.join(" ")}${exit?.signal ? ` (${exit.signal})` : ""}`;
        const msg = text(err).trim() || stdout.trim() || why;
        return reject(new GitError(msg.split(/\r?\n/).slice(-6).join("\n"), code));
      }
      resolve(stdout);
    };
    const stop = (why: string) => {
      failure ??= why;
      try {
        child.kill();
      } catch {
        // already gone
      }
      finish();
    };
    // Each stream has its own limit, as with execFile.
    const take = (into: Buffer[]) => (d: Buffer) => {
      const size = (sizes.get(into) ?? 0) + d.length;
      sizes.set(into, size);
      if (size > max) return stop("git output exceeded maxBuffer");
      into.push(d);
    };
    child.stdout!.on("data", take(out));
    child.stderr!.on("data", take(err));
    // As with execFile, a timeout of 0 (or less) means none.
    const limit = opts.timeout ?? 60_000;
    let timer: NodeJS.Timeout | undefined = limit > 0 ? setTimeout(() => stop(`git ${args[0] ?? ""} timed out`), limit) : undefined;
    child.on("error", (e) => stop(e.message));
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      // Git ran within its time: only the grace for its output is left.
      if (timer) clearTimeout(timer);
      timer = undefined;
      // What git wrote is in the pipes by now; a pipe held open by another program never ends.
      grace = setTimeout(finish, gitPipeGrace.ms);
    });
    child.on("close", (code, signal) => {
      exit ??= { code, signal };
      finish();
    });
  });
}

function folder(cwd: string): string {
  const dir = path.resolve(String(cwd ?? ""));
  if (!cwd || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("Not a folder");
  return dir;
}

/** Parse `git status --porcelain=v2 --branch -z`. */
export function parseStatus(out: string): Omit<GitStatus, "root"> {
  const res: Omit<GitStatus, "root"> = { ahead: 0, behind: 0, files: [] };
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]!;
    if (!line) continue;
    if (line.startsWith("# ")) {
      const [, key, ...rest] = line.split(" ");
      const val = rest.join(" ");
      if (key === "branch.head") {
        if (val === "(detached)") res.detached = true;
        else res.branch = val;
      } else if (key === "branch.oid" && val !== "(initial)") res.head = val;
      else if (key === "branch.upstream") res.upstream = val;
      else if (key === "branch.ab") {
        const m = /\+(\d+) -(\d+)/.exec(val);
        if (m) {
          res.ahead = Number(m[1]);
          res.behind = Number(m[2]);
        }
      }
      continue;
    }
    const kind = line[0];
    if (kind === "?") {
      res.files.push({ path: line.slice(2), index: "?", worktree: "?" });
    } else if (kind === "1" || kind === "u") {
      // 1 XY sub mH mI mW hH hI path  |  u XY sub m1 m2 m3 mW h1 h2 h3 path
      const fields = kind === "1" ? 8 : 10;
      const f = line.split(" ");
      res.files.push({ path: f.slice(fields).join(" "), index: f[1]![0]!, worktree: f[1]![1]!, conflict: kind === "u" || undefined });
    } else if (kind === "2") {
      // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const f = line.split(" ");
      res.files.push({ path: f.slice(9).join(" "), orig: parts[++i], index: f[1]![0]!, worktree: f[1]![1]! });
    }
  }
  return res;
}

/** Parse `git diff --numstat -z` into added/removed lines per path (binary files count 0). */
export function parseNumstat(out: string): Map<string, { add: number; del: number }> {
  const map = new Map<string, { add: number; del: number }>();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i]!;
    if (!rec) continue;
    const [a, d, ...rest] = rec.split("\t");
    let file = rest.join("\t");
    // A rename leaves the path empty and names old and new in the next two fields.
    if (!file) {
      i++;
      file = parts[++i] ?? "";
    }
    const add = Number(a) || 0;
    const del = Number(d) || 0;
    const cur = map.get(file);
    map.set(file, cur ? { add: cur.add + add, del: cur.del + del } : { add, del });
  }
  return map;
}

export async function status(cwd: string): Promise<GitStatus | null> {
  const dir = folder(cwd);
  let root: string;
  try {
    root = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return null;
  }
  const [st, unstaged, staged] = await Promise.all([
    git(root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]),
    git(root, ["diff", "--numstat", "-z"]).catch(() => ""),
    git(root, ["diff", "--cached", "--numstat", "-z"]).catch(() => ""),
  ]);
  const parsed = parseStatus(st);
  const a = parseNumstat(unstaged);
  const b = parseNumstat(staged);
  for (const f of parsed.files) {
    const x = a.get(f.path);
    const y = b.get(f.path);
    if (x || y) {
      f.add = (x?.add ?? 0) + (y?.add ?? 0);
      f.del = (x?.del ?? 0) + (y?.del ?? 0);
    }
  }
  await countUntracked(root, parsed.files);
  return { root: path.normalize(root), ...parsed };
}

const UNTRACKED_FILES = 200;
const UNTRACKED_BYTES = 512 * 1024;

/** New files count as added lines, like a diff against nothing. Bounded: big, binary and unreadable files stay uncounted. */
async function countUntracked(root: string, files: GitFile[]): Promise<void> {
  const fresh = files.filter((f) => f.index === "?").slice(0, UNTRACKED_FILES);
  await Promise.all(
    fresh.map(async (f) => {
      try {
        const p = path.join(root, f.path);
        // lstat: a symlink (maybe to a device or pipe) stays uncounted, as git counts the link, not its target.
        const st = await fs.promises.lstat(p);
        if (!st.isFile() || st.size > UNTRACKED_BYTES) return;
        const buf = await fs.promises.readFile(p);
        if (buf.includes(0)) return;
        let n = 0;
        for (const b of buf) if (b === 10) n++;
        if (buf.length && buf[buf.length - 1] !== 10) n++;
        f.add = n;
        f.del = 0;
      } catch {
        /* gone or unreadable: leave it uncounted */
      }
    }),
  );
}

export async function rootOf(cwd: string): Promise<string> {
  return (await git(folder(cwd), ["rev-parse", "--show-toplevel"])).trim();
}

/** Paths a pull request from this branch would change: commits since the remote's default branch, plus uncommitted work. */
export async function branchFiles(cwd: string): Promise<string[]> {
  const root = await rootOf(cwd);
  const out = new Set<string>();
  const base = (await git(root, ["rev-parse", "--abbrev-ref", "origin/HEAD"]).catch(() => "")).trim();
  if (base) for (const f of (await git(root, ["diff", "--name-only", `${base}...HEAD`]).catch(() => "")).split(/\r?\n/)) if (f.trim()) out.add(f.trim());
  for (const f of (await status(root))?.files ?? []) out.add(f.path);
  return [...out];
}

/** Repo-relative paths only: nothing that climbs out of the repository or starts like an option. */
function clean(paths: unknown): string[] {
  if (!Array.isArray(paths) || !paths.length) throw new Error("No files");
  return paths.map((p) => {
    const s = String(p);
    if (!s || path.isAbsolute(s) || s.split(/[\\/]/).includes("..")) throw new Error(`Bad path: ${s}`);
    return s;
  });
}

/** Unified diff of one file: staged (index vs HEAD) or unstaged (worktree vs index); untracked files diff against nothing. */
export async function diff(cwd: string, file: string, staged: boolean): Promise<{ patch: string; truncated?: boolean }> {
  const root = await rootOf(cwd);
  const [p] = clean([file]);
  let patch: string;
  const untracked = !staged && (await git(root, ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", p!])).length > 0;
  if (untracked) patch = await git(root, ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", p!], { okCodes: [1] });
  else patch = await git(root, ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", ...(staged ? ["--cached"] : []), "--", p!]);
  return patch.length > MAX_PATCH ? { patch: patch.slice(0, MAX_PATCH), truncated: true } : { patch };
}

export async function stage(cwd: string, paths: string[], on: boolean): Promise<void> {
  const root = await rootOf(cwd);
  const files = clean(paths);
  if (on) await git(root, ["--literal-pathspecs", "add", "-A", "--", ...files]);
  else {
    const hasHead = await git(root, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, () => false);
    await git(root, hasHead ? ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...files] : ["--literal-pathspecs", "rm", "-q", "--cached", "-r", "--", ...files]);
  }
}

/**
 * Throw away worktree changes: tracked files go back to the index, untracked ones are deleted.
 * Paths are literal everywhere here, so `a[1].txt` never matches `a1.txt` as a glob.
 */
export async function discard(cwd: string, paths: string[]): Promise<void> {
  const root = await rootOf(cwd);
  const files = clean(paths);
  const untracked = new Set((await git(root, ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...files])).split("\0").filter(Boolean));
  const tracked = files.filter((f) => !untracked.has(f));
  if (tracked.length) await git(root, ["--literal-pathspecs", "checkout", "--", ...tracked]);
  if (untracked.size) await git(root, ["--literal-pathspecs", "clean", "-f", "-q", "--", ...untracked]);
}

export async function commit(cwd: string, message: string, opts: { all?: boolean; amend?: boolean } = {}): Promise<{ head: string }> {
  const root = await rootOf(cwd);
  const msg = String(message ?? "").trim();
  if (!msg && !opts.amend) throw new Error("Empty message");
  if (opts.all) await git(root, ["add", "-A"]);
  await git(root, ["commit", ...(opts.amend ? ["--amend"] : []), ...(msg ? ["-m", msg] : ["--no-edit"])], { timeout: 300_000 });
  return { head: (await git(root, ["rev-parse", "HEAD"])).trim() };
}

/** Push the current branch; a branch without an upstream is published to the first remote. */
export async function push(cwd: string): Promise<void> {
  const root = await rootOf(cwd);
  const upstream = await git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).then(() => true, () => false);
  if (upstream) {
    await git(root, ["push"], { timeout: 300_000 });
    return;
  }
  const remote = (await git(root, ["remote"])).split(/\r?\n/).filter(Boolean);
  const target = remote.includes("origin") ? "origin" : remote[0];
  if (!target) throw new Error("No remote");
  await git(root, ["push", "-u", target, "HEAD"], { timeout: 300_000 });
}

export async function pull(cwd: string): Promise<void> {
  await git(await rootOf(cwd), ["pull", "--ff-only"], { timeout: 300_000 });
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktrees(out: string): GitWorktree[] {
  const list: GitWorktree[] = [];
  let cur: GitWorktree | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      cur = { path: path.normalize(line.slice(9)) };
      list.push(cur);
    } else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (cur && line === "detached") cur.detached = true;
    else if (cur && line === "bare") cur.bare = true;
  }
  return list.filter((w) => !w.bare);
}

/** The repository's local branches and checkouts (the main one and every worktree). */
export async function branches(cwd: string): Promise<GitBranches | null> {
  let root: string;
  try {
    root = await rootOf(cwd);
  } catch {
    return null;
  }
  const [refs, wts, current] = await Promise.all([
    git(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:lstrip=2)", "refs/heads"]).catch(() => ""),
    git(root, ["worktree", "list", "--porcelain"]).catch(() => ""),
    git(root, ["branch", "--show-current"]).catch(() => ""),
  ]);
  return {
    root: path.normalize(root),
    current: current.trim() || undefined,
    branches: refs.split(/\r?\n/).map((b) => b.trim()).filter(Boolean),
    worktrees: parseWorktrees(wts),
  };
}

/** Switch the checkout holding cwd to another local branch. Git refuses when uncommitted changes would be lost. */
export async function switchBranch(cwd: string, branch: string): Promise<void> {
  const b = String(branch ?? "");
  if (!b || b.startsWith("-") || /[\s~^:?*\[\\]|\.\.|@\{/.test(b)) throw new Error(`Bad branch: ${b}`);
  const root = await rootOf(cwd);
  const known = (await git(root, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"])).split(/\r?\n/).map((x) => x.trim());
  if (!known.includes(b)) throw new Error(`No branch ${b}`);
  await git(root, ["switch", b], { timeout: 120_000 });
}

/** A branch-safe slug from free text: lowercase words joined by dashes, at most 40 characters. */
export function slug(text: string): string {
  return (
    String(text ?? "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "session"
  );
}

/**
 * Give a session its own git worktree: a new branch from the folder's HEAD, checked out under
 * `baseDir`. Files listed in the repository's `.worktreeinclude` (gitignored ones like .env)
 * are copied over. Returns the folder matching `cwd` inside the new worktree. `branchName`: a
 * somnio/... name a helper model wrote, used in place of the name's slug (a tag keeps it unique).
 */
export async function createWorktree(cwd: string, baseDir: string, name: string, branchName?: string): Promise<{ cwd: string; root: string; branch: string; repo: string }> {
  const dir = folder(cwd);
  const repo = path.normalize((await git(dir, ["rev-parse", "--show-toplevel"])).trim());
  const sub = path.relative(fs.realpathSync.native(repo), fs.realpathSync.native(dir));
  // Time plus random bytes: starts made in the same millisecond with the same name get their own branch and folder.
  const tag = `${Date.now().toString(36).slice(-4)}${randomBytes(2).toString("hex")}`;
  const named = branchName?.startsWith("somnio/") ? slug(branchName.slice(7)) : "";
  const base = `${named || slug(name)}-${tag}`;
  const branch = `somnio/${base}`;
  const root = path.join(baseDir, `${path.basename(repo)}-${base}`);
  fs.mkdirSync(baseDir, { recursive: true });
  const hasHead = await git(repo, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, () => false);
  if (!hasHead) throw new Error("The repository has no commits yet");
  await worktreeAdd(repo, ["worktree", "add", "-b", branch, root, "HEAD"]);
  await copyIncluded(repo, root);
  const inner = sub && !sub.startsWith("..") ? path.join(root, sub) : root;
  return { cwd: fs.existsSync(inner) ? inner : root, root, branch, repo };
}

/** `git worktree add` runs one at a time per repository: parallel ones contend for its config, ref and index locks. */
const worktreeAdds = new Map<string, Promise<unknown>>();

/** Git's lock-file errors ("Unable to create '….lock'", "could not lock config file"): another git held the lock. */
export function isGitLockError(e: unknown): boolean {
  return /\.lock'?:? File exists|Unable to create '[^']*\.lock'|could not lock|cannot lock ref|Another git process seems to be running/i.test(String((e as Error)?.message ?? e));
}

/** Run `git worktree add` after the repository's earlier ones; a lock another git process holds is retried a few times. */
export function worktreeAdd(repo: string, args: string[], retries = [200, 500, 1000, 2000]): Promise<string> {
  const key = path.normalize(repo).toLowerCase();
  const run = async (): Promise<string> => {
    for (let i = 0; ; i++) {
      try {
        return await git(repo, args, { timeout: 300_000 });
      } catch (e) {
        if (i >= retries.length || !isGitLockError(e)) throw e;
        await new Promise((r) => setTimeout(r, retries[i]));
      }
    }
  };
  const prev = worktreeAdds.get(key) ?? Promise.resolve();
  const next = prev.then(run, run);
  const tail = next.catch(() => undefined);
  worktreeAdds.set(key, tail);
  void tail.then(() => {
    if (worktreeAdds.get(key) === tail) worktreeAdds.delete(key);
  });
  return next;
}

/** Copy the paths `.worktreeinclude` lists (one per line, # comments) from the main checkout. */
async function copyIncluded(repo: string, root: string): Promise<void> {
  let list: string;
  try {
    list = fs.readFileSync(path.join(repo, ".worktreeinclude"), "utf8");
  } catch {
    return;
  }
  for (const raw of list.split(/\r?\n/)) {
    const rel = raw.trim().replace(/^\/+/, "").replace(/[\\/]+$/, "");
    const parts = rel.split(/[\\/]/);
    if (!rel || rel.startsWith("#") || path.isAbsolute(rel) || parts.includes("..") || parts[0] === "." || parts[0] === ".git") continue;
    const from = path.join(repo, rel);
    const to = path.join(root, rel);
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    // One include that can't be copied (a dangling link on the way, say) skips that entry, not the worktree.
    try {
      // A tracked symlinked folder on the way could point either side outside its checkout.
      if (!inside(fs.realpathSync(repo), fs.realpathSync(from))) continue;
      let near = path.dirname(to);
      while (!fs.existsSync(near)) near = path.dirname(near);
      const realRoot = fs.realpathSync(root);
      if (!inside(realRoot, fs.realpathSync(near))) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (!inside(realRoot, fs.realpathSync(path.dirname(to)))) continue;
      fs.cpSync(from, to, { recursive: true });
    } catch {
      continue;
    }
  }
}

function inside(base: string, p: string): boolean {
  const rel = path.relative(base, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Remove a session's worktree when it holds no uncommitted work; its branch (and commits) stay. */
export async function removeWorktree(wt: { repo: string; root: string }): Promise<boolean> {
  if (!fs.existsSync(wt.root)) return false;
  const st = await status(wt.root).catch(() => null);
  if (!st || st.files.length) return false;
  await git(wt.repo, ["worktree", "remove", wt.root]);
  return true;
}
