import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { mediaKind, type ImageAttachment } from "@somnio/protocol";

import { attachmentBytes, safeName } from "./media.js";

import { resolveCommand } from "./proc.js";

/**
 * Images for a cloud session whose CLI has no image input of its own (Claude Code's `--cloud`, a
 * cloud screen that is typed into). The one place such a session can already read is its repository,
 * so the images go there: a parentless commit that holds only them, pushed to a ref outside
 * refs/heads and refs/tags (no branch list or page shows it), which the cloud session fetches by
 * name. Nothing in the folder changes: no index, work tree or HEAD is touched. Only the remote of
 * the repository the session already works on is used, and only when that repository is private,
 * unless nothing else can carry the images and the person opted in (PUBLIC_IMAGES_OPT_IN).
 */

const REFS = "refs/somnio/attachments";

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "image/bmp": "bmp" };

/**
 * image-1.png, image-2.jpg, ... (the type decides the ending; a name never reaches a command line).
 * Other files keep a cleaned copy of their own name, numbered: 2-report.pdf.
 */
export function imageFileNames(images: readonly ImageAttachment[]): string[] {
  return images.map((img, i) =>
    mediaKind(img.mediaType) === "image"
      ? `image-${i + 1}.${EXT[img.mediaType.toLowerCase()] ?? (/^image\/([a-z0-9]{1,8})$/i.exec(img.mediaType)?.[1]?.toLowerCase() || "img")}`
      : `${i + 1}-${safeName(img.name ?? img.path, img, i)}`,
  );
}

function git(args: string[], opts: { cwd: string; env: Record<string, string>; input?: Buffer | string; timeout?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const file = resolveCommand("git", opts.env);
    if (!file) return reject(new Error("git is not installed"));
    const child = spawn(file, args, { cwd: opts.cwd, env: { ...opts.env, GIT_TERMINAL_PROMPT: "0" }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), opts.timeout ?? 20_000);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err = (err + d).slice(-4096)));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out.trim());
      reject(new Error(err.trim().split(/\r?\n/).pop() || `git ${args[0]} failed`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input ?? "");
  });
}

/**
 * Git arguments that add gh's account as one more way to sign a push in (as gh's own clone of the
 * folder did). The user's own credential helpers stay, and come first.
 */
function ghAuth(env: Record<string, string>): string[] {
  const gh = resolveCommand("gh", env);
  return gh ? ["-c", `credential.helper=!"${gh.replace(/\\/g, "/")}" auth git-credential`] : [];
}

/** A remote's address without any user or password in it, and GitHub's as github.com/<owner>/<repo>. */
export function remoteName(url: string): string {
  const slug = githubSlug(url);
  if (slug) return `github.com/${slug}`;
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1").replace(/\.git\/?$/, "");
}

/** owner/repo of a GitHub remote address, else undefined. */
export function githubSlug(url: string): string | undefined {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?|[^/@:]+@)?(?:www\.)?github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** Where the images may go: the folder's remote for the repository the session already works on. */
export interface ImagesRemote {
  /** The remote's name in the folder. */
  remote: string;
  /** The address the images are pushed to (and removed from), as git resolved it: checked, and no rewrite applies to it. */
  url: string;
  /** Its address, as the note names it (no credentials). */
  name: string;
  /** owner/repo, for a GitHub remote. */
  slug?: string;
}

/** A remote address's repository, to compare one with another: github.com/<owner>/<repo> (any case) or the address without credentials. */
function identity(url: string): string {
  const slug = cloudImagesRepo.slug(url);
  return slug ? `github.com/${slug.toLowerCase()}` : remoteName(url);
}

const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/**
 * The folder's remote the session already uses, checked: for a session on a repository (owner/repo)
 * the remote whose address is that repository; otherwise the remote the checked out branch tracks.
 * Every address git would fetch from or push to for it (all its urls and pushurls, after git's
 * url.*.insteadOf and pushInsteadOf rewrites) must be that same repository, and the images go to one
 * of them by address, not by the remote's name, so no other configured destination gets them. An
 * address that a rewrite would change again is refused: git would not push where it was checked.
 */
