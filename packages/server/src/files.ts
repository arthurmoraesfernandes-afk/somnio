import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { FileContent } from "@somnio/protocol";

/** Folders that never hold files worth mentioning; walking them would dominate the bounded scan. */
const SKIP = new Set([".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__", ".next", ".nuxt", ".turbo", ".cache", "dist", "build", "out", "target", ".gradle", ".idea", "coverage"]);
const MAX_ENTRIES = 30000;
const MAX_DEPTH = 16;
const TTL = 15_000;

interface Listing {
  /** When the walk settled; a walk still running is shared, never restarted. */
  done?: number;
  paths: Promise<string[]>;
}

const cache = new Map<string, Listing>();

/** Relative paths under `root` (folders end with "/"), breadth-first and bounded. Cached briefly per folder. */
export function listFiles(root: string): Promise<string[]> {
  const key = path.resolve(root);
  const hit = cache.get(key);
  if (hit && (hit.done === undefined || Date.now() - hit.done < TTL)) return hit.paths;
  const entry: Listing = { paths: walk(key) };
  cache.set(key, entry);
  entry.paths.then(
    () => {
      entry.done = Date.now();
      trim();
    },
    () => cache.get(key) === entry && cache.delete(key)
  );
  trim();
  return entry.paths;
}

/** Keeps at most 32 listings; only settled ones are evicted, so an eviction never starts a duplicate walk. */
function trim() {
  for (const [k, v] of cache) {
    if (cache.size <= 32) break;
    if (v.done !== undefined) cache.delete(k);
  }
}

export async function walk(root: string, max = MAX_ENTRIES): Promise<string[]> {
  const out: string[] = [];
  const realRoot = await fsp.realpath(root);
  // Every entry read counts, skipped or not, so one huge folder cannot stall the walk.
  let budget = max;
  let level = [""];
  for (let depth = 0; depth < MAX_DEPTH && level.length && budget > 0; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      if (budget <= 0) break;
      const dir = path.join(realRoot, rel);
      // A folder swapped for a link (or junction) since it was listed is not followed out of the root.
      if (rel && (await fsp.realpath(dir).catch(() => null)) !== dir) continue;
      const handle = await fsp.opendir(dir).catch(() => null);
      if (!handle) continue;
      try {
        for await (const e of handle) {
          if (--budget < 0) break;
          const p = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (SKIP.has(e.name)) continue;
            out.push(`${p}/`);
            next.push(p);
          } else out.push(p);
        }
      } catch {
        // An unreadable folder contributes what was read before the error.
      }
    }
    level = next;
  }
  return out;
}

/** Score a path against a query (-Infinity: no match): subsequence match, favouring basename hits, contiguous runs and short paths. */
export function score(p: string, query: string): number {
  if (!query) return 1000 - p.length - (p.split("/").length - 1) * 20 - (/(^|\/)\./.test(p) ? 800 : 0);
  const lp = p.toLowerCase();
  const q = query.toLowerCase();
  const trimmed = lp.endsWith("/") ? lp.slice(0, -1) : lp;
  const base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  let s = 0;
  if (base === q) s += 3000;
  else if (base.startsWith(q)) s += 2000;
  else if (base.includes(q)) s += 1500;
  else if (lp.includes(q)) s += 1000;
  else {
    let i = 0;
    let run = 0;
    for (const ch of lp) {
      if (ch === q[i]) {
        i++;
        run++;
        s += run * 2;
        if (i === q.length) break;
      } else run = 0;
    }
    if (i < q.length) return -Infinity;
  }
  // Hidden folders (.cache, .local, ...) sink unless the query asks for a dot path.
  const hidden = !q.startsWith(".") ? (lp.match(/(^|\/)\.[^/]/g)?.length ?? 0) * 800 : 0;
  return s - p.length - hidden;
}

