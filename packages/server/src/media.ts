import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { mediaKind, type Attachment, type MediaKind, type MediaSupport } from "@somnio/protocol";

import { resolveCommand } from "./proc.js";

/**
 * Attachments of every kind for every vendor. Each driver says what its CLI takes natively
 * (DriverSession.media); everything else goes through a fallback here, so nothing is dropped:
 *
 * - audio (a voice note): its speech as text, from Somnio's dictation engine (voice.ts);
 * - video: a few key frames as images (when the session takes images) and its speech as text;
 * - any other file, and a kind the session can't take: saved where the agent can open it (the
 *   session's folder, under .somnio/attachments, which git ignores), its path in the message.
 *
 * A driver that places files itself (a cloud driver pushes them to the repository) says `file`:
 * the raw files then go to it as attachments, after the text fallbacks ran. Each attachment comes
 * back marked with how it went (`via`), which the transcript shows.
 */

export const ATTACHMENTS_DIR = path.join(".somnio", "attachments");
/** The most frames taken from one video. */
const MAX_FRAMES = 6;
/** Seconds of video per frame, before MAX_FRAMES caps them. */
const FRAME_EVERY = 5;
/** The largest file sent as an embedded resource (inline data models take); a larger one is only saved. */
export const MAX_EMBED = 20 * 1024 * 1024;
/** The largest image, audio or PDF sent as the vendor's own block when the driver names no limit; a larger one is saved as a file. */
export const MAX_NATIVE = 20 * 1024 * 1024;
/** A transcript the message carries in full; a longer one is cut (the file is beside it). */
const MAX_TRANSCRIPT = 20_000;

export interface MediaDeps {
  /** The session's folder, where local fallbacks put files. */
  cwd: string;
  env: Record<string, string>;
  /** Speech to text (Somnio's dictation engine): base64 audio in, text out. */
  transcribe?(audioBase64: string, signal?: AbortSignal): Promise<string>;
  log?(message: string): void;
  /** Aborted when the message is cancelled (Stop): the steps under way end and nothing more starts. */
  signal?: AbortSignal;
}

export interface Delivered {
  /** Attachments for the driver: the kinds it takes natively, plus frames, plus raw files for a driver that places them. */
  native: Attachment[];
  /** Lines the message carries for the attachments that went another way (empty when none). */
  note: string;
  /** The attachments as the transcript keeps them: marked with how they went, large data dropped. */
  shown: Attachment[];
}

/** The bytes of an attachment: its data, else the local file it names. */
export function attachmentBytes(att: Attachment): Buffer {
  if (att.data) return Buffer.from(att.data, "base64");
  if (att.path) return fs.readFileSync(att.path);
  return Buffer.alloc(0);
}

/** Whether the session takes this attachment as it is. */
export function takesNatively(att: Attachment, support: MediaSupport): boolean {
  const kind = mediaKind(att.mediaType);
  const size = byteSize(att);
  // Above the vendor's limit the block would be refused (or the whole message): the file is saved instead.
  if (kind === "image" || kind === "audio") return !!support[kind] && size <= (support.limit?.[kind] ?? MAX_NATIVE);
  // `file` means the driver places files itself: that is a fallback, not the CLI taking them.
  if (kind === "file" && isPdf(att) && support.pdf) return size <= (support.limit?.pdf ?? MAX_NATIVE);
  return !!support.embedded && size <= MAX_EMBED;
}

/** The attachment's size in bytes: of its data, else of the local file it names (never the size the client said). */
export const byteSize = (att: Attachment) => (att.data ? Buffer.byteLength(att.data, "base64") : att.path ? safeStat(att.path) : (att.size ?? 0));

/** True when the attachment's bytes are still on disk only (a large local file sent by its path). */
const pathOnly = (att: Attachment) => !att.data && !!att.path;

/** The attachment with its bytes as data, read from the local file it names when it came by path. Throws when unreadable. */
export function loaded(att: Attachment): Attachment {
  if (!pathOnly(att)) return att;
  const data = attachmentBytes(att).toString("base64");
  if (!data) throw new Error("the file is empty");
  return { ...att, data };
}
const safeStat = (p: string) => {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
};

