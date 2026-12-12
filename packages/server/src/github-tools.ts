import { execFile } from "node:child_process";
import os from "node:os";

import { git } from "./git.js";
import { GIT_PATH, RUN_HEADER } from "./github-git.js";
import { branchName, demand, guarded, isProtected, isWorkflowPath, repoOfRemote, validBranch, type RepoPolicy } from "./github-rules.js";
import type { GithubService } from "./github-service.js";
import { branchHead, demandSameWorkflows } from "./github-workflows.js";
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
      if (!/^[\w.-]+\/[\w.-]+$/.test(given) || given.split("/").some((x) => x === "." || x === "..")) throw new Error("repo must be owner/name");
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
        const base = branchName(str("base") ?? (await gh.api("GET", R)).default_branch, "base");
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
        if (typeof patch.base === "string") need("write", branchName(patch.base, "base"));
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
        await this.mergeWorkflows(repo!, String(p.base?.ref ?? ""), String(p.head?.sha ?? ""));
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

  /**
   * Pushes through Somnio's git gateway, like every other push: Somnio's token never enters the
   * git process, the gateway applies the rules to the ref updates it actually receives, and the
   * folder's hooks don't run. A push the folder's config sends elsewhere is reported as failed.
   */
  private async push(callerId: string, a: Record<string, unknown>, setTarget: (t: string) => void, setRepo: (r: string) => void): Promise<string> {
    const cwd = this.gh.sessionOf(callerId)?.cwd;
    if (!cwd) throw new Error("This session has no folder");
    const base = this.gh.base();
    if (!base) throw new Error("Somnio's git gateway is not running");
    const local = (await safeGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (!local || local === "HEAD") throw new Error("No current branch");
    const upstream = (await safeGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => "")).trim();
    const remote = upstream.includes("/") ? upstream.split("/")[0] : "origin";
    const remoteBranch = typeof a.branch === "string" && a.branch ? a.branch : upstream.includes("/") ? upstream.slice(remote.length + 1) : local;
    if (remoteBranch.startsWith("-") || !(await safeGit(cwd, ["check-ref-format", `refs/heads/${remoteBranch}`]).then(() => true, () => false))) throw new Error(`${remoteBranch} is not a valid branch name`);
    const url = (await safeGit(cwd, ["remote", "get-url", "--push", remote])).trim();
    const repo = repoOfRemote(url);
    if (!repo) throw new Error(`${remote} is not a GitHub remote`);
    setRepo(repo);
    setTarget(remoteBranch);
    demand(this.gh.policy(repo), repo, "write", remoteBranch);
    const gw = `${base}${GIT_PATH}/`;
    const { token, pushes } = this.gh.gateway.mint(callerId);
    let res: string;
    try {
      // The gateway token goes in a header git sends to the gateway's URL alone.
      res = await safeGit(cwd, ["push", "--no-verify", `${gw}${repo}.git`, `HEAD:refs/heads/${remoteBranch}`], { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${gw}.extraHeader`, GIT_CONFIG_VALUE_0: `${RUN_HEADER}: ${token}` });
    } finally {
      this.gh.gateway.revoke(token);
    }
    if (!pushes.some((p) => p.ok && p.repo.toLowerCase() === repo.toLowerCase())) throw new Error("The push did not reach Somnio's git gateway: the folder's git config sends it elsewhere");
    // Pushed by URL, so the remote's tracking ref and the branch's upstream are set here.
    await safeGit(cwd, ["update-ref", `refs/remotes/${remote}/${remoteBranch}`, "HEAD"]).catch(() => "");
    if (!upstream) {
      await safeGit(cwd, ["config", `branch.${local}.remote`, remote]).catch(() => "");
      await safeGit(cwd, ["config", `branch.${local}.merge`, `refs/heads/${remoteBranch}`]).catch(() => "");
    }
    return res.split(token).join("***").trim() || `Pushed ${local} to ${repo}:${remoteBranch}`;
  }

  private async commit(repo: string, a: Record<string, unknown>, need: (n: "read" | "write" | "merge", branch?: string) => void, setTarget: (t: string) => void): Promise<string> {
    const gh = this.gh;
    const R = `/repos/${enc(repo)}`;
    const branch = String(a.branch ?? "").trim();
    if (!branch) throw new Error("branch is required");
    setTarget(branch);
    // Checked like git's check-ref-format, so the URL names the branch the rules saw ("x/../main" can't).
    branchName(branch);
    need("write", branch);
    const base = typeof a.base === "string" && a.base ? branchName(a.base, "base") : undefined;
    const files = Array.isArray(a.files) ? (a.files as any[]) : [];
    if (!files.length) throw new Error("files is required");
    const policy = gh.policy(repo);
    for (const f of files) workflowGuard(policy, repo, String(f?.path ?? ""));
    let parent: string;
    let exists = true;
    try {
      parent = (await gh.api("GET", `${R}/git/ref/heads/${enc(branch)}`)).object.sha;
    } catch {
      exists = false;
      const from = base ?? branchName(String((await gh.api("GET", R)).default_branch ?? ""), "default branch");
      parent = (await gh.api("GET", `${R}/git/ref/heads/${enc(from)}`)).object.sha;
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
    // The branch must keep its workflows, or take the default branch's (a base can't bring others).
    if (guarded(policy)) await demandSameWorkflows((m, r) => gh.api(m, r), repo, branch, String(c.sha), exists ? parent : undefined);
    if (exists) await gh.api("PATCH", `${R}/git/refs/heads/${enc(branch)}`, { sha: c.sha, force: false });
    else await gh.api("POST", `${R}/git/refs`, { ref: `refs/heads/${branch}`, sha: c.sha });
    return out({ branch, sha: c.sha, url: c.html_url, created: !exists || undefined });
  }

  private async raw(a: Record<string, unknown>, setTarget: (t: string) => void, setRepo: (r: string) => void): Promise<string> {
    const gh = this.gh;
    const method = String(a.method ?? "GET").toUpperCase();
    if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) throw new Error("Unsupported method");
    const { path: route, segments, query } = apiPath(String(a.path ?? ""));
    setTarget(`${method} ${route}`);
    // A query string on a write could carry parameters the rules never saw.
    if (method !== "GET" && query) throw new Error("github_api writes take their parameters in body, not in a query string");
    const body = (a.body && typeof a.body === "object" && !Array.isArray(a.body) ? a.body : {}) as Record<string, unknown>;
    if (segments[0] !== "repos" || segments.length < 3) {
      // Calls Somnio can't tie to one repository: GraphQL and /repositories/{id} only with no
      // limiting rule; other reads (search, users, orgs) while no repository is hidden; other
      // writes with no limiting rule.
      const read = method === "GET" && segments[0] !== "graphql" && segments[0] !== "repositories";
      if (read ? gh.hidesAny() : !gh.unrestricted()) throw new Error(`Somnio's GitHub rules limit some repositories, so github_api ${read ? "reads" : "calls"} outside /repos/{owner}/{name} are not allowed`);
    } else {
      const [owner, name] = segments.slice(1, 3);
      if (![owner, name].every((x) => /^[\w.-]+$/.test(x))) throw new Error("path must name a repository as /repos/{owner}/{name}");
      const repo = `${owner}/${name}`;
      setRepo(repo);
      await this.check(repo, method, segments.slice(3), body);
    }
    const r = await gh.api(method, route + query, a.body && typeof a.body === "object" ? a.body : undefined, { raw: true, noRedirect: true });
    return typeof r === "string" && r.length > 60_000 ? `${r.slice(0, 60_000)}\n[truncated]` : String(r ?? "");
  }

  /**
   * Where rules guard the repository, a merge into `base` must not bring other workflows: the
   * head's must be the base's, the merge base's (so the base's stay) or the default branch's.
   */
  private async mergeWorkflows(repo: string, base: string, head: string): Promise<void> {
    if (!guarded(this.gh.policy(repo))) return;
    const gh = this.gh;
    const R = `/repos/${enc(repo)}`;
    const api = (m: string, r: string) => gh.api(m, r);
    const before = base ? await branchHead(api, R, base) : undefined;
    const mergeBase = before && head ? await gh.api("GET", `${R}/compare/${before}...${head}`).then((c) => c?.merge_base_commit?.sha as string | undefined, () => undefined) : undefined;
    await demandSameWorkflows(api, repo, base, head, before, undefined, mergeBase ? [mergeBase] : []);
  }

  /**
   * A commit Actions will run from (a release's target, a deployment's ref). A branch is fine:
   * every branch already keeps its workflows. Anything else (a commit id, which may come from a
   * fork) must have the default branch's workflows. No target means the default branch.
   */
  private async runTarget(repo: string, what: string, target: string | undefined): Promise<void> {
    if (!target) return;
    const gh = this.gh;
    const R = `/repos/${enc(repo)}`;
    const api = (m: string, r: string) => gh.api(m, r);
    if (validBranch(target.replace(/^refs\/heads\//, "")) && (await branchHead(api, R, target.replace(/^refs\/heads\//, "")))) return;
    const sha = String((await gh.api("GET", `${R}/commits/${enc(target)}`)).sha ?? "");
    await demandSameWorkflows(api, repo, what, sha, undefined);
  }

  /** The rules for a REST call on one repository; `sub` is the decoded path after /repos/{owner}/{name}. */
  private async check(repo: string, method: string, sub: string[], body: Record<string, unknown>): Promise<void> {
    const gh = this.gh;
    const R = `/repos/${enc(repo)}`;
    const policy = gh.policy(repo);
    if (method === "GET") return demand(policy, repo, "read");
    const defaultBranch = async (): Promise<string> => String((await gh.api("GET", R)).default_branch ?? "");
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    if (sub[0] === "pulls" && sub.length === 3 && sub[2] === "merge" && method === "PUT") {
      const p = await gh.api("GET", `${R}/pulls/${enc(sub[1])}`);
      demand(policy, repo, "merge", p.base?.ref);
      return this.mergeWorkflows(repo, String(p.base?.ref ?? ""), String(p.head?.sha ?? ""));
    }
    if (sub[0] === "merges" && sub.length === 1) {
      const into = str(body.base) ?? (await defaultBranch());
      demand(policy, repo, "merge", into);
      const head = str(body.head);
      if (!head) throw new Error("head is required");
      return this.mergeWorkflows(repo, into, String((await gh.api("GET", `${R}/commits/${enc(head)}`)).sha ?? ""));
    }
    demand(policy, repo, "write");
    if (guarded(policy)) {
      // Ways around protected branches: new credentials, webhooks, Actions settings, workflows.
      const sideways = ["keys", "collaborators", "invitations", "hooks", "merge-upstream"].includes(sub[0]) || (sub[0] === "actions" && sub[1] === "permissions");
      if (sideways) throw new Error(`${repo} has protected branches in Somnio's GitHub rules, so github_api may not change its ${sub[0] === "actions" ? "Actions permissions" : sub[0]}`);
      if (sub[0] === "contents") workflowGuard(policy, repo, sub.slice(1).join("/"));
      if (sub[0] === "git" && sub[1] === "trees" && Array.isArray(body.tree)) for (const e of body.tree as any[]) workflowGuard(policy, repo, String(e?.path ?? ""));
      // Commits Actions runs from: a release's new tag and a deployment's ref.
      if (sub[0] === "releases" && (sub.length === 1 || (sub.length === 2 && method === "PATCH"))) {
        const tag = str(body.tag_name) ?? (sub.length === 2 ? String((await gh.api("GET", `${R}/releases/${enc(sub[1])}`)).tag_name ?? "") : "");
        const exists = tag ? await gh.api("GET", `${R}/git/ref/tags/${enc(tag)}`).then(() => true, () => false) : false;
        if (!exists && (sub.length === 1 || str(body.target_commitish))) await this.runTarget(repo, `tags/${tag}`, str(body.target_commitish));
      }
      if (sub[0] === "deployments" && sub.length === 1) await this.runTarget(repo, "the deployment", str(body.ref) ?? "");
    }
    // The branches a write changes; each must not be protected.
    const branches: string[] = [];
    if (sub.length === 0 || (sub.length === 1 && sub[0] === "transfer")) {
      // Renaming, transferring or deleting the repository would leave its rules behind.
      const sheds = method === "DELETE" || sub[0] === "transfer" || (str(body.name) !== undefined && str(body.name)!.toLowerCase() !== repo.split("/")[1].toLowerCase());
      if (sheds && (policy.protected.length || !policy.merge)) throw new Error(`${repo} has rules in Somnio; renaming, transferring or deleting it would leave them`);
      if (str(body.default_branch)) branches.push(str(body.default_branch)!, await defaultBranch());
    } else if (sub[0] === "git" && sub[1] === "refs") {
      // GitHub takes the ref as heads/{b} or refs/heads/{b}.
      const ref = sub[2] === "refs" ? sub.slice(3) : sub.slice(2);
      if (ref[0] === "heads" && ref.length > 1) branches.push(ref.slice(1).join("/"));
      const named = str(body.ref);
      if (sub.length === 2 && named) {
        const m = named.match(/^(?:refs\/)?heads\/(.+)$/);
        if (m) branches.push(m[1]);
        else if (!named.startsWith("refs/")) throw new Error("ref must be a full ref name such as refs/heads/feat");
      }
      // A branch or tag moved to a commit (from a fork too) keeps its workflows or takes the default branch's.
      const sha = str(body.sha);
      if (guarded(policy) && method !== "DELETE" && sha) {
        const name = sub.length === 2 ? (named ?? "").replace(/^refs\//, "") : ref.join("/");
        const before = name ? await gh.api("GET", `${R}/git/ref/${enc(name)}`).then((r) => r?.object?.sha as string | undefined, () => undefined) : undefined;
        await demandSameWorkflows((m, r) => gh.api(m, r), repo, name || "the ref", sha, before);
      }
    } else if (sub[0] === "contents") {
      // Without a branch, GitHub writes to the default branch.
      branches.push(str(body.branch) ?? (await defaultBranch()));
    } else if (sub[0] === "branches" && sub.length >= 2) {
      // /branches/{branch}/... where the branch may hold slashes: every reading counts.
      for (let k = 2; k <= sub.length; k++) branches.push(sub.slice(1, k).join("/"));
      // A rename must not take a protected name either.
      if (sub.at(-1) === "rename" && str(body.new_name)) branches.push(str(body.new_name)!);
    } else if (sub[0] === "merge-upstream") {
      branches.push(str(body.branch) ?? (await defaultBranch()));
    } else if (sub[0] === "pulls" && sub.length === 2 && str(body.base)) {
      branches.push(str(body.base)!);
    } else if (sub[0] === "pulls" && sub.length === 3 && sub[2] === "update-branch") {
      const p = await gh.api("GET", `${R}/pulls/${enc(sub[1])}`);
      const head = String(p.head?.repo?.full_name ?? repo);
      if (head.toLowerCase() !== repo.toLowerCase()) return demand(gh.policy(head), head, "write", p.head?.ref);
      branches.push(String(p.head?.ref ?? ""));
    }
    for (const b of branches) if (b) demand(policy, repo, "write", b);
  }
}

/** Refuses a write to a workflow (.github/workflows) where the rules guard the repository's branches. */
function workflowGuard(policy: RepoPolicy, repo: string, file: string): void {
  if (guarded(policy) && isWorkflowPath(file)) throw new Error(`${repo} has protected branches in Somnio's GitHub rules, so sessions may not write its workflows (${file})`);
}

/**
 * A REST path for github_api, decoded and checked segment by segment: no ".", "..", empty,
 * double-encoded or backslash segments, so the path GitHub routes is the one the rules saw.
 */
export function apiPath(input: string): { path: string; segments: string[]; query: string } {
  const s = input.trim();
  const q = s.indexOf("?");
  const raw = q >= 0 ? s.slice(0, q) : s;
  const query = q >= 0 ? s.slice(q) : "";
  const fail = () => new Error("path must be a GitHub API path such as /repos/owner/name/labels");
  if (!raw.startsWith("/") || /[\\#\s]/.test(raw) || /[#\s\\]/.test(query)) throw fail();
  const segments = raw
    .slice(1)
    .split("/")
    .map((seg) => {
      let d: string;
      try {
        d = decodeURIComponent(seg);
      } catch {
        throw fail();
      }
      if (!d || d === "." || d === ".." || /[%/\\]/.test(d) || /[\u0000-\u001f\u007f]/.test(d)) throw fail();
      return d;
    });
  return { path: `/${segments.map(encodeURIComponent).join("/")}`, segments, query };
}

/**
 * git in an agent's folder from Somnio's own process: no hooks (core.hooksPath at the null
 * device), no fsmonitor, no credential helpers, askpass, ssh command, ext:: transport or push
 * signing from the folder's config, no prompts, no GIT_* variables of Somnio's, and the gateway never
 * through a proxy.
 */
const SAFE_CONFIG = [
  `core.hooksPath=${os.devNull}`,
  "core.fsmonitor=false",
  // Config entries that would run a program of the folder's choosing.
  "protocol.ext.allow=never",
  "credential.helper=",
  "core.askPass=",
  "core.sshCommand=",
  "push.gpgSign=false",
];

function safeGit(cwd: string, args: string[], extra: Record<string, string> = {}): Promise<string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string" && !k.startsWith("GIT_")) env[k] = v;
  const proxyKeys = Object.keys(env).filter((k) => k.toLowerCase() === "no_proxy");
  const noProxy = [...proxyKeys.map((k) => env[k]), "127.0.0.1", "localhost", "::1"].filter(Boolean).join(",");
  for (const k of proxyKeys) delete env[k];
  // Windows variables ignore case, so one name there.
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", NO_PROXY: noProxy }, process.platform === "win32" ? {} : { no_proxy: noProxy }, extra);
  return new Promise((resolve, reject) =>
    execFile("git", [...SAFE_CONFIG.flatMap((c) => ["-c", c]), ...args], { cwd, env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr).trim().split(/\r?\n/).slice(-6).join("\n") || err.message));
      else resolve(`${stdout}${stderr}`);
    }),
  );
}
