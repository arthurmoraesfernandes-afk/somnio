import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { SessionKind, SessionOrigin, TranscriptItem } from "@somnio/protocol";

/** A session discovered on disk, before it is mapped to a Somnio summary. */
export interface HistoryEntry {
  /** Somnio id, stable: h:<agentId>:<native path key>. */
  id: string;
  agentId: string;
  nativeId: string;
  title: string;
  cwd: string;
  origin: SessionOrigin;
  originDetail?: string;
  kind: SessionKind;
  parentId?: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  path: string;
  /** File revision (mtime:size) at scan time; changes whenever the scanner re-reads the file. */
  rev?: string;
}

export interface HistoryFile {
  path: string;
  /** Native id of the parent session, when the file layout says this is a subagent. */
  parentNative?: string;
}

export interface HistoryReader {
  /** List candidate transcript files (cheap: directory reads only). */
  files(root: string): Promise<HistoryFile[]>;
  /** Read just enough of one file to describe it. */
  summarize(file: HistoryFile, agentId: string): Promise<HistoryEntry | null>;
  load(entry: HistoryEntry): Promise<TranscriptItem[]>;
}

export interface CachedSummary {
  mtimeMs: number;
  size: number;
  entry: HistoryEntry | null;
}

/** Run `fn` over `items` with at most `limit` in flight (avoids EMFILE on huge histories). */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Scan a history root, re-reading only files whose size or mtime changed since the cached summary. */
export async function scanHistory(reader: HistoryReader, root: string, agentId: string, cache: Map<string, CachedSummary> = new Map(), limit = 48, seen?: Set<string>): Promise<HistoryEntry[]> {
  const files = await reader.files(root);
  for (const f of files) seen?.add(f.path);
  const results = await pool(files, limit, async (f): Promise<HistoryEntry | null> => {
    let st: fs.Stats;
    try {
      st = await fsp.stat(f.path);
    } catch {
      return null;
    }
    const hit = cache.get(f.path);
    const rev = `${st.mtimeMs}:${st.size}`;
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entry ? { ...hit.entry, rev } : null;
    let entry: HistoryEntry | null = null;
    try {
      entry = await reader.summarize(f, agentId);
    } catch {
      entry = null;
    }
    cache.set(f.path, { mtimeMs: st.mtimeMs, size: st.size, entry });
    return entry ? { ...entry, rev } : null;
  });
  return results.filter((e): e is HistoryEntry => !!e);
}

/** Read the first `bytes` of a file as UTF-8 lines (drops a partial last line). */
export async function readHeadLines(file: string, bytes = 128 * 1024): Promise<string[]> {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const lines = text.split(/\r?\n/);
    if (bytesRead === bytes) lines.pop();
    return lines.filter(Boolean);
  } finally {
    await fh.close();
  }
}

/** Read the last `bytes` of a file as UTF-8 lines (drops a partial first line). */
export async function readTailLines(file: string, size: number, bytes = 32 * 1024): Promise<string[]> {
  if (size <= bytes) return [];
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, size - bytes);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    lines.shift();
    return lines.filter(Boolean);
  } finally {
    await fh.close();
  }
}

export function parseJson(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export async function* readJsonl(file: string): AsyncGenerator<any> {
  const text = await fsp.readFile(file, "utf8");
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const v = parseJson(line);
    if (v) yield v;
  }
}

export async function listDir(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Recursively collect files matching `test`, at most `maxDepth` levels deep. */
export async function walkFiles(dir: string, test: (name: string) => boolean, maxDepth = 4): Promise<string[]> {
  const out: string[] = [];
  const visit = async (d: string, depth: number) => {
    for (const e of await listDir(d)) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < maxDepth) await visit(p, depth + 1);
      else if (e.isFile() && test(e.name)) out.push(p);
    }
  };
  await visit(dir, 0);
  return out;
}

export function cleanTitle(text: string, max = 90): string {
  const t = text
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