export async function verifiedRemote(cwd: string, env: Record<string, string>, repo: string | undefined): Promise<ImagesRemote> {
  const names = lines(await git(["remote"], { cwd, env }).catch(() => ""));
  const fetchUrls = async (r: string) => lines(await git(["remote", "get-url", "--all", r], { cwd, env }).catch(() => ""));
  let remote: string | undefined;
  let want: string;
  if (repo) {
    want = `github.com/${repo.toLowerCase()}`;
    const hits: string[] = [];
    for (const r of names) if ((await fetchUrls(r)).some((u) => identity(u) === want)) hits.push(r);
    remote = hits.length === 1 ? hits[0] : hits.includes("origin") ? "origin" : undefined;
    if (!remote) throw new Error(hits.length ? `more than one remote points to ${repo}` : `no remote of the folder points to ${repo}`);
  } else {
    const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, env }).catch(() => "");
    remote = branch ? await git(["config", "--get", `branch.${branch}.remote`], { cwd, env }).catch(() => "") : "";
    if (!remote || !names.includes(remote)) throw new Error("the folder's branch tracks no remote");
    const first = (await fetchUrls(remote))[0];
    if (!first) throw new Error(`the remote ${remote} has no address`);
    want = identity(first);
  }
  const fetch = await fetchUrls(remote);
  const push = lines(await git(["remote", "get-url", "--push", "--all", remote], { cwd, env }).catch(() => ""));
  if (!push.length || [...fetch, ...push].some((u) => identity(u) !== want)) throw new Error(`the remote ${remote} fetches from or pushes to somewhere else than ${repo ?? want}`);
  const url = push[0]!;
  if (url.startsWith("-")) throw new Error(`the remote ${remote} has an address git can't take`);
  // git rewrites an address given on the command line too: none of its rules may apply to this one.
  const rules = await git(["config", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"], { cwd, env }).catch(() => "");
  for (const l of lines(rules)) {
    const from = /\.(?:push)?insteadof\s(.*)$/i.exec(l)?.[1];
    if (from !== undefined && url.startsWith(from)) throw new Error(`a url rewrite in git's settings applies to ${remoteName(url)}`);
  }
  const slug = cloudImagesRepo.slug(url);
  return { remote, url, name: slug ? `github.com/${slug}` : remoteName(url), slug };
}

/**
 * Who can read a remote: "private" (GitHub's private or internal), "public", or undefined when it can't
 * be told (not GitHub, or gh can't say). Tests replace these.
 */
export const cloudImagesRepo = {
  /** owner/repo of a GitHub address (tests stand a folder in for one). */
  slug: (url: string): string | undefined => githubSlug(url),
  visibility: (target: ImagesRemote, env: Record<string, string>): Promise<"private" | "public" | undefined> => ghVisibility(target, env),
};

function ghVisibility(target: ImagesRemote, env: Record<string, string>): Promise<"private" | "public" | undefined> {
  const gh = target.slug ? resolveCommand("gh", env) : undefined;
  if (!gh) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const child = spawn(gh, ["api", `repos/${target.slug}`, "--jq", ".visibility"], { env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      clearTimeout(timer);
      const v = out.trim().toLowerCase();
      resolve(code !== 0 ? undefined : v === "public" ? "public" : v === "private" || v === "internal" ? "private" : undefined);
    });
  });
}

/** The agent setting by which the person lets images go to a repository anyone can read, when nothing else can carry them. */
export const PUBLIC_IMAGES_OPT_IN = "SOMNIO_CLOUD_IMAGES_PUBLIC";

export interface PushedImages {
  /** The ref that holds them on the remote. */
  ref: string;
  /** Their file names in that ref's commit, in the order given. */
  files: string[];
  /** A name of its own for this set (the ref ends with it). */
  tag: string;
  /** The remote they went to. */
  to: ImagesRemote;
}

/**
 * Push the images to the session's own repository, where the cloud session can fetch them. repo: the
 * repository the session works on (owner/repo), when it has one. A repository that isn't known to be
 * private is refused, unless publicOk (no other route, and the person opted in). onRef gets the ref
 * before the push starts: a push that fails or never answers may still have made it, and the caller
 * removes it then.
 */