const isPdf = (att: Attachment) => att.mediaType.toLowerCase() === "application/pdf" || /\.pdf$/i.test(att.name ?? "");

/**
 * True when any attachment needs a step before the driver can take it: a fallback (transcription,
 * frames, a file write) or reading a file that came by its path.
 */
export function needsFallback(atts: readonly Attachment[] | undefined, support: MediaSupport): boolean {
  return !!atts?.some((a) => {
    const kind = mediaKind(a.mediaType);
    // A driver that places files itself reads them from their path (cloud-images.ts).
    if (support.file && (kind === "file" || kind === "image")) return false;
    return pathOnly(a) || !takesNatively(a, support) || embeds(a, support);
  });
}

/** Sent as an embedded resource: the file is also saved locally, as a model may not read every kind. */
const embeds = (att: Attachment, support: MediaSupport) => {
  const kind = mediaKind(att.mediaType);
  return kind !== "image" && kind !== "audio" && !(isPdf(att) && support.pdf) && !!support.embedded && !support.file;
};

/** A file name safe on every platform, keeping the original's ending. */
export function safeName(name: string | undefined, att: Attachment, i: number): string {
  const base = path.basename(String(name ?? "")).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(-80);
  if (base && /\.[A-Za-z0-9]{1,8}$/.test(base)) return base;
  return `${base || mediaKind(att.mediaType) + "-" + (i + 1)}.${extension(att.mediaType)}`;
}

function extension(mediaType: string): string {
  const t = mediaType.toLowerCase();
  const known: Record<string, string> = {
    "image/jpeg": "jpg", "image/svg+xml": "svg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/wave": "wav", "audio/x-wav": "wav",
    "video/quicktime": "mov", "video/x-matroska": "mkv", "application/pdf": "pdf", "text/plain": "txt", "text/markdown": "md", "application/json": "json",
  };
  return known[t] ?? (/^[a-z]+\/(?:x-)?([a-z0-9]{1,8})$/.exec(t)?.[1] || "bin");
}

/** Save an attachment in the session's folder (git ignores the folder); returns its path relative to cwd. */
export function placeLocally(cwd: string, att: Attachment, i: number): string {
  const dir = path.join(cwd, ATTACHMENTS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  // Already in the session's folder: point at it rather than copying.
  if (att.path) {
    const rel = path.relative(cwd, att.path);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  let file = path.join(dir, `${stamp}-${safeName(att.name ?? (att.path ? path.basename(att.path) : undefined), att, i)}`);
  for (let n = 2; fs.existsSync(file); n++) file = file.replace(/(\.[^.]*)?$/, (ext) => `-${n}${ext}`);
  if (att.path && !att.data) fs.copyFileSync(att.path, file);
  else fs.writeFileSync(file, attachmentBytes(att));
  return path.relative(cwd, file).split(path.sep).join("/");
}

function run(file: string, args: string[], env: Record<string, string>, signal?: AbortSignal, timeout = 120_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "buffer", signal }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr).trim().split(/\r?\n/).slice(-2).join(" ") || err.message));
      resolve(stdout);
    });
  });
}