export async function searchFiles(root: string, query: string, limit = 12): Promise<string[]> {
  const q = query.replace(/\\/g, "/").replace(/^\.\//, "");
  const all = await listFiles(root);
  // A query with a folder part ("src/comp") looks inside that folder when it exists.
  const cut = q.lastIndexOf("/") + 1;
  const dir = q.slice(0, cut).toLowerCase();
  const scoped = cut > 0 && all.some((p) => p.toLowerCase() === dir);
  const ranked: [number, string][] = [];
  for (const p of all) {
    if (scoped && !(p.toLowerCase().startsWith(dir) && p.length > dir.length)) continue;
    const s = scoped ? score(p.slice(cut), q.slice(cut)) : score(p, q);
    if (s !== -Infinity) ranked.push([s, p]);
  }
  ranked.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
  return ranked.slice(0, Math.max(1, Math.min(limit, 50))).map(([, p]) => p);
}

/** Bytes the viewer reads at most. */
export const READ_LIMIT = 1024 * 1024;

/** A path from a transcript (maybe relative, maybe with a :line suffix) as an absolute path. */
export function resolveFile(p: string, cwd?: string): string {
  let file = p.trim();
  if (file.startsWith("~/") || file.startsWith("~\\")) file = path.join(os.homedir(), file.slice(2));
  return path.resolve(cwd || os.homedir(), file);
}

/** Reads a regular file for display: at most READ_LIMIT bytes, binary content left out. */
export async function readFile(p: string, cwd?: string): Promise<FileContent> {
  let abs = resolveFile(p, cwd);
  let st = await fsp.stat(abs).catch(() => null);
  // "src/a.ts:12" names a line; the file is the part before it.
  const line = /^(.*?)(:\d+){1,2}$/.exec(abs);
  if (!st && line) {
    abs = line[1]!;
    st = await fsp.stat(abs).catch(() => null);
  }
  if (!st) throw new Error(`No such file: ${abs}`);
  if (!st.isFile()) throw new Error(`Not a file: ${abs}`);
  const fh = await fsp.open(abs, "r");
  try {
    const len = Math.min(st.size, READ_LIMIT);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    const bytes = buf.subarray(0, bytesRead);
    const binary = bytes.subarray(0, 8000).includes(0);
    return { path: abs, size: st.size, content: binary ? "" : bytes.toString("utf8"), truncated: st.size > bytesRead, binary };
  } finally {
    await fh.close();
  }
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};
/** Bytes of one image shown in a transcript at most. */
export const IMAGE_LIMIT = 20 * 1024 * 1024;

/** A local image file (by extension) as base64, for a transcript that shows it by path. */
export async function readImage(p: string, cwd?: string): Promise<{ mimeType: string; data: string }> {
  let file = p.trim();
  if (/^file:\/\//i.test(file)) file = fileURLToPath(file);
  const abs = resolveFile(file, cwd);
  const mimeType = IMAGE_TYPES[path.extname(abs).toLowerCase()];
  if (!mimeType) throw new Error(`Not an image: ${abs}`);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st?.isFile()) throw new Error(`No such file: ${abs}`);
  if (st.size > IMAGE_LIMIT) throw new Error(`Image is over ${IMAGE_LIMIT / 1024 / 1024} MB: ${abs}`);
  return { mimeType, data: (await fsp.readFile(abs)).toString("base64") };
}

/** Opens a file with the system's default app, or shows it in the file manager. */
export async function openFile(p: string, cwd: string | undefined, reveal: boolean): Promise<{ path: string }> {
  let abs = resolveFile(p, cwd);
  if (!(await fsp.stat(abs).catch(() => null))) {
    const line = /^(.*?)(:\d+){1,2}$/.exec(abs);
    if (line && (await fsp.stat(line[1]!).catch(() => null))) abs = line[1]!;
    else throw new Error(`No such file: ${abs}`);
  }
  const [cmd, args] =
    process.platform === "win32"
      ? reveal
        ? // Explorer reads "/select," and the path as separate words; one quoted word opens Documents.
          ["explorer.exe", ["/select,", abs]]
        : ["explorer.exe", [abs]]
      : process.platform === "darwin"
        ? ["open", reveal ? ["-R", abs] : [abs]]
        : ["xdg-open", [reveal ? path.dirname(abs) : abs]];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
  return { path: abs };
}
