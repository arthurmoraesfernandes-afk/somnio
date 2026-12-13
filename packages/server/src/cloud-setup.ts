import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { cloudKind, type AgentProfile, type CloudNeed, type GithubRepo } from "@somnio/protocol";

import { within } from "./disk.js";
import { killTree, resolveCommand, spawnOwned } from "./proc.js";

/**
 * Run a clone in its own process tree, so a stop takes down gh and the git clone it started (killing
 * the gh wrapper alone leaves git writing to disk). Resolves once the whole run has exited.
 */
function cloneRun(file: string, args: string[], env: Record<string, string>, timeout: number, signal?: AbortSignal): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(file);
    const child = spawnOwned(shell ? `"${file}"` : file, args, { cwd: process.cwd(), env, shell });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-8000)));
    child.stdout?.resume();
    child.stdin?.end();
    const stop = () => killTree(child);
    const timer = setTimeout(stop, timeout);
    signal?.addEventListener("abort", stop, { once: true });
    // Stopped before the clone began (an abort event that already fired never fires again).
    if (signal?.aborted) stop();
    const done = (code: number) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve({ code, stderr });
    };
    child.once("error", (e) => done((stderr += String(e.message), 1)));
    child.once("close", (code) => done(code ?? 1));
  });
}

/**
 * What a cloud session needs before it can start, and the in-app fixes: a GitHub sign-in for the
 * repository list and checkout, the vendor's account sign-in (not a token or API key), and a CLI
 * new enough to start cloud runs from a script.
 */

const run = (file: string, args: string[], opts: { env: Record<string, string>; cwd?: string; timeout?: number; signal?: AbortSignal }): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(file);
    // A .cmd shim (npm's codex) needs a shell on Windows; only fixed arguments ever take that path,
    // and the path itself is quoted (it may hold a space).
    execFile(shell ? `"${file}"` : file, args, { env: opts.env, cwd: opts.cwd, timeout: opts.timeout ?? 20000, windowsHide: true, shell, maxBuffer: 8 * 1024 * 1024, signal: opts.signal }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    );
  });

/** Credentials that would make Claude Code run on a token or key, which can't start cloud sessions. */
const CLAUDE_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** The environment a cloud run gets: Claude Code signs in with the account login, not a token. */
export function cloudEnv(profile: Pick<AgentProfile, "driver" | "cloud">, env: Record<string, string>): Record<string, string> {
  if (cloudKind(profile) !== "claude") return env;
  const out = { ...env };
  for (const k of CLAUDE_KEYS) delete out[k];
  return out;
}

/** True when `claude auth status` names an account sign-in (claude.ai), not a token, key or nothing. */
export function claudeAccountSignedIn(json: string): boolean {
  try {
    const s = JSON.parse(json) as { loggedIn?: boolean; authMethod?: string };
    return !!s.loggedIn && !!s.authMethod && !/none|token|api|key|third|bedrock|vertex/i.test(s.authMethod);
  } catch {
    return false;
  }
}

const codexCloudFlag = new Map<string, Promise<boolean>>();

/** Whether this Codex has `codex exec --cloud` (0.175+). Asked once per executable. */
function codexHasCloud(file: string, env: Record<string, string>): Promise<boolean> {
  let p = codexCloudFlag.get(file);
  if (!p) {
    p = run(file, ["exec", "--help"], { env }).then((r) => /--cloud\b/.test(r.stdout + r.stderr));
    codexCloudFlag.set(file, p);
    // A failed or negative answer is asked again next time (the user may have just updated).
    void p.then((ok) => ok || codexCloudFlag.delete(file));
  }
  return p;
}

export function githubSignedIn(env: Record<string, string>): Promise<boolean> {
  const gh = resolveCommand("gh", env);
  if (!gh) return Promise.resolve(false);
  return run(gh, ["auth", "status", "--hostname", "github.com"], { env }).then((r) => r.code === 0);
}

/** The Claude profile that carries relay cloud sessions (agents without a cloud of their own). */
export function relayClaude(agents: AgentProfile[]): AgentProfile | undefined {
  return agents.find((a) => a.driver === "claude" && a.enabled) ?? agents.find((a) => a.driver === "claude");
}

/**
 * What stops a cloud session of this agent from starting now, if anything. A relay session runs in
 * a Claude Code cloud container: what it needs is Claude Code's (claude: that profile and its environment).
 */
