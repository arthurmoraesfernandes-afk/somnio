import fs from "node:fs";
import path from "node:path";

import { DISK_DEFAULTS, type DiskSettings } from "@somnio/protocol";

/**
 * Disk safety on the person's machine: how many local seats and worktrees run at once, and the
 * free-space floor under which Somnio makes no new local checkout.
 */

export interface DiskLimits {
  localSeats: boolean;
  maxLocalSeats: number;
  maxWorktrees: number;
  /** 0: no floor. */
  minFreeBytes: number;
}

const GB = 1024 ** 3;

function count(v: unknown, fallback: number, min: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.max(Math.floor(n), min) : fallback;
}

export function diskLimits(s: DiskSettings | undefined): DiskLimits {
  const gb = typeof s?.minFreeGb === "number" && Number.isFinite(s.minFreeGb) ? Math.max(s.minFreeGb, 0) : DISK_DEFAULTS.minFreeGb;
  return {
    localSeats: s?.localSeats === true,
    maxLocalSeats: count(s?.maxLocalSeats, DISK_DEFAULTS.maxLocalSeats, 1),
    maxWorktrees: count(s?.maxWorktrees, DISK_DEFAULTS.maxWorktrees, 1),
    minFreeBytes: gb * GB,
  };
}

/** Whether `child` is `dir` or inside it (case-insensitive on Windows and macOS). */
export function within(dir: string, child: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin" ? (p: string) => p.toLowerCase() : (p: string) => p;
  const rel = path.relative(fold(path.resolve(dir)), fold(path.resolve(child)));
  // "..cache" is a name inside; only ".." itself or "../…" climbs out.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Free bytes on the disk that holds `dir` (its nearest existing ancestor); undefined when unknown. */
export async function freeBytes(dir: string): Promise<number | undefined> {
  let at = path.resolve(dir);
  for (;;) {
    try {
      const st = await fs.promises.statfs(at);
      return Number(st.bavail) * Number(st.bsize);
    } catch (e) {
      const parent = path.dirname(at);
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || parent === at) return undefined;
      at = parent;
    }
  }
}

/** Tests replace it to fake a full disk. */
export const diskProbe = { free: freeBytes };

const gb = (n: number) => (n / GB >= 10 ? Math.round(n / GB) : Math.round((n / GB) * 10) / 10);

/**
 * Refuse a new local checkout when the disk under `dir` has less free space than the floor. The
 * error is the starter's to see (bare: no stack, no wrapping).
 */
export async function guardFreeSpace(dir: string, limits: DiskLimits, what: string): Promise<void> {
  if (!limits.minFreeBytes) return;
  const free = await diskProbe.free(dir);
  if (free === undefined || free >= limits.minFreeBytes) return;
  throw Object.assign(new Error(`Not enough disk space for ${what}: ${gb(free)} GB free, Somnio keeps at least ${gb(limits.minFreeBytes)} GB (Settings, Disk)`), { bare: true, disk: true });
}
