import { execFile } from "node:child_process";

import { git } from "./git.js";
import { demand, isProtected, repoOfRemote } from "./github-rules.js";
import type { GithubService } from "./github-service.js";
import type { McpHost, McpTool } from "./mcp.js";

/**
 * Somnio's GitHub tools, offered to every session of every vendor (cloud sessions too, through
 * the relay), on Somnio's one GitHub sign-in. Each call goes through the person's rules and is
 * logged with the session that made it.
 */

const REPO = { type: "string", description: "owner/name; defaults to this session's folder's GitHub remote" };
const NUM = { type: "number" };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: { repo: REPO, ...properties }, required });

const TOOLS: McpTool[] = [
  { name: "github_repo", description: "A GitHub repository: default branch, visibility, the account's permissions and Somnio's rules for it.", inputSchema: obj({}) },
  { name: "github_branches", description: "Branches of a repository, with protected flags.", inputSchema: obj({}) },
  { name: "github_prs", description: "List pull requests.", inputSchema: obj({ state: { type: "string", enum: ["open", "closed", "all"] }, head: { type: "string", description: "Filter by head branch" } }) },
  { name: "github_pr", description: "One pull request with its checks, reviews and mergeability.", inputSchema: obj({ number: NUM }, ["number"]) },
  {
    name: "github_pr_create",
    description: "Open a pull request. head defaults to the folder's current branch (push it first with github_push), base to the default branch.",
    inputSchema: obj({ title: { type: "string" }, body: { type: "string" }, head: { type: "string" }, base: { type: "string" }, draft: { type: "boolean" } }, ["title"]),
  },
  {
    name: "github_pr_update",
    description: "Edit a pull request: title, body, base, state (open/closed), draft (true converts to draft, false marks ready for review).",
    inputSchema: obj({ number: NUM, title: { type: "string" }, body: { type: "string" }, base: { type: "string" }, state: { type: "string", enum: ["open", "closed"] }, draft: { type: "boolean" } }, ["number"]),
  },
  { name: "github_comment", description: "Comment on a pull request or issue.", inputSchema: obj({ number: NUM, body: { type: "string" } }, ["number", "body"]) },
  {
    name: "github_review",
    description: "Review a pull request: APPROVE, REQUEST_CHANGES or COMMENT, with optional line comments.",
    inputSchema: obj(
      {
        number: NUM,
        event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
        body: { type: "string" },
        comments: { type: "array", items: { type: "object", properties: { path: { type: "string" }, line: NUM, side: { type: "string", enum: ["LEFT", "RIGHT"] }, body: { type: "string" } }, required: ["path", "line", "body"] } },
      },
      ["number", "event"],
    ),
  },
  { name: "github_merge", description: "Merge a pull request, where the person's Somnio rules allow merging.", inputSchema: obj({ number: NUM, method: { type: "string", enum: ["merge", "squash", "rebase"] }, title: { type: "string" }, message: { type: "string" } }, ["number"]) },
  { name: "github_checks", description: "CI checks for a pull request (number) or a ref; the default is the folder's HEAD commit. Failed GitHub Actions checks carry a job id for github_ci_log.", inputSchema: obj({ number: NUM, ref: { type: "string" } }) },
  { name: "github_ci_log", description: "The log of a GitHub Actions job (the tail by default).", inputSchema: obj({ job_id: NUM, lines: { type: "number", description: "Lines from the end, default 300" } }, ["job_id"]) },
  { name: "github_issues", description: "List issues (pull requests left out).", inputSchema: obj({ state: { type: "string", enum: ["open", "closed", "all"] }, labels: { type: "string", description: "Comma separated" } }) },
  { name: "github_issue", description: "One issue with its comments.", inputSchema: obj({ number: NUM }, ["number"]) },
  { name: "github_issue_create", description: "Open an issue.", inputSchema: obj({ title: { type: "string" }, body: { type: "string" }, labels: { type: "array", items: { type: "string" } } }, ["title"]) },
  { name: "github_issue_update", description: "Edit an issue: title, body, state, labels.", inputSchema: obj({ number: NUM, title: { type: "string" }, body: { type: "string" }, state: { type: "string", enum: ["open", "closed"] }, labels: { type: "array", items: { type: "string" } } }, ["number"]) },
  { name: "github_push", description: "Push the folder's current branch to GitHub with Somnio's GitHub access (sets the upstream when it has none).", inputSchema: { type: "object", properties: { branch: { type: "string", description: "Remote branch name, default the local branch's" } } } },
  {
    name: "github_commit",
    description: "Commit files straight to a branch on GitHub, with no local checkout (for cloud sessions without the vendor's GitHub app). Creates the branch from base when missing. A file with delete: true is removed.",
    inputSchema: obj(
      {
        branch: { type: "string" },
        base: { type: "string", description: "Branch to start from when branch doesn't exist; default the default branch" },
        message: { type: "string" },
        files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, base64: { type: "boolean", description: "content is base64" }, delete: { type: "boolean" } }, required: ["path"] } },
      },
      ["branch", "message", "files"],
    ),
  },
  {
    name: "github_api",
    description: "Any GitHub REST call (method, path such as /repos/o/r/labels, JSON body), under the same rules: reads need read access, writes write access, merges the merge rule.",
    inputSchema: { type: "object", properties: { method: { type: "string" }, path: { type: "string" }, body: { type: "object" } }, required: ["method", "path"] },
  },
];