export async function cloudNeed(profile: AgentProfile, env: Record<string, string>, repo: boolean, claude?: { profile: AgentProfile; env: Record<string, string> }): Promise<CloudNeed | undefined> {
  const kind = cloudKind(profile);
  if (!kind) return { kind: "unsupported", text: `${profile.name} has no cloud mode` };
  if (kind === "relay") {
    if (!claude) return { kind: "missing", text: `${profile.name} cloud sessions run on Claude Code: add a Claude Code agent` };
    return cloudNeed(claude.profile, claude.env, repo);
  }
  if (repo && !resolveCommand("gh", env)) return { kind: "missing", text: "Install the GitHub CLI (gh)" };
  if (repo && !(await githubSignedIn(env))) return { kind: "github", text: "Sign in to GitHub" };
  const file = resolveCommand(profile.command, env);
  if (!file) return { kind: "missing", text: `${profile.command} is not installed` };
  if (kind === "claude") {
    const r = await run(file, ["auth", "status", "--json"], { env: cloudEnv(profile, env) });
    if (!claudeAccountSignedIn(r.stdout)) return { kind: "signin", text: `Sign in to ${profile.name} with your Claude account` };
  }
  if (kind === "codex") {
    if (!(await codexHasCloud(file, env))) return { kind: "update", text: `Update ${profile.name}` };
    const r = await run(file, ["login", "status"], { env });
    if (!/chatgpt/i.test(r.stdout + r.stderr)) return { kind: "signin", text: `Sign in to ${profile.name} with ChatGPT` };
  }
  return undefined;
}

/** The command that fixes a need, run in a terminal in the app. */
export function cloudFix(profile: AgentProfile, need: CloudNeed["kind"], env: Record<string, string>): { command: string; args: string[]; env: Record<string, string> } | undefined {
  if (need === "github") return { command: "gh", args: ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], env };
  const kind = cloudKind(profile);
  if (kind === "relay") return undefined;
  if (need === "signin" && kind === "claude") return { command: profile.command, args: ["auth", "login", "--claudeai"], env: cloudEnv(profile, env) };
  if (need === "signin" && kind === "codex") return { command: profile.command, args: ["login"], env };
  if (need === "update" && kind === "codex") return { command: profile.command, args: ["update"], env };
  return undefined;
}

const REPO = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

export function validRepo(repo: string): boolean {
  return REPO.test(repo) && !repo.split("/").some((p) => p === "." || p === "..");
}

/** The user's GitHub repositories (most recently pushed first), through gh's own sign-in. */
export async function githubRepos(env: Record<string, string>): Promise<GithubRepo[]> {
  const gh = resolveCommand("gh", env);
  if (!gh) throw new Error("GitHub CLI (gh) is not installed");
  const r = await run(gh, ["api", "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member"], { env, timeout: 30000 });
  if (r.code !== 0) throw new Error(r.stderr.trim().split(/\r?\n/).pop() || "Couldn't list your GitHub repositories");
  const list = JSON.parse(r.stdout) as { full_name: string; private: boolean; default_branch?: string; pushed_at?: string; description?: string | null }[];
  return list.map((x) => ({ name: x.full_name, private: x.private, branch: x.default_branch, pushedAt: x.pushed_at ? Date.parse(x.pushed_at) : undefined, description: x.description || undefined }));
}

/**
 * A checkout of the repository for the CLI to start its cloud session from (the CLIs take the
 * repository from the folder's git remote): a fresh clone per session under
 * <dataDir>/cloud/<owner>/<name>/, so work pulled down into one session's folder is never touched
 * by another. The work happens on the vendor's machines, so the clone is as small as git makes it:
 * one commit deep, no file contents until something reads them (blobless) and only the files at the
 * top of the repository checked out (sparse). removeCloudCheckout takes it away with its session.
 */
/** One commit deep, blobless, sparse (top-level files only): a few kilobytes of a large repository. */
export const CLONE_FLAGS = ["--depth", "1", "--filter=blob:none", "--sparse"];

/** A branch name Somnio passes to git (no options, no ranges). */
export function validBranch(branch: string): boolean {
  return BRANCH.test(branch) && !branch.startsWith("-") && !branch.includes("..") && !branch.endsWith("/") && !branch.endsWith(".lock");
}

/**
 * What a cloud session started on an existing branch is told with its first prompt (stripped from
 * what Somnio shows, like the inbox note).
 */
export function branchNote(branch: string, readOnly = false): string {
  const body = readOnly
    ? `This session reads the existing branch ${branch} (checked out at start). It is read only: make no commits, and push no branch, ${branch} included.`
    : `This session works on the existing branch ${branch} (checked out at start). Commits for this work go to ${branch} (you may push them with git push origin HEAD:${branch}); do not create or push any other branch for it, and do not open another pull request for it.`;
  return ["<somnio-note>", body, "</somnio-note>"].join("\n");
}

