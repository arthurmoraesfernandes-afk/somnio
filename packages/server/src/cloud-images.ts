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
  /** Its address, as the note names it (no credentials). */
  name: string;
  /** owner/repo, for a GitHub remote. */
  slug?: string;
}

/**
 * The folder's remote the session already uses, checked: for a session on a repository (owner/repo)
 * the one remote whose fetch and push addresses are that repository; otherwise the remote the checked
 * out branch tracks. Nothing is pushed anywhere else.
 */
export async function verifiedRemote(cwd: string, env: Record<string, string>, repo: string | undefined): Promise<ImagesRemote> {
  const urls = new Map<string, { url?: string; push?: string }>();
  const conf = await git(["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"], { cwd, env }).catch(() => "");
  for (const line of conf.split(/\r?\n/)) {
    const m = /^remote\.(.+)\.(url|pushurl) (.+)$/i.exec(line.trim());
    if (!m) continue;
    const e = urls.get(m[1]!) ?? {};
    if (m[2]!.toLowerCase() === "url") e.url ??= m[3]!;
    else e.push ??= m[3]!;
    urls.set(m[1]!, e);
  }
  // The push address must be the same repository as the fetch address.
  const same = (e: { url?: string; push?: string }) => !!e.url && (!e.push || remoteName(e.push) === remoteName(e.url));
  let remote: string | undefined;
  if (repo) {
    const want = repo.toLowerCase();
    const hits = [...urls].filter(([, e]) => same(e) && githubSlug(e.url!)?.toLowerCase() === want).map(([r]) => r);
    remote = hits.length === 1 ? hits[0] : hits.includes("origin") ? "origin" : undefined;
    if (!remote) throw new Error(hits.length ? `more than one remote points to ${repo}` : `no remote of the folder points to ${repo}`);
  } else {
    const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, env }).catch(() => "");
    remote = branch ? await git(["config", "--get", `branch.${branch}.remote`], { cwd, env }).catch(() => "") : "";
    if (!remote || !urls.has(remote)) throw new Error("the folder's branch tracks no remote");
    if (!same(urls.get(remote)!)) throw new Error(`the remote ${remote} pushes somewhere else than it fetches from`);
  }
  const url = urls.get(remote)!.url!;
  return { remote, name: remoteName(url), slug: githubSlug(url) };
}

/**
 * Who can read a remote: "private" (GitHub's private or internal), "public", or undefined when it can't
 * be told (not GitHub, or gh can't say). Tests replace it.
 */
export const cloudImagesRepo = {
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
 * private is refused, unless publicOk (no other route, and the person opted in).
 */
export async function pushCloudImages(cwd: string, env: Record<string, string>, images: readonly ImageAttachment[], opts: { repo?: string; publicOk?: boolean } = {}): Promise<PushedImages> {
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
  const ref = `${REFS}/${tag}`;
  await git([...ghAuth(env), "push", "--quiet", to.remote, `${commit}:${ref}`], { cwd, env, timeout: 120_000 });
  return { ref, files, tag, to };
}

/** Take pushed images off the remote they went to again. */
export async function removeCloudImages(cwd: string, env: Record<string, string>, pushed: readonly PushedImages[], timeout = 60_000): Promise<void> {
  const by = new Map<string, string[]>();
  for (const p of pushed) by.set(p.to.remote, [...(by.get(p.to.remote) ?? []), p.ref]);
  for (const [remote, refs] of by) await git([...ghAuth(env), "push", "--quiet", remote, ...refs.map((r) => `:${r}`)], { cwd, env, timeout });
}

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