const enc = (s: string) => s.split("/").map(encodeURIComponent).join("/");
const out = (v: unknown) => JSON.stringify(v, null, 1);

function prLine(p: any) {
  return { number: p.number, title: p.title, state: p.merged_at ? "merged" : p.state, draft: p.draft || undefined, head: p.head?.ref, base: p.base?.ref, author: p.user?.login, url: p.html_url };
}

function checkLine(c: any) {
  const state = c.status !== "completed" ? "pending" : ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(c.conclusion) ? "fail" : c.conclusion === "skipped" || c.conclusion === "neutral" ? "skip" : "pass";
  return { name: c.name, state, job_id: c.app?.slug === "github-actions" ? c.id : undefined, url: c.html_url || c.details_url };
}

export class GithubTools implements McpHost<string> {
  constructor(private readonly gh: GithubService) {}

  get instructions(): string | undefined {
    return this.gh.auth.token()
      ? "GitHub: Somnio holds the person's GitHub sign-in for every agent. The github_* tools (pull requests, reviews, checks and CI logs, issues, merges, pushes) and plain git and gh in local sessions use it, under the person's rules in Somnio; no vendor GitHub app is needed."
      : undefined;
  }

  tools(): McpTool[] {
    return this.gh.auth.token() ? TOOLS : [];
  }

  private async repo(callerId: string, args: Record<string, unknown>): Promise<string> {
    const given = typeof args.repo === "string" ? args.repo.trim() : "";
    if (given) {
      if (!/^[\w.-]+\/[\w.-]+$/.test(given)) throw new Error("repo must be owner/name");
      return given;
    }
    const found = await this.gh.repoOf(this.gh.sessionOf(callerId)?.cwd);
    if (!found) throw new Error("No repo given and this session's folder has no GitHub remote");
    return found;
  }

  async call(callerId: string, name: string, args: Record<string, unknown>): Promise<string> {
    let repo: string | undefined;
    let target: string | undefined = args.number !== undefined ? `#${String(args.number)}` : undefined;
    try {
      if (name !== "github_api" && name !== "github_push") repo = await this.repo(callerId, args);
      const r = await this.run(callerId, name, args, repo, (t) => (target = t), (x) => (repo = x));
      this.gh.audit({ sessionId: callerId, action: name, repo, target, ok: true });
      return r;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.gh.audit({ sessionId: callerId, action: name, repo, target, ok: false, error: error.slice(0, 300) });
      throw e;
    }
  }