/**
 * The GitHub repositories a workspace repository references as git submodules, read from the
 * .gitmodules of its checkout (Somnio's cloud checkouts have the top-level files): the path each is
 * at and its owner/name. Other hosts and malformed entries are left out.
 */
export function workspaceRepos(dir: string): { path: string; repo: string }[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, ".gitmodules"), "utf8");
  } catch {
    return [];
  }
  const out: { path: string; repo: string }[] = [];
  for (const block of text.split(/^\s*\[submodule\b[^\]]*\]\s*$/m).slice(1)) {
    const at = /^\s*path\s*=\s*(.+?)\s*$/m.exec(block)?.[1];
    const url = /^\s*url\s*=\s*(.+?)\s*$/m.exec(block)?.[1];
    const m = url && /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url);
    if (!at || !m || at.includes("..") || /[\0\r\n]/.test(at)) continue;
    const repo = m[1]!;
    if (validRepo(repo) && !out.some((x) => x.path === at)) out.push({ path: at, repo });
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * What a cloud session started on a workspace repository (one that references other repositories as
 * git submodules) is told with its first prompt: the vendors' clouds may check out only the
 * workspace, so it names the repositories and where they belong.
 */
export function workspaceNote(subs: { path: string; repo: string }[]): string {
  const list = subs.map((x) => `${x.repo} at ${x.path}/`).join(", ");
  const body = `This repository is a workspace: it references ${list} as git submodules. If a submodule folder is empty, run \`git submodule update --init\`; where that can't fetch it, add or clone that repository yourself. Work on each repository's code in its own repository (its own branches and pull requests).`;
  return ["<somnio-note>", body, "</somnio-note>"].join("\n");
}

/**
 * branch: an existing branch to check out instead of the default one. The CLIs start their cloud
 * session at the folder's current branch, so the session works on it rather than on a new one.
 */
export async function cloudCheckout(dataDir: string, repo: string, env: Record<string, string>, signal?: AbortSignal, branch?: string): Promise<string> {
  if (!validRepo(repo)) throw new Error(`Not a GitHub repository: ${repo}`);
  if (branch !== undefined && !validBranch(branch)) throw new Error(`Not a branch name: ${branch}`);
  const flags = branch ? ["--branch", branch, ...CLONE_FLAGS] : CLONE_FLAGS;
  const [owner, name] = repo.split("/") as [string, string];
  const dir = path.join(dataDir, "cloud", owner, name, `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  const gh = resolveCommand("gh", env);
  const git = resolveCommand("git", env);
  if (!gh && !git) throw new Error("git is not installed");
  const c = gh
    ? await cloneRun(gh, ["repo", "clone", repo, dir, "--", ...flags], gitEnv, 300000, signal)
    : await cloneRun(git!, ["clone", ...flags, `https://github.com/${repo}.git`, dir], gitEnv, 300000, signal);
  if (c.code !== 0 || signal?.aborted) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    if (signal?.aborted) throw new Error("Stopped");
    throw new Error(c.stderr.trim().split(/\r?\n/).pop() || `Couldn't clone ${repo}${branch ? ` at ${branch}` : ""}`);
  }
  return dir;
}

/** Whether `cwd` is one of Somnio's per-session cloud checkouts (<dataDir>/cloud/<owner>/<name>/<id>). */
export function isCloudCheckout(dataDir: string, cwd: string): boolean {
  const rel = path.relative(path.join(dataDir, "cloud"), cwd);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && rel.split(/[\\/]/).length === 3;
}

/** Remove a session's checkout, if it is one of Somnio's cloud checkouts. */
export function removeCloudCheckout(dataDir: string, cwd: string): void {
  if (!isCloudCheckout(dataDir, cwd)) return;
  fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 }, () => undefined);
}

/**
 * Remove the cloud checkouts no session uses any more (left by a crash, or by an older Somnio that
 * did not clean up). `inUse` holds the folders of every session Somnio knows. Folders younger than
 * `graceMs` stay: a session may be starting in one. Returns the folders removed.
 */
