import { execFile } from "node:child_process";
import os from "node:os";

import type { GitCheck, GitPullRequest } from "@somnio/protocol";

import { push, rootOf } from "./git.js";

let ghToken: () => string | undefined = () => undefined;
let ghReadable: (repo: string) => boolean = () => true;
/** Somnio's own GitHub sign-in, when it holds one, for Somnio's gh calls; `readable` applies Somnio's repository rules. */
export function setGhToken(get: () => string | undefined, readable?: (repo: string) => boolean): void {
  ghToken = get;
  ghReadable = readable ?? (() => true);
}

/** `env` with Somnio's own GitHub sign-in for gh reading `repo`, unless it names a token of its own or Somnio's rules hide the repository. */
export function withGhToken(env: Record<string, string>, repo?: string): Record<string, string> {
  const token = ghToken();
  if (repo && !ghReadable(repo)) return env;
  return token && !env.GH_TOKEN && !env.GITHUB_TOKEN ? { ...env, GH_TOKEN: token } : env;
}

/** Run the user's own `gh` CLI. Prompts and update checks are off; `missing` when gh isn't installed. */
function gh(cwd: string, args: string[], timeout = 30_000): Promise<{ code: number | null; stdout: string; stderr: string; missing?: boolean }> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      args,
      { cwd, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, ...(ghToken() && !process.env.GH_TOKEN ? { GH_TOKEN: ghToken() } : {}), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" } },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === "number" ? (err as any).code : null) : 0;
        resolve({ code, stdout: `${stdout}`, stderr: `${stderr}`, missing: (err as any)?.code === "ENOENT" || undefined });
      },
    );
  });
}

const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

/** One entry of `statusCheckRollup`: a check run (name/status/conclusion) or a commit status (context/state). */
export function toCheck(c: any): GitCheck {
  const name = String(c?.name ?? c?.context ?? "check");
  const url = c?.detailsUrl || c?.targetUrl || undefined;
  if (c?.__typename === "StatusContext" || ("state" in (c ?? {}) && !("status" in (c ?? {})))) {
    const s = String(c?.state ?? "").toUpperCase();
    return { name, url, state: s === "SUCCESS" ? "pass" : FAILED.has(s) ? "fail" : "pending" };
  }
  if (String(c?.status ?? "").toUpperCase() !== "COMPLETED") return { name, url, state: "pending" };
  const k = String(c?.conclusion ?? "").toUpperCase();
  return { name, url, state: FAILED.has(k) ? "fail" : k === "SKIPPED" || k === "NEUTRAL" ? "skip" : "pass" };
}

export function parsePr(json: string): GitPullRequest {
  const p = JSON.parse(json);
  const checks: GitCheck[] = Array.isArray(p.statusCheckRollup) ? p.statusCheckRollup.map(toCheck) : [];
  const state = String(p.state ?? "").toUpperCase();
  return {
    number: Number(p.number),
    title: String(p.title ?? ""),
    url: String(p.url ?? ""),
    state: state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open",
    draft: !!p.isDraft || undefined,
    review: p.reviewDecision ? String(p.reviewDecision).toLowerCase() : undefined,
    autoMerge: p.autoMergeRequest ? true : undefined,
    branch: p.headRefName ? String(p.headRefName) : undefined,
    createdAt: Date.parse(String(p.createdAt ?? "")) || undefined,
    checks,
    summary: checks.some((c) => c.state === "fail") ? "fail" : checks.some((c) => c.state === "pending") ? "pending" : checks.length ? "pass" : "none",
  };
}

/**
 * The pull request for the folder's current branch, through the user's `gh`.
 * null when gh is missing, not signed in, or the repo isn't on GitHub; `{ pr: null }` when the branch has none.
 */
export async function prStatus(cwd: string): Promise<{ pr: GitPullRequest | null } | null> {
  return prView(await rootOf(cwd), []);
}

/** The pull request of a repository's branch (a cloud session's), through the user's `gh`. */
export function prOfBranch(repo: string, branch: string): Promise<{ pr: GitPullRequest | null } | null> {
  return prView(os.homedir(), [branch, "--repo", repo]);
}

const PR_FIELDS = "number,title,url,state,isDraft,reviewDecision,statusCheckRollup,headRefName,createdAt";

async function prView(cwd: string, target: string[]): Promise<{ pr: GitPullRequest | null } | null> {
  let r = await gh(cwd, ["pr", "view", ...target, "--json", `${PR_FIELDS},autoMergeRequest`]);
  // An older gh that doesn't know the auto-merge field still answers the rest.
  if (r.code !== 0 && /unknown json field/i.test(r.stderr)) r = await gh(cwd, ["pr", "view", ...target, "--json", PR_FIELDS]);
  if (r.missing) return null;
  if (r.code === 0) return { pr: parsePr(r.stdout) };
  if (/no (open )?pull requests? found/i.test(r.stderr)) return { pr: null };
  return null;
}

/** Push the branch when needed, then open a pull request with gh: the given title and body, else both from the commits. */
export async function createPr(cwd: string, draft: boolean, texts?: { title: string; body: string }): Promise<{ url: string }> {
  const root = await rootOf(cwd);
  await push(root);
  const fill = texts?.title ? ["--title", texts.title, "--body", texts.body || " "] : ["--fill"];
  const r = await gh(root, ["pr", "create", ...fill, ...(draft ? ["--draft"] : [])], 120_000);
  if (r.missing) throw new Error("gh not found");
  if (r.code !== 0) throw new Error((r.stderr.trim() || r.stdout.trim() || "gh pr create failed").split(/\r?\n/).slice(-4).join("\n"));
  const url = r.stdout.match(/https?:\/\/\S+/g)?.pop() ?? "";
  return { url };
}