  private async run(callerId: string, name: string, a: Record<string, unknown>, repo: string | undefined, setTarget: (t: string) => void, setRepo: (r: string) => void): Promise<string> {
    const gh = this.gh;
    const R = repo ? `/repos/${enc(repo)}` : "";
    const policy = repo ? gh.policy(repo) : undefined;
    const need = (n: "read" | "write" | "merge", branch?: string) => demand(policy!, repo!, n, branch);
    const num = () => {
      const n = Number(a.number);
      if (!Number.isInteger(n) || n <= 0) throw new Error("number is required");
      return n;
    };
    const str = (k: string) => (typeof a[k] === "string" && (a[k] as string) ? (a[k] as string) : undefined);
    switch (name) {
      case "github_repo": {
        need("read");
        const r = await gh.api("GET", R);
        return out({ repo: r.full_name, private: r.private, default_branch: r.default_branch, permissions: r.permissions, url: r.html_url, somnio_rules: policy });
      }
      case "github_branches": {
        need("read");
        const list = await gh.api<any[]>("GET", `${R}/branches?per_page=100`);
        return out(list.map((b) => ({ name: b.name, protected: b.protected || undefined, somnio_protected: isProtected(policy!, b.name) || undefined })));
      }
      case "github_prs": {
        need("read");
        const q = new URLSearchParams({ state: str("state") ?? "open", per_page: "50" });
        if (str("head")) q.set("head", `${repo!.split("/")[0]}:${str("head")}`);
        return out((await gh.api<any[]>("GET", `${R}/pulls?${q}`)).map(prLine));
      }
      case "github_pr": {
        need("read");
        const n = num();
        const p = await gh.api("GET", `${R}/pulls/${n}`);
        const [checks, reviews] = await Promise.all([gh.api("GET", `${R}/commits/${p.head.sha}/check-runs?per_page=100`).catch(() => ({ check_runs: [] })), gh.api<any[]>("GET", `${R}/pulls/${n}/reviews?per_page=100`).catch(() => [])]);
        return out({ ...prLine(p), body: p.body, mergeable: p.mergeable, mergeable_state: p.mergeable_state, head_sha: p.head.sha, checks: (checks.check_runs ?? []).map(checkLine), reviews: reviews.map((x) => ({ author: x.user?.login, state: x.state, body: x.body || undefined })) });
      }
      case "github_pr_create": {
        const cwd = gh.sessionOf(callerId)?.cwd;
        const head = str("head") ?? (cwd ? (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() : undefined);
        if (!head || head === "HEAD") throw new Error("head is required (the folder has no current branch)");
        const base = str("base") ?? (await gh.api("GET", R)).default_branch;
        need("write");
        const p = await gh.api("POST", `${R}/pulls`, { title: str("title"), body: str("body") ?? "", head, base, draft: a.draft === true });
        setTarget(`#${p.number}`);
        return out(prLine(p));
      }
      case "github_pr_update": {
        need("write");
        const n = num();
        const patch: Record<string, unknown> = {};
        for (const k of ["title", "body", "base", "state"]) if (typeof a[k] === "string") patch[k] = a[k];
        if (typeof patch.base === "string") need("write", patch.base);
        let p = Object.keys(patch).length ? await gh.api("PATCH", `${R}/pulls/${n}`, patch) : await gh.api("GET", `${R}/pulls/${n}`);
        if (typeof a.draft === "boolean" && a.draft !== !!p.draft) {
          // Draft state only changes through GraphQL.
          const mutation = a.draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
          await gh.api("POST", "/graphql", { query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { clientMutationId } }`, variables: { id: p.node_id } });
          p = { ...p, draft: a.draft };
        }
        return out(prLine(p));
      }
      case "github_comment": {
        need("write");
        const c = await gh.api("POST", `${R}/issues/${num()}/comments`, { body: str("body") ?? "" });
        return out({ url: c.html_url });
      }
      case "github_review": {
        need("write");
        const comments = Array.isArray(a.comments) ? (a.comments as any[]).map((c) => ({ path: String(c.path), line: Number(c.line), side: c.side ?? "RIGHT", body: String(c.body) })) : undefined;
        const r = await gh.api("POST", `${R}/pulls/${num()}/reviews`, { event: str("event"), body: str("body"), comments });
        return out({ state: r.state, url: r.html_url });
      }
      case "github_merge": {
        const n = num();
        const p = await gh.api("GET", `${R}/pulls/${n}`);
        need("merge", p.base?.ref);
        const r = await gh.api("PUT", `${R}/pulls/${n}/merge`, { merge_method: str("method") ?? "merge", commit_title: str("title"), commit_message: str("message") });
        return out({ merged: r.merged, sha: r.sha, message: r.message });
      }
      case "github_checks": {
        need("read");
        let ref = str("ref");
        if (a.number !== undefined) ref = (await gh.api("GET", `${R}/pulls/${num()}`)).head.sha;
        if (!ref) {
          const cwd = gh.sessionOf(callerId)?.cwd;
          if (!cwd) throw new Error("ref or number is required");
          ref = (await git(cwd, ["rev-parse", "HEAD"])).trim();
        }
        setTarget(ref);
        const [runs, statuses] = await Promise.all([gh.api("GET", `${R}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`), gh.api("GET", `${R}/commits/${encodeURIComponent(ref)}/status`).catch(() => ({ statuses: [] }))]);
        const checks = [...(runs.check_runs ?? []).map(checkLine), ...(statuses.statuses ?? []).map((s: any) => ({ name: s.context, state: s.state === "success" ? "pass" : s.state === "pending" ? "pending" : "fail", url: s.target_url }))];
        const summary = checks.some((c) => c.state === "fail") ? "fail" : checks.some((c) => c.state === "pending") ? "pending" : checks.length ? "pass" : "none";
        return out({ ref, summary, checks });
      }
      case "github_ci_log": {
        need("read");
        const id = Number(a.job_id);
        if (!Number.isInteger(id)) throw new Error("job_id is required");
        setTarget(`job ${id}`);
        const text = await gh.api<string>("GET", `${R}/actions/jobs/${id}/logs`, undefined, { raw: true });
        const lines = text.split(/\r?\n/);
        const keep = Math.min(Math.max(Number(a.lines) || 300, 1), 5000);
        return (lines.length > keep ? `[${lines.length - keep} earlier lines left out]\n` : "") + lines.slice(-keep).join("\n");
      }
      case "github_issues": {
        need("read");
        const q = new URLSearchParams({ state: str("state") ?? "open", per_page: "50" });
        if (str("labels")) q.set("labels", str("labels")!);
        const list = await gh.api<any[]>("GET", `${R}/issues?${q}`);
        return out(list.filter((i) => !i.pull_request).map((i) => ({ number: i.number, title: i.title, state: i.state, labels: i.labels?.map((l: any) => l.name), author: i.user?.login, url: i.html_url })));
      }
      case "github_issue": {
        need("read");
        const n = num();
        const [i, comments] = await Promise.all([gh.api("GET", `${R}/issues/${n}`), gh.api<any[]>("GET", `${R}/issues/${n}/comments?per_page=100`)]);
        return out({ number: i.number, title: i.title, state: i.state, body: i.body, labels: i.labels?.map((l: any) => l.name), author: i.user?.login, url: i.html_url, comments: comments.map((c) => ({ author: c.user?.login, body: c.body })) });
      }
      case "github_issue_create": {
        need("write");
        const i = await gh.api("POST", `${R}/issues`, { title: str("title"), body: str("body"), labels: Array.isArray(a.labels) ? a.labels : undefined });
        setTarget(`#${i.number}`);
        return out({ number: i.number, url: i.html_url });
      }
      case "github_issue_update": {
        need("write");
        const patch: Record<string, unknown> = {};
        for (const k of ["title", "body", "state"]) if (typeof a[k] === "string") patch[k] = a[k];
        if (Array.isArray(a.labels)) patch.labels = a.labels;
        const i = await gh.api("PATCH", `${R}/issues/${num()}`, patch);
        return out({ number: i.number, state: i.state, url: i.html_url });
      }
      case "github_push":
        return this.push(callerId, a, setTarget, setRepo);
      case "github_commit":
        return this.commit(repo!, a, need, setTarget);
      case "github_api":
        return this.raw(a, setTarget, setRepo);
    }
    throw new Error(`Unknown tool ${name}`);
  }

  private async push(callerId: string, a: Record<string, unknown>, setTarget: (t: string) => void, setRepo: (r: string) => void): Promise<string> {
    const cwd = this.gh.sessionOf(callerId)?.cwd;
    if (!cwd) throw new Error("This session has no folder");
    const local = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (!local || local === "HEAD") throw new Error("No current branch");
    const upstream = (await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { okCodes: [0, 128] }).catch(() => "")).trim();
    const remote = upstream.includes("/") ? upstream.split("/")[0] : "origin";
    const remoteBranch = typeof a.branch === "string" && a.branch ? a.branch : upstream.includes("/") ? upstream.slice(remote.length + 1) : local;
    const url = (await git(cwd, ["remote", "get-url", "--push", remote])).trim();
    const repo = repoOfRemote(url);
    if (!repo) throw new Error(`${remote} is not a GitHub remote`);
    setRepo(repo);
    setTarget(remoteBranch);
    demand(this.gh.policy(repo), repo, "write", remoteBranch);
    const token = this.gh.auth.token()!;
    // Somnio's token for this one push, in the process environment (not its arguments), over https.
    const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    const env = {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: header,
      GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_1: "",
      GIT_TERMINAL_PROMPT: "0",
    };
    const target = `https://github.com/${repo}.git`;
    const res = await gitEnv(cwd, ["push", target, `HEAD:refs/heads/${remoteBranch}`], env);
    // Pushed by URL, so the remote's tracking ref and the branch's upstream are set here.
    await git(cwd, ["update-ref", `refs/remotes/${remote}/${remoteBranch}`, "HEAD"]).catch(() => "");
    if (!upstream) {
      await git(cwd, ["config", `branch.${local}.remote`, remote]).catch(() => "");
      await git(cwd, ["config", `branch.${local}.merge`, `refs/heads/${remoteBranch}`]).catch(() => "");
    }
    return res.trim() || `Pushed ${local} to ${repo}:${remoteBranch}`;
  }

  private async commit(repo: string, a: Record<string, unknown>, need: (n: "read" | "write" | "merge", branch?: string) => void, setTarget: (t: string) => void): Promise<string> {
    const gh = this.gh;
    const R = `/repos/${enc(repo)}`;
    const branch = String(a.branch ?? "").trim();
    if (!branch) throw new Error("branch is required");
    setTarget(branch);
    need("write", branch);
    const files = Array.isArray(a.files) ? (a.files as any[]) : [];
    if (!files.length) throw new Error("files is required");
    let parent: string;
    let exists = true;
    try {
      parent = (await gh.api("GET", `${R}/git/ref/heads/${enc(branch)}`)).object.sha;
    } catch {
      exists = false;
      const base = typeof a.base === "string" && a.base ? a.base : (await gh.api("GET", R)).default_branch;
      parent = (await gh.api("GET", `${R}/git/ref/heads/${enc(base)}`)).object.sha;
    }
    const baseTree = (await gh.api("GET", `${R}/git/commits/${parent}`)).tree.sha;
    const tree = await Promise.all(
      files.map(async (f) => {
        const p = String(f.path ?? "").replace(/^\/+/, "");
        if (!p) throw new Error("Every file needs a path");
        if (f.delete === true) return { path: p, mode: "100644", type: "blob", sha: null };
        const blob = await gh.api("POST", `${R}/git/blobs`, { content: String(f.content ?? ""), encoding: f.base64 === true ? "base64" : "utf-8" });
        return { path: p, mode: "100644", type: "blob", sha: blob.sha };
      }),
    );
    const t = await gh.api("POST", `${R}/git/trees`, { base_tree: baseTree, tree });
    const c = await gh.api("POST", `${R}/git/commits`, { message: String(a.message ?? ""), tree: t.sha, parents: [parent] });
    if (exists) await gh.api("PATCH", `${R}/git/refs/heads/${enc(branch)}`, { sha: c.sha, force: false });
    else await gh.api("POST", `${R}/git/refs`, { ref: `refs/heads/${branch}`, sha: c.sha });
    return out({ branch, sha: c.sha, url: c.html_url, created: !exists || undefined });
  }

  private async raw(a: Record<string, unknown>, setTarget: (t: string) => void, setRepo: (r: string) => void): Promise<string> {
    const method = String(a.method ?? "GET").toUpperCase();
    if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) throw new Error("Unsupported method");
    const route = String(a.path ?? "").trim();
    if (!route.startsWith("/") || route.startsWith("//") || /^\/+https?:/i.test(route)) throw new Error("path must be a GitHub API path such as /repos/owner/name");
    const m = route.match(/^\/repos\/([\w.-]+)\/([\w.-]+)(\/[^?]*)?/);
    const repo = m ? `${m[1]}/${m[2]}` : "";
    if (repo) setRepo(repo);
    setTarget(`${method} ${route.split("?")[0]}`);
    const policy = this.gh.policy(repo);
    const label = repo || "GitHub";
    const sub = m?.[3] ?? "";
    const body = (a.body && typeof a.body === "object" ? a.body : {}) as Record<string, unknown>;
    const merge = sub.match(/^\/pulls\/(\d+)\/merge$/);
    // GraphQL reads and writes alike: it counts as a write.
    if (method === "GET" && route !== "/graphql") demand(policy, label, "read");
    else if (merge) demand(policy, label, "merge", (await this.gh.api("GET", `/repos/${enc(repo)}/pulls/${merge[1]}`)).base?.ref);
    else if (sub === "/merges") demand(policy, label, "merge", typeof body.base === "string" ? body.base : undefined);
    else {
      const ref = sub.match(/^\/git\/refs\/heads\/(.+)$/)?.[1] ?? (sub === "/git/refs" && typeof body.ref === "string" ? body.ref : undefined) ?? (/^\/contents\//.test(sub) && typeof body.branch === "string" ? body.branch : undefined);
      demand(policy, label, "write", ref ? decodeURIComponent(ref) : undefined);
    }
    const r = await this.gh.api(method, route, a.body && typeof a.body === "object" ? a.body : undefined, { raw: true });
    return typeof r === "string" && r.length > 60_000 ? `${r.slice(0, 60_000)}\n[truncated]` : String(r ?? "");
  }
}

function gitEnv(cwd: string, args: string[], extra: Record<string, string>): Promise<string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string" && !k.startsWith("GIT_CONFIG_")) env[k] = v;
  Object.assign(env, extra);
  return new Promise((resolve, reject) =>
    execFile("git", args, { cwd, env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr).trim().split(/\r?\n/).slice(-6).join("\n") || err.message));
      else resolve(`${stdout}${stderr}`);
    }),
  );
}
