/**
 * Where rules guard a repository's branches (protected branches, or no merging), a workflow on any
 * other branch or tag could push to them with Actions' own token. So every ref Somnio lets a
 * session move there must keep the `.github/workflows` it had, or take the default branch's. The
 * commit it points at may come from anywhere GitHub shares objects with, forks included, so its
 * workflows are read from the commit itself, not from what a push carried.
 */

export interface TreeEntry {
  name: string;
  type: string;
  id: string;
}

/** Reads commits and trees: from a push's pack, from GitHub, or both. */
export interface ObjectSource {
  /** The root tree of a commit (tags peeled); undefined when not found. */
  commitTree(id: string): Promise<string | undefined>;
  tree(id: string): Promise<TreeEntry[] | undefined>;
}

/** The id of a commit's `.github/workflows` (or of `.github` when that isn't a folder); "" for none. */
export async function workflowsOf(src: ObjectSource, commit: string): Promise<string> {
  const root = await src.commitTree(commit);
  if (!root) throw new Error(`commit ${commit.slice(0, 12)} not found`);
  const top = await src.tree(root);
  if (!top) throw new Error(`tree ${root.slice(0, 12)} not found`);
  // GitHub Actions reads exactly .github/workflows.
  const dot = top.find((e) => e.name === ".github");
  if (!dot) return "";
  if (dot.type !== "tree") return `.github ${dot.id}`;
  const sub = await src.tree(dot.id);
  if (!sub) throw new Error(`tree ${dot.id.slice(0, 12)} not found`);
  return sub.find((e) => e.name === "workflows")?.id ?? "";
}

type Api = (method: string, route: string) => Promise<any>;

/** Objects through GitHub's git data API for one repository (its fork network included). */
export function githubObjects(api: Api, repoRoute: string): ObjectSource {
  const commitTree = async (id: string, depth = 0): Promise<string | undefined> => {
    if (!/^[0-9a-f]{40,64}$/.test(id) || depth > 4) return undefined;
    const c = await api("GET", `${repoRoute}/git/commits/${id}`).catch(() => undefined);
    if (c?.tree?.sha) return String(c.tree.sha);
    const t = await api("GET", `${repoRoute}/git/tags/${id}`).catch(() => undefined);
    return t?.object?.sha ? commitTree(String(t.object.sha), depth + 1) : undefined;
  };
  return {
    commitTree: (id) => commitTree(id),
    tree: async (id) => {
      if (!/^[0-9a-f]{40,64}$/.test(id)) return undefined;
      const t = await api("GET", `${repoRoute}/git/trees/${id}`).catch(() => undefined);
      return Array.isArray(t?.tree) ? t.tree.map((e: any) => ({ name: String(e.path), type: String(e.type), id: String(e.sha) })) : undefined;
    },
  };
}

/** The first source that has the object. */
export function eitherObjects(first: ObjectSource, then: ObjectSource): ObjectSource {
  return {
    commitTree: async (id) => (await first.commitTree(id)) ?? then.commitTree(id),
    tree: async (id) => (await first.tree(id)) ?? then.tree(id),
  };
}

/** The commit a branch points at on GitHub; undefined when there is no such branch. */
export async function branchHead(api: Api, repoRoute: string, branch: string): Promise<string | undefined> {
  const r = await api("GET", `${repoRoute}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`).catch((e: Error) => {
    if (/GitHub 404/.test(e.message)) return undefined;
    throw e;
  });
  return r?.object?.sha ? String(r.object.sha) : undefined;
}

/**
 * Throws unless `target`'s workflows are the same as `before`'s (the ref's commit until now,
 * if any), one of `also`'s (a merge base) or the default branch's. A commit Somnio can't read is
 * refused too.
 */
export async function demandSameWorkflows(api: Api, repo: string, ref: string, target: string, before: string | undefined, src?: ObjectSource, also: string[] = []): Promise<void> {
  const R = `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
  const remote = githubObjects(api, R);
  const objects = src ? eitherObjects(src, remote) : remote;
  let next: string;
  try {
    next = await workflowsOf(objects, target);
    for (const ok of [before, ...also]) if (ok && /^[0-9a-f]{40,64}$/.test(ok) && !/^0+$/.test(ok) && next === (await workflowsOf(remote, ok))) return;
    const defaultBranch = String((await api("GET", R)).default_branch ?? "");
    const head = defaultBranch ? await branchHead(api, R, defaultBranch) : undefined;
    if (next === (head ? await workflowsOf(remote, head) : "")) return;
  } catch (e) {
    throw new Error(`${repo} has protected branches in Somnio's GitHub rules, and Somnio could not read the workflows ${ref} would get (${e instanceof Error ? e.message : String(e)})`);
  }
  throw new Error(`${repo} has protected branches in Somnio's GitHub rules, so ${ref} may not get .github/workflows different from its own or the default branch's`);
}