export function sweepCloudCheckouts(dataDir: string, inUse: Iterable<string>, graceMs = 10 * 60_000): string[] {
  const root = path.join(dataDir, "cloud");
  const keep = [...inUse];
  const removed: string[] = [];
  const list = (dir: string) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return [];
    }
  };
  for (const owner of list(root)) {
    for (const name of list(path.join(root, owner.name))) {
      const repoDir = path.join(root, owner.name, name.name);
      for (const one of list(repoDir)) {
        const dir = path.join(repoDir, one.name);
        // A session working in the checkout or anywhere inside it keeps it.
        if (keep.some((c) => within(dir, c))) continue;
        try {
          if (Date.now() - fs.statSync(dir).mtimeMs < graceMs) continue;
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
          removed.push(dir);
        } catch {
          /* in use (Windows) or gone: next start tries again */
        }
      }
      try {
        fs.rmdirSync(repoDir);
      } catch {
        /* not empty */
      }
    }
  }
  return removed;
}

/** What a branch of a GitHub repository changes against the default branch, read from GitHub. */
export interface RemoteChange {
  repo: string;
  branch: string;
  /** The default branch it is compared with. */
  base: string;
  /** The branch's head commit, when GitHub names it. */
  head?: string;
  /** The open pull request from the branch, if any. */
  pr?: number;
  files: string[];
  /** The patches GitHub returns, as one unified diff (GitHub leaves out very large files). */
  diff: string;
  /** Each file as GitHub lists it: status, lines added and removed, and its patch when GitHub gives one. */
  entries?: RemoteFile[];
}

/** One file of a RemoteChange. */
export interface RemoteFile {
  path: string;
  orig?: string;
  /** GitHub's status: added, removed, modified, renamed, copied, changed, unchanged. */
  status?: string;
  add?: number;
  del?: number;
  patch?: string;
}

const BRANCH = /^[A-Za-z0-9._/-]+$/;

/** A `gh api` reader: the parsed JSON, or an error carrying GitHub's status (404 and the like). */
export type GhApi = (path: string) => Promise<unknown>;

/** `gh api` with `env`. */
export function ghApi(env: Record<string, string>): GhApi {
  const gh = resolveCommand("gh", env);
  return async (p: string) => {
    if (!gh) throw new Error("GitHub CLI (gh) is not installed");
    const r = await run(gh, ["api", p], { env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }, timeout: 30000 });
    if (r.code !== 0) {
      const msg = r.stderr.trim().split(/\r?\n/).pop() || `gh api ${p} failed`;
      throw Object.assign(new Error(msg), { status: Number(/\(HTTP (\d{3})\)/.exec(r.stderr)?.[1]) || undefined });
    }
    return JSON.parse(r.stdout) as unknown;
  };
}

const notFound = (e: unknown) => (e as { status?: number }).status === 404 || /\bNot Found\b|\(HTTP 404\)/.test((e as Error).message ?? "");

/**
 * A cloud session's pushed work from GitHub: its pull request when it has one (named, or open from
 * its branch), else its branch against the default branch. A branch GitHub doesn't have (never
 * pushed, or a stale name) falls back to the pull request the session reported; a 404 says whether
 * the repository or the branch could not be read.
 */
