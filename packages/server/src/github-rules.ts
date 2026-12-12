import type { GithubAccess, GithubRepoRule } from "@somnio/protocol";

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
export function unrestricted(rules: GithubRepoRule[] | undefined): boolean {
  return (rules ?? []).every((r) => !r || ((r.access ?? "write") === "write" && r.merge !== false && !(r.protected ?? []).some((b) => b.trim())));
}

/** Some rule hides repositories (access "none"). */
export function hidesAny(rules: GithubRepoRule[] | undefined): boolean {
  return (rules ?? []).some((r) => r && r.access === "none");
}
