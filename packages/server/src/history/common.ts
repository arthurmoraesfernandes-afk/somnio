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
  /** History id of the session this one is nested under (Claude Desktop's start_session, for example). */
  nestedUnder?: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  /** The permission mode the conversation last ran with, as the agent's mode picker names it. */
  mode?: string;
  path: string;
  /** File revision (mtime:size) at scan time; changes whenever the scanner re-reads the file. */
  rev?: string;
}

export interface HistoryFile {
  path: string;
  /** Native id of the parent session, when the file layout says this is a subagent. */
  parentNative?: string;
  /** Small files beside it (metadata) whose changes also count toward its revision. */
  sidecars?: string[];
}

export interface HistoryReader {
  /** List candidate transcript files (cheap: directory reads only). */
  files(root: string): Promise<HistoryFile[]>;
  /** Read just enough of one file to describe it; `st` is the scan's own stat of it, when it has one. */
  summarize(file: HistoryFile, agentId: string, st?: fs.Stats): Promise<HistoryEntry | null>;
  /** For a file holding many sessions (a database): describe all of them. Takes precedence over summarize. */
  summarizeAll?(file: HistoryFile, agentId: string): Promise<HistoryEntry[]>;
  load(entry: HistoryEntry): Promise<TranscriptItem[]>;
}

export interface CachedSummary {
  mtimeMs: number;
  size: number;
  /** Sidecar revisions, when the reader names sidecars. */
  side?: string;
  entry: HistoryEntry | null;
  /** Every session of a multi-session file. */
  entries?: HistoryEntry[];
}

/**
 * Run `fn` over `items` with at most `limit` in flight (avoids EMFILE on huge histories). Every few
 * hundred items it lets the event loop turn, so a scan of tens of thousands of cached files never
 * holds it (the desktop app's window shares it).
 */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      if (i > 0 && i % 256 === 0) await new Promise<void>((r) => setImmediate(r));
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Scan a history root, re-reading only files whose size or mtime changed since the cached summary.
 * Files go newest first, and onFile hears each file's entries as they are ready, so a cold scan of
 * tens of thousands of files can show the recent ones long before it ends.
 */
export async function scanHistory(
  reader: HistoryReader,
  root: string,
  agentId: string,
  cache: Map<string, CachedSummary> = new Map(),
  limit = 48,
  seen?: Set<string>,
  onFile?: (entries: HistoryEntry[]) => void,
): Promise<HistoryEntry[]> {
  const listed = await reader.files(root);
  for (const f of listed) seen?.add(f.path);
  const stats = await pool(listed, limit, (f) => fsp.stat(f.path).catch(() => null));
  const order = listed.map((f, i) => ({ f, i, st: stats[i] })).filter((x): x is { f: HistoryFile; i: number; st: fs.Stats } => !!x.st);
  order.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  // Work goes newest first; the result keeps the reader's listing order.
  const results: HistoryEntry[][] = new Array(listed.length).fill([]);
  await pool(order, limit, async ({ f, i, st }) => {
    const out = await summarizeFile(f, st);
    if (out.length) onFile?.(out);
    results[i] = out;
  });
  return results.flat();

  async function summarizeFile(f: HistoryFile, st: fs.Stats): Promise<HistoryEntry[]> {
    let mtimeMs = st.mtimeMs;
    let size = st.size;
    if (reader.summarizeAll) {
      // A database in WAL mode changes its -wal file first; both count toward the revision.
      const wal = await fsp.stat(`${f.path}-wal`).catch(() => null);
      if (wal) {
        mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
        size += wal.size;
      }
    }
    // Each sidecar's own presence, mtime and size: a same-size metadata edit still invalidates.
    const sides = await Promise.all((f.sidecars ?? []).map(async (p) => {
      const s = await fsp.stat(p).catch(() => null);
      return s ? `${s.mtimeMs}:${s.size}` : "-";
    }));
    const side = sides.length ? sides.join(",") : undefined;
    const rev = side ? `${mtimeMs}:${size}|${side}` : `${mtimeMs}:${size}`;
    const withRev = (e: HistoryEntry): HistoryEntry => ({ ...e, rev: e.rev ?? rev });
    const hit = cache.get(f.path);
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.side === side) return hit.entries ? hit.entries.map(withRev) : hit.entry ? [withRev(hit.entry)] : [];
    let entry: HistoryEntry | null = null;
    let entries: HistoryEntry[] | undefined;
    try {
      if (reader.summarizeAll) entries = await reader.summarizeAll(f, agentId);
      else entry = await reader.summarize(f, agentId, st);
    } catch {
      entry = null;
      entries = undefined;
    }
    // A failed database read (a lock held by the CLI, say) keeps the last good listing, uncached so
    // the next scan tries again: sessions never vanish because one read lost a race.
    if (reader.summarizeAll && !entries) return hit?.entries ? hit.entries.map(withRev) : [];
    cache.set(f.path, { mtimeMs, size, side, entry, entries });
    return entries ? entries.map(withRev) : entry ? [withRev(entry)] : [];
  }
}

/**
 * Read the first `bytes` of a file as UTF-8 lines (drops a partial last line). With the file's size
 * known, a small file gets a buffer its own size: a scan reads thousands of them.
 */
export async function readHeadLines(file: string, bytes = 128 * 1024, size?: number): Promise<string[]> {
  const len = size !== undefined && size >= 0 ? Math.min(bytes, size + 1) : bytes;
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const lines = text.split(/\r?\n/);
    // A full buffer ends mid-line (or the file grew past the size it was given).
    if (bytesRead === len) lines.pop();
    return lines.filter(Boolean);
  } finally {
    await fh.close();
  }
}

/** Read the last `bytes` of a file as UTF-8 lines (drops a partial first line). */
/** The newest record timestamp among records (milliseconds). */
export function lastTimestamp(records: any[]): number | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const t = typeof records[i]?.timestamp === "string" ? Date.parse(records[i].timestamp) : NaN;
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/**
 * The last record time in a JSONL file, read from its end: 64 KB first, then 1 MB when the final
 * records are larger than that. Small files are read whole.
 */
export async function lastRecordTime(file: string, size: number): Promise<number | undefined> {
  for (const bytes of [64 * 1024, 1024 * 1024]) {
    const lines = size <= bytes ? await readHeadLines(file, size + 1) : await readTailLines(file, size, bytes);
    const t = lastTimestamp(lines.map(parseJson).filter(Boolean));
    if (t !== undefined || size <= bytes) return t;
  }
  return undefined;
}

export async function readTailLines(file: string, size: number, bytes = 32 * 1024): Promise<string[]> {
  if (size <= bytes) return [];
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(bytes);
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