/** A scratch copy of an attachment for ffmpeg; remove() deletes it. */
function scratch(att: Attachment, i: number): { file: string; dir: string; remove(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-media-"));
  const file = att.path && !att.data ? att.path : path.join(dir, safeName(att.name, att, i));
  if (file !== att.path) fs.writeFileSync(file, attachmentBytes(att), { mode: 0o600 });
  return { file, dir, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** The audio as 16 kHz mono WAV (what every dictation engine takes), or as it is when ffmpeg is missing. */
async function speechWav(file: string, env: Record<string, string>, fallback: () => Buffer, signal?: AbortSignal): Promise<Buffer | null> {
  const ffmpeg = resolveCommand("ffmpeg", env);
  if (!ffmpeg) return fallback();
  const out = await run(ffmpeg, ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", "-"], env, signal).catch((e: Error) => {
    // A video without sound has no audio stream to take.
    if (/does not contain any stream|matches no streams|Output file.*does not contain/i.test(e.message)) return null;
    throw e;
  });
  return out && out.length > 44 ? out : null;
}

/** Evenly spaced frames of a video as JPEG images (needs ffmpeg). */
async function videoFrames(file: string, dir: string, env: Record<string, string>, signal?: AbortSignal): Promise<Attachment[]> {
  const ffmpeg = resolveCommand("ffmpeg", env);
  const ffprobe = resolveCommand("ffprobe", env);
  if (!ffmpeg) throw new Error("ffmpeg is not installed");
  let duration = 0;
  if (ffprobe) duration = Number(String(await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], env, signal).catch(() => "")).trim()) || 0;
  const n = duration > 0 ? Math.min(MAX_FRAMES, Math.max(1, Math.ceil(duration / FRAME_EVERY))) : 1;
  const frames: Attachment[] = [];
  for (let k = 0; k < n; k++) {
    const at = duration > 0 ? (duration * (k + 0.5)) / n : 0;
    const out = path.join(dir, `frame-${k + 1}.jpg`);
    await run(ffmpeg, ["-v", "error", "-y", "-ss", at.toFixed(2), "-i", file, "-frames:v", "1", "-vf", "scale='min(1024,iw)':-2", "-q:v", "4", out], env, signal);
    if (fs.existsSync(out)) frames.push({ mediaType: "image/jpeg", data: fs.readFileSync(out).toString("base64"), name: `frame-${k + 1}.jpg` });
  }
  if (!frames.length) throw new Error("no frames");
  return frames;
}

const label = (att: Attachment, i: number) => att.name || (att.path ? path.basename(att.path) : `${mediaKind(att.mediaType)} ${i + 1}`);
const clip = (t: string) => (t.length > MAX_TRANSCRIPT ? `${t.slice(0, MAX_TRANSCRIPT)}…` : t);

/** The largest image the transcript keeps as data (it shows it); a larger one keeps its path only. */
const MAX_SHOWN = 8 * 1024 * 1024;

/** What the transcript keeps of a delivered attachment: images keep their data, other kinds their path and transcript only. */
export function forTranscript(att: Attachment): Attachment {
  if (mediaKind(att.mediaType) === "image" && att.data.length <= (MAX_SHOWN * 4) / 3 + 4) return att;
  const size = att.data ? Buffer.byteLength(att.data, "base64") : att.size;
  return { ...att, data: "", ...(size !== undefined ? { size } : {}) };
}

/** Thrown out of deliverMedia when its signal aborts. */
const cancelled = () => Object.assign(new Error("Cancelled"), { name: "AbortError" });

/**
 * Split a message's attachments into what the session takes natively and the fallbacks for the rest.
 * Never throws for one attachment: a failed step is noted on it and in the message, and the file
 * still goes where the agent can open it.
 */
