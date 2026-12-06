import fsp from "node:fs/promises";
import { pathToFileURL } from "node:url";

export type Db = { prepare(sql: string): { all(...args: unknown[]): any[]; get(...args: unknown[]): any }; close(): void };

const exists = (p: string) => fsp.stat(p).then(() => true, () => false);

/**
 * Opens the vendor's database read-only. While the CLI runs, its WAL and shared-memory files exist
 * and the connection uses them. With the CLI closed they are gone, and a plain read-only open would
 * create them: then the file is read as immutable instead. (The CLI closing in the instant between
 * the check and the open can still leave empty sidecars behind; the database itself is never written.)
 */
export async function withDb<T>(file: string, fn: (db: Db) => T): Promise<T> {
  // Loaded lazily: node:sqlite is only needed (and only present on newer runtimes) for these readers.
  const { DatabaseSync } = (await import("node:sqlite")) as any;
  for (let attempt = 0; attempt < 2; attempt++) {
    const live = (await exists(`${file}-wal`)) && (await exists(`${file}-shm`));
    const db: Db = live ? new DatabaseSync(file, { readOnly: true, timeout: 50 }) : new DatabaseSync(new URL(`${pathToFileURL(file).href}?immutable=1`), { readOnly: true });
    let result: T;
    try {
      result = fn(db);
    } finally {
      db.close();
    }
    // The CLI started while the closed file was read: read again through its WAL.
    if (live || !(await exists(`${file}-wal`))) return result;
  }
  throw new Error("Database busy");
}

/** Column names of a table (empty when it does not exist). */
export function columns(db: Db, table: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
}
