import { githubUnrestricted, type GithubAccess, type GithubRepoRule } from "@somnio/protocol";

/**
 * The person's GitHub rules for one repository. With no rule, a session may do anything the
 * signed-in account may do: Somnio adds no blockers of its own.
 */
export interface RepoPolicy {
  access: GithubAccess;
  merge: boolean;
  protected: string[];
}

const specificity = (pattern: string): number => (pattern === "*" ? 0 : pattern.endsWith("/*") ? 1 : 2);

function matches(pattern: string, repo: string): boolean {
  const p = pattern.trim().toLowerCase();
  const r = repo.toLowerCase();
  if (p === "*") return true;
  if (p.endsWith("/*")) return r.startsWith(p.slice(0, -1));
  return p === r;
}

export function policyFor(rules: GithubRepoRule[] | undefined, repo: string): RepoPolicy {
  const hit = (rules ?? [])
    .filter((r) => r && typeof r.repo === "string" && matches(r.repo, repo))
    .sort((a, b) => specificity(b.repo.trim()) - specificity(a.repo.trim()))[0];
  return { access: hit?.access ?? "write", merge: hit?.merge !== false, protected: (hit?.protected ?? []).map((b) => b.trim()).filter(Boolean) };
}

/** A branch pattern: exact, or with `*` matching anything but "/" and `**` matching anything. */
export function branchMatches(pattern: string, branch: string): boolean {
  const name = branch.replace(/^refs\/heads\//, "");
  const re = pattern
    .replace(/^refs\/heads\//, "")
    .split("**")
    .map((part) => part.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${re}$`).test(name);
}

export function isProtected(policy: RepoPolicy, branch: string): boolean {
  return policy.protected.some((p) => branchMatches(p, branch));
}

const ACCESS_RANK: Record<GithubAccess, number> = { none: 0, read: 1, write: 2 };

/** Throws when the policy doesn't allow the access; `what` names the action for the message. */
export function demand(policy: RepoPolicy, repo: string, need: "read" | "write" | "merge", branch?: string): void {
  if (ACCESS_RANK[policy.access] < ACCESS_RANK[need === "merge" ? "write" : need]) throw new Error(`Somnio's GitHub rules give ${repo} ${policy.access === "none" ? "no access" : "read-only access"}`);
  if (need === "merge" && !policy.merge) throw new Error(`Somnio's GitHub rules don't allow merging in ${repo}`);
  if (branch && need !== "read" && isProtected(policy, branch)) throw new Error(`${branch} is protected in Somnio's GitHub rules for ${repo}`);
}

/** owner/name from a GitHub remote URL (https, ssh or scp-like); undefined for other hosts. */
export function repoOfRemote(url: string): string | undefined {
  const m = url.trim().match(/^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** No rule limits anything: every rule (if any) gives write access, merging and no protected branches. */
export const unrestricted = githubUnrestricted;

/**
 * Rules guard this repository's branches (protected branches, or no merging). A session that may
 * write could then still reach those branches sideways: a deploy key or collaborator, a webhook,
 * Actions permissions, or a workflow that pushes with Actions' own token. Those are refused.
 */
export function guarded(policy: RepoPolicy): boolean {
  return policy.protected.length > 0 || !policy.merge;
}

/** A path of a repository's tree is one of its Actions workflows (or the folders that hold them). */
export function isWorkflowPath(p: string): boolean {
  const parts = p.split(/[\\/]+/).filter((x) => x && x !== ".");
  if (parts.includes("..")) return true;
  const lower = parts.map((x) => x.toLowerCase());
  return lower[0] === ".github" && (lower.length === 1 || lower[1] === "workflows");
}

/**
 * A branch name that git's check-ref-format accepts (as refs/heads/<name>), so it names the
 * same branch in every URL it goes into: no "..", empty or dot-led components, no control
 * characters or any of ~^:?*[\ and space, no "@{", no ".lock" component end, no leading "-".
 */
export function validBranch(name: string): boolean {
  if (!name || name === "@" || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{") || /[\u0000-\u0020\u007f~^:?*[\\]/.test(name)) return false;
  return name.split("/").every((c) => c && !c.startsWith(".") && !c.endsWith(".lock"));
}

/** Throws unless `name` is a valid branch name. */
export function branchName(name: string, what = "branch"): string {
  if (!validBranch(name)) throw new Error(`${what} ${JSON.stringify(name)} is not a valid branch name`);
  return name;
}

/** Some rule hides repositories (access "none"). */
export function hidesAny(rules: GithubRepoRule[] | undefined): boolean {
  return (rules ?? []).some((r) => r && r.access === "none");
}