export async function deliverMedia(atts: readonly Attachment[], support: MediaSupport, deps: MediaDeps): Promise<Delivered> {
  const native: Attachment[] = [];
  const lines: string[] = [];
  const shown: Attachment[] = [];
  for (const [i, att] of atts.entries()) {
    if (deps.signal?.aborted) throw cancelled();
    const kind: MediaKind = mediaKind(att.mediaType);
    const name = label(att, i);
    const errors: string[] = [];
    // The session takes it as it is. A file that came by its path is read now (Codex opens images
    // itself); one that can't be read goes on as a saved file, with the reason on it.
    let full: Attachment | undefined;
    if (takesNatively(att, support)) {
      try {
        full = kind === "image" && support.imagePath && pathOnly(att) ? att : loaded(att);
      } catch (e) {
        errors.push(`not attached: ${(e as Error).message}`);
      }
    }
    if (full) {
      let placed: string | undefined;
      if (embeds(att, support)) {
        try {
          placed = placeLocally(deps.cwd, att, i);
          lines.push(`- ${isPdf(att) ? "PDF" : kind === "video" ? "Video" : "File"} "${name}": attached; also saved at ${placed}.`);
        } catch (e) {
          deps.log?.(`attachment ${name}: not saved: ${(e as Error).message}`);
        }
      }
      native.push(placed ? { ...full, placed } : full);
      shown.push(forTranscript({ ...att, via: "native", ...(placed ? { placed } : {}) }));
      continue;
    }
    const out: Attachment = { ...att };
    // Where the raw file goes: to the driver (it places files itself, reading one that came by its
    // path from there) or into the session's folder.
    const place = (): string | undefined => {
      if (support.file) {
        native.push(att);
        return undefined;
      }
      try {
        return (out.placed = placeLocally(deps.cwd, att, i));
      } catch (e) {
        errors.push(`not saved: ${(e as Error).message}`);
        return undefined;
      }
    };
    const transcribe = async (file: string): Promise<string | undefined> => {
      if (!deps.transcribe) {
        errors.push("no speech-to-text engine");
        return undefined;
      }
      try {
        const wav = await speechWav(file, deps.env, () => attachmentBytes(att), deps.signal);
        if (!wav) return "";
        // Stop ends the wait at once, whether or not the engine itself can be cut off.
        return (await untilAborted(deps.transcribe(wav.toString("base64"), deps.signal), deps.signal)).trim();
      } catch (e) {
        if (deps.signal?.aborted) throw cancelled();
        errors.push(`not transcribed: ${(e as Error).message}`);
        return undefined;
      }
    };
    if (kind === "audio" || kind === "video") {
      let tmp: ReturnType<typeof scratch> | undefined;
      try {
        tmp = scratch(att, i);
      } catch (e) {
        errors.push(`not read: ${(e as Error).message}`);
      }
      if (!tmp) {
        out.via = "file";
        const where = place();
        if (where) lines.push(`- ${kind === "audio" ? "Voice note" : "Video"} "${name}": saved at ${where}; open it with your tools.`);
        else if (!support.file) lines.push(`- ${kind === "audio" ? "Voice note" : "Video"} "${name}": could not be delivered (${errors.join("; ")}).`);
      } else try {
        let frames: Attachment[] = [];
        if (kind === "video") {
          if (support.image) {
            try {
              frames = await videoFrames(tmp.file, tmp.dir, deps.env, deps.signal);
            } catch (e) {
              if (deps.signal?.aborted) throw cancelled();
              errors.push(`no frames: ${(e as Error).message}`);
            }
          }
          native.push(...frames);
        }
        const text = await transcribe(tmp.file);
        if (text !== undefined) out.transcript = text;
        out.via = frames.length ? "frames" : text !== undefined ? "transcript" : "file";
        const where = place();
        const parts = [`${kind === "audio" ? "Voice note" : "Video"} "${name}"`];
        if (frames.length) parts.push(`${frames.length} frame${frames.length > 1 ? "s" : ""} from it attached as images`);
        if (text) parts.push(`its speech: "${clip(text)}"`);
        else if (text === "") parts.push("no speech in it");
        if (where) parts.push(`file: ${where}`);
        else if (support.file) parts.push("file attached");
        lines.push(`- ${parts.join("; ")}`);
      } finally {
        tmp.remove();
      }
    } else {
      out.via = "file";
      const where = place();
      const what = isPdf(att) ? "PDF" : kind === "image" ? "Image" : "File";
      // A driver that places files itself writes its own note on where they are.
      if (where) lines.push(`- ${what} "${name}": saved at ${where}; open it with your tools.`);
      else if (!support.file) lines.push(`- ${what} "${name}": could not be delivered (${errors.join("; ")}).`);
    }
    if (errors.length) {
      out.error = errors.join("; ");
      deps.log?.(`attachment ${name}: ${out.error}`);
    }
    shown.push(forTranscript(out));
  }
  const note = lines.length ? `<attachments>\n${lines.join("\n")}\n</attachments>` : "";
  return { native, note, shown };
}

/** The message text with the fallbacks' note after it. */
export function withNote(text: string, note: string): string {
  if (!note) return text;
  return text.trim() ? `${text}\n\n${note}` : note;
}

/** p, or a rejection as soon as signal aborts. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error("cancelled"));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", stop, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