export async function pushCloudImages(cwd: string, env: Record<string, string>, images: readonly ImageAttachment[], opts: { repo?: string; publicOk?: boolean; onRef?: (p: PushedImages) => void } = {}): Promise<PushedImages> {
  const to = await verifiedRemote(cwd, env, opts.repo);
  if (!opts.publicOk && (await cloudImagesRepo.visibility(to, env)) !== "private") throw new Error(`${to.name} isn't a private repository`);
  const files = imageFileNames(images);
  const lines: string[] = [];
  for (const [i, img] of images.entries()) {
    const blob = await git(["hash-object", "-w", "--stdin"], { cwd, env, input: attachmentBytes(img) });
    lines.push(`100644 blob ${blob}\t${files[i]}`);
  }
  const tree = await git(["mktree"], { cwd, env, input: lines.join("\n") + "\n" });
  // The folder may have no git identity set (a fresh clone on a new machine).
  const who = { GIT_AUTHOR_NAME: "Somnio", GIT_AUTHOR_EMAIL: "somnio@localhost", GIT_COMMITTER_NAME: "Somnio", GIT_COMMITTER_EMAIL: "somnio@localhost" };
  const commit = await git(["commit-tree", tree, "-m", "Files attached to a message"], { cwd, env: { ...env, ...who } });
  const tag = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const pushed: PushedImages = { ref: `${REFS}/${tag}`, files, tag, to };
  opts.onRef?.(pushed);
  // To the checked address itself, not the remote's name (which may have more push addresses).
  await git([...ghAuth(env), "push", "--quiet", to.url, `${commit}:${pushed.ref}`], { cwd, env, timeout: 120_000 });
  return pushed;
}

/** Take pushed images off the remote they went to again. Resolves once none of the refs is there (one that never got there counts). */
export async function removeCloudImages(cwd: string, env: Record<string, string>, pushed: readonly { ref: string; to: { url: string } }[], timeout = 60_000): Promise<void> {
  const by = new Map<string, string[]>();
  for (const p of pushed) by.set(p.to.url, [...(by.get(p.to.url) ?? []), p.ref]);
  for (const [url, refs] of by) {
    // Only the refs the remote has: deleting one it doesn't have fails the whole push.
    const there = new Set(lines(await git([...ghAuth(env), "ls-remote", url, ...refs], { cwd, env, timeout })).map((l) => l.split(/\s+/)[1]));
    const gone = refs.filter((r) => there.has(r));
    if (gone.length) await git([...ghAuth(env), "push", "--quiet", url, ...gone.map((r) => `:${r}`)], { cwd, env, timeout });
  }
}

/** A ref Somnio pushes a message's images to. */
export const IMAGES_REF = /^refs\/somnio\/attachments\/[A-Za-z0-9]+$/;

/** What the cloud agent reads with the message: which repository the images are in and how to get them (one line). */
export function cloudImagesNote(p: PushedImages): string {
  const dir = `/tmp/somnio-${p.tag}`;
  const what = p.files.every((f) => /^image-\d+\./.test(f)) ? "Images" : "Files";
  return `<somnio-note>${what} attached to this message: ${p.files.join(", ")}. They are in the repository ${p.to.name} under the git ref ${p.ref}. From your checkout's remote for that repository (usually origin), run \`mkdir -p ${dir} && git fetch origin ${p.ref} && git archive FETCH_HEAD | tar -x -C ${dir}\`, then open the files in ${dir} to look at them.</somnio-note>`;
}

/** Said with a first Claude message whose images can only follow it (the CLI creates a session from words). */
export const IMAGES_FOLLOW_NOTE = "<somnio-note>This message has images, which arrive as the next message. Wait for them before you start.</somnio-note>";

/** The images as files in a private temporary folder, for a CLI that takes image files; remove() deletes them. */
export function imageFiles(images: readonly ImageAttachment[]): { files: string[]; remove(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-images-"));
  const files = imageFileNames(images).map((name) => path.join(dir, name));
  for (const [i, img] of images.entries()) fs.writeFileSync(files[i]!, attachmentBytes(img), { mode: 0o600 });
  return { files, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