export async function githubChange(repo: string, ref: { branch?: string; pr?: number }, env: Record<string, string>, api: GhApi = ghApi(env)): Promise<RemoteChange> {
  if (!validRepo(repo)) throw new Error(`Not a GitHub repository: ${repo}`);
  let branch = ref.branch;
  if (branch !== undefined && (!BRANCH.test(branch) || branch.includes(".."))) throw new Error(`Not a branch name: ${branch}`);
  if (ref.pr !== undefined && !(Number.isInteger(ref.pr) && ref.pr > 0)) throw new Error(`Not a pull request number: ${ref.pr}`);
  // A detached checkout reports HEAD: no branch at all.
  if (branch === "HEAD") branch = undefined;
  if (!branch && !ref.pr) throw new Error("No branch or pull request to read");
  type File = { filename?: string; previous_filename?: string; status?: string; patch?: string; additions?: number; deletions?: number };
  const entries = (list: File[]): RemoteFile[] =>
    list
      .filter((f) => f.filename)
      .map((f) => ({ path: f.filename!, orig: f.previous_filename || undefined, status: f.status, add: typeof f.additions === "number" ? f.additions : undefined, del: typeof f.deletions === "number" ? f.deletions : undefined, patch: f.patch }));
  type Pull = { number?: number; head?: { ref?: string; sha?: string }; base?: { ref?: string } };
  const asDiff = (list: File[]) =>
    list
      .filter((f) => f.filename)
      .map((f) => `diff --git a/${f.previous_filename ?? f.filename} b/${f.filename}\n${f.status ? `# ${f.status}\n` : ""}${f.patch ?? "(no patch from GitHub: binary or too large; read the file)"}`)
      .join("\n");
  const enc = (b: string) => b.split("/").map(encodeURIComponent).join("/");
  // A 404 on a private repository also means "this sign-in can't see it": say which.
  const unreadable = async (e: unknown): Promise<Error> => {
    if (!notFound(e)) return e as Error;
    const repoOk = await api(`repos/${repo}`).then(() => true, () => false);
    if (repoOk && !branch && ref.pr) return new Error(`Pull request #${ref.pr} is not on ${repo}`);
    return repoOk ? (e as Error) : new Error(`GitHub can't show ${repo} to the account gh uses here (not found, or no access): sign in to GitHub in Somnio's settings or with gh auth login`);
  };
  const [owner] = repo.split("/");
  const openFrom = async (b: string) => ((await api(`repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${b}`)}`).catch(() => [])) as Pull[])[0];
  const pullOf = async (n: number): Promise<Pull | undefined> => {
    try {
      return (await api(`repos/${repo}/pulls/${n}`)) as Pull;
    } catch (e) {
      if (!notFound(e)) throw e;
      if (!branch) throw await unreadable(e);
      // A stale pull request number: the branch decides.
      return undefined;
    }
  };
  const branchExists = async (b: string) => api(`repos/${repo}/branches/${enc(b)}`).then(() => true, (e) => (notFound(e) ? false : true));

  let p: Pull | undefined;
  if (ref.pr) p = await pullOf(ref.pr);
  if (p && branch && p.head?.ref && p.head.ref !== branch) {
    // A pull request from another branch than the one the session works on is not its work, unless
    // that branch is not on GitHub at all (a local or stale name): then the reported pull request is.
    const open = await openFrom(branch);
    if (open?.number) p = await pullOf(open.number);
    else if (await branchExists(branch)) p = undefined;
  } else if (!p && branch) {
    const open = await openFrom(branch);
    if (open?.number) p = await pullOf(open.number);
  }
  if (p?.number) {
    const pr = p.number;
    const list: File[] = [];
    // GitHub lists at most 3000 files, 100 a page.
    for (let page = 1; page <= 30; page++) {
      const got = (await api(`repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`)) as File[];
      list.push(...got);
      if (got.length < 100) break;
    }
    return { repo, branch: p.head?.ref || branch || `pull/${pr}`, base: p.base?.ref || "main", head: p.head?.sha, pr, files: list.map((f) => f.filename).filter((f): f is string => !!f), diff: asDiff(list), entries: entries(list) };
  }
  if (!branch) throw new Error(`Pull request #${ref.pr} is not open on ${repo}`);
  let info: { default_branch?: string };
  try {
    info = (await api(`repos/${repo}`)) as typeof info;
  } catch (e) {
    throw await unreadable(e);
  }
  const base = info.default_branch || "main";
  let cmp: { commits?: { sha?: string }[]; files?: File[] };
  try {
    cmp = (await api(`repos/${repo}/compare/${enc(base)}...${enc(branch)}`)) as typeof cmp;
  } catch (e) {
    if (notFound(e)) throw new Error(`Branch ${branch} is not on GitHub (${repo}): not pushed yet, or pushed under another name`);
    throw e;
  }
  const files = (cmp.files ?? []).map((f) => f.filename).filter((f): f is string => !!f);
  return { repo, branch, base, head: cmp.commits?.at(-1)?.sha, files, diff: asDiff(cmp.files ?? []), entries: entries(cmp.files ?? []) };
}

/**
 * Where a cloud session's work is, for seats that judge it (a council on a cloud session): the
 * pushed branch or pull request, how to read it, and a warning that the local folder holds none of it.
 */
export function cloudWorkNote(s: { cloud?: { repo?: string; branch?: string; pr?: number } } | undefined): string {
  const repo = s?.cloud?.repo;
  if (!repo) return "";
  const { branch, pr } = s!.cloud!;
  if (!branch && !pr) return `The work is a cloud session on ${repo} that has not reported a pushed branch or pull request: judge only what the subject shows. The working folder is a minimal checkout that holds none of the work; do not judge it.`;
  // The branch the session reported is its work; a PR is named only as where that branch may be up for review.
  const where = branch ? `branch ${branch}${pr ? ` (pull request #${pr} if its head is ${branch}; otherwise ignore that PR)` : ""}` : `pull request #${pr}`;
  const head = branch ? `refs/heads/${branch}` : `refs/pull/${pr}/head`;
  return `The work is a cloud session on ${repo}, pushed to ${where}. Read it from GitHub (git fetch --depth=500 origin +${head}:refs/remotes/review/head, then diff it against its base). The working folder is a minimal checkout that holds none of the work; do not judge it.`;
}
