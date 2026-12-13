import type { CloudChanges, CloudFile, TranscriptItem } from "@somnio/protocol";

import type { RemoteChange } from "./cloud-setup.js";

/**
 * A cloud session's changes for the changes pane: its pushed branch (or pull request) read from
 * GitHub, the way a local session's folder is read with git; before anything is pushed, the files its
 * own edits name. Every vendor's cloud session goes the same way.
 */

/** How long a read of a branch is reused: the pane polls, GitHub's rate limit is per hour. */
export const CLOUD_CHANGES_TTL = 15_000;
/** Reads kept (one per repository and branch). */
const KEPT = 64;
/** The largest patch kept for one file (GitHub already leaves out very large ones). */
const PATCH_MAX = 256 * 1024;
/** Files listed at most (GitHub lists at most 3000). */
const FILES_MAX = 3000;

/** GitHub's file status as a porcelain letter. */
function letter(status: string | undefined): string {
  switch (status) {
    case "added":
      return "A";
    case "removed":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    default:
      return "M";
  }
}

/** A branch read from GitHub as the pane's files: committed changes, so the letter sits in the index column. */
export function remoteFiles(r: RemoteChange): CloudFile[] {
  const list = r.entries ?? r.files.map((path) => ({ path }));
  return list.slice(0, FILES_MAX).map((f) => {
    const e = f as { path: string; orig?: string; status?: string; add?: number; del?: number; patch?: string };
    const out: CloudFile = { path: e.path, index: letter(e.status), worktree: "." };
    if (e.orig && e.orig !== e.path) out.orig = e.orig;
    if (e.add !== undefined) out.add = e.add;
    if (e.del !== undefined) out.del = e.del;
    if (e.patch !== undefined) out.patch = e.patch.length > PATCH_MAX ? `${e.patch.slice(0, PATCH_MAX)}\n` : e.patch;
    return out;
  });
}

/** A path the cloud container names, relative to the repository when it lies inside its checkout. */
function relative(p: string, repoName: string | undefined): string {
  const s = p.replace(/\\/g, "/");
  if (repoName) {
    const at = s.lastIndexOf(`/${repoName}/`);
    if (at >= 0) return s.slice(at + repoName.length + 2);
  }
  return s.replace(/^\.\//, "");
}

/** The files a cloud session's edit tools name (newest last, each once), for when nothing is pushed yet. */
export function editedFiles(items: readonly TranscriptItem[], repo: string | undefined): CloudFile[] {
  const name = repo?.split("/")[1];
  const seen = new Map<string, CloudFile>();
  const add = (p: unknown) => {
    if (typeof p !== "string" || !p.trim() || seen.size >= FILES_MAX) return;
    const path = relative(p.trim(), name);
    seen.delete(path);
    seen.set(path, { path, index: "M", worktree: "." });
  };
  for (const it of items) {
    if (it.type !== "tool" || it.kind !== "edit" || it.status === "error" || it.parentToolId) continue;
    const before = seen.size;
    for (const d of it.diff ?? []) add(d.path);
    for (const l of it.locations ?? []) add(l);
    if (seen.size !== before) continue;
    const input = it.input as Record<string, unknown> | undefined;
    if (input && typeof input === "object") {
      add(input.file_path ?? input.path ?? input.notebook_path);
      if (Array.isArray(input.changes)) for (const c of input.changes) add((c as { path?: unknown })?.path);
    }
  }
  return [...seen.values()];
}

/** GitHub reads of cloud branches, shared and reused for a while; a failed read (nothing pushed yet) is reused as one too. */
export class CloudChangesCache {
  private memo = new Map<string, { at: number; read: Promise<RemoteChange | null> }>();

  constructor(private readonly ttl = CLOUD_CHANGES_TTL) {}

  get(repo: string, ref: { branch?: string; pr?: number }, read: () => Promise<RemoteChange>): Promise<RemoteChange | null> {
    const key = `${repo}\0${ref.branch ?? ""}\0${ref.pr ?? ""}`;
    const hit = this.memo.get(key);
    if (hit && Date.now() - hit.at < this.ttl) return hit.read;
    const p = read().catch(() => null);
    this.memo.delete(key);
    this.memo.set(key, { at: Date.now(), read: p });
    while (this.memo.size > KEPT) this.memo.delete(this.memo.keys().next().value!);
    return p;
  }
}

/** The pane's view of a cloud session's work. */
export function cloudChanges(cloud: { repo?: string; sourceRepo?: string; branch?: string; pr?: number }, remote: RemoteChange | null, items: readonly TranscriptItem[]): CloudChanges {
  const repo = cloud.repo ?? cloud.sourceRepo;
  // A branch with nothing on GitHub yet (or the default branch itself) says nothing of edits not pushed.
  const edited = !remote || !remote.files.length ? editedFiles(items, repo) : [];
  if (remote && !edited.length) return { from: "github", repo: remote.repo, branch: remote.branch, base: remote.base, head: remote.head, pr: remote.pr, files: remoteFiles(remote) };
  return { from: "events", repo, branch: cloud.branch, pr: cloud.pr, files: edited };
}
