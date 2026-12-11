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
 * name. Nothing in the folder changes: no index, work tree or HEAD is touched.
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

/** Git arguments that sign pushes in with gh's account, as gh's own clone of the folder did. */
function ghAuth(env: Record<string, string>): string[] {
  const gh = resolveCommand("gh", env);
  return gh ? ["-c", "credential.helper=", "-c", `credential.helper=!"${gh.replace(/\\/g, "/")}" auth git-credential`] : [];
}

async function remoteOf(cwd: string, env: Record<string, string>): Promise<string> {
  const remotes = (await git(["remote"], { cwd, env })).split(/\r?\n/).filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) throw new Error("the folder has no git remote");
  return remote;
}

export interface PushedImages {
  /** The ref that holds them on the remote. */
  ref: string;
  /** Their file names in that ref's commit, in the order given. */
  files: string[];
  /** A name of its own for this set (the ref ends with it). */
  tag: string;
}

/** Push the images to the folder's git remote, where the cloud session can fetch them. */
export async function pushCloudImages(cwd: string, env: Record<string, string>, images: readonly ImageAttachment[]): Promise<PushedImages> {
  const remote = await remoteOf(cwd, env);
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
  await git([...ghAuth(env), "push", "--quiet", remote, `${commit}:${ref}`], { cwd, env, timeout: 120_000 });
  return { ref, files, tag };
}

/** Take pushed images off the remote again. */
export async function removeCloudImages(cwd: string, env: Record<string, string>, refs: readonly string[]): Promise<void> {
  if (!refs.length) return;
  const remote = await remoteOf(cwd, env);
  await git([...ghAuth(env), "push", "--quiet", remote, ...refs.map((r) => `:${r}`)], { cwd, env, timeout: 60_000 });
}

/** What the cloud agent reads with the message: where the images are and how to get them (one line). */
export function cloudImagesNote(p: PushedImages): string {
  const dir = `/tmp/somnio-${p.tag}`;
  const what = p.files.every((f) => /^image-\d+\./.test(f)) ? "Images" : "Files";
  return `<somnio-note>${what} attached to this message: ${p.files.join(", ")}. They are in this repository under the git ref ${p.ref}. Run \`mkdir -p ${dir} && git fetch origin ${p.ref} && git archive FETCH_HEAD | tar -x -C ${dir}\`, then open the files in ${dir} to look at them.</somnio-note>`;
}

/** The images as files in a private temporary folder, for a CLI that takes image files; remove() deletes them. */
export function imageFiles(images: readonly ImageAttachment[]): { files: string[]; remove(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-images-"));
  const files = imageFileNames(images).map((name) => path.join(dir, name));
  for (const [i, img] of images.entries()) fs.writeFileSync(files[i]!, attachmentBytes(img), { mode: 0o600 });
  return { files, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
