import fs from "node:fs";
import path from "node:path";

import { within } from "./disk.js";

/**
 * Helpers for sessions.migrate (SessionManager.migrate): carry a conversation's history and a Team's
 * memory to a new place. Both copy and never overwrite or delete, so the old place stays usable and
 * a migration can be run again.
 */

/** Claude Code keeps a folder's transcripts in <projects>/<the folder with every non-alphanumeric as "-">. */
export function claudeProjectName(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

/** The folder as given and with links resolved (macOS's /var is /private/var): the CLI may key either. */
function folderForms(cwd: string): string[] {
  const forms = [path.resolve(cwd)];
  try {
    forms.push(fs.realpathSync(cwd));
  } catch {
    /* gone */
  }
  return [...new Set(forms)];
}

/**
 * Copy a Claude conversation's transcript (<id>.jsonl) and the folder beside it (its subagents) from
 * the old folder's project in any of `roots` (or from `known`, the file a history scan found; the
 * newest of them wins) to the new folder's project in `destRoot`, where the CLI resumes it from.
 * Returns the transcript's new path, or undefined when no transcript was found. A different copy
 * already at the destination (left by an earlier move there) is set aside, never resumed or deleted.
 */
export function copyClaudeHistory(roots: string[], destRoot: string, nativeId: string, from: string, to: string, known?: string): string | undefined {
  if (!/^[\w-]{1,200}$/.test(nativeId)) return undefined;
  const name = `${nativeId}.jsonl`;
  const candidates = [...roots.flatMap((r) => folderForms(from).map((f) => path.join(r, claudeProjectName(f), name))), ...(known && path.basename(known) === name ? [known] : [])];
  let file: string | undefined;
  let newest = -1;
  for (const f of candidates) {
    const st = fs.statSync(f, { throwIfNoEntry: false });
    if (st?.isFile() && st.mtimeMs > newest) {
      file = f;
      newest = st.mtimeMs;
    }
  }
  if (!file) return undefined;
  const destDir = path.join(destRoot, claudeProjectName(to));
  const dest = path.join(destDir, name);
  if (path.resolve(file) === path.resolve(dest)) return dest;
  const side = file.slice(0, -".jsonl".length);
  const sideDest = path.join(destDir, nativeId);
  fs.mkdirSync(destDir, { recursive: true });
  if (fs.existsSync(dest) && !fs.readFileSync(dest).equals(fs.readFileSync(file))) {
    // An older copy from an earlier move to this folder: kept aside under a name the CLI doesn't read.
    const aside = `${dest}.before-migrate-${Date.now().toString(36)}`;
    fs.renameSync(dest, aside);
    if (fs.existsSync(sideDest)) fs.renameSync(sideDest, `${aside}.d`);
  }
  if (!fs.existsSync(dest)) fs.copyFileSync(file, dest);
  if (fs.statSync(side, { throwIfNoEntry: false })?.isDirectory()) fs.cpSync(side, sideDest, { recursive: true, force: false, errorOnExist: false });
  return dest;
}

/** Whether `file`'s folder, with links resolved, is inside `root` (resolved too): a linked folder can't lead a copy elsewhere. */
function staysInside(root: string, file: string): boolean {
  let dir = path.dirname(file);
  let real: string | undefined;
  for (let i = 0; i < 64 && !real; i++) {
    try {
      real = fs.realpathSync(dir);
    } catch {
      const up = path.dirname(dir);
      if (up === dir) return false;
      dir = up;
    }
  }
  let base: string;
  try {
    base = fs.realpathSync(root);
  } catch {
    base = path.resolve(root);
  }
  return !!real && within(base, real);
}

/** Files of a folder, relative and "/" separated, skipping dot entries (as Team memory lists them). */
function filesOf(root: string, max = 2000): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 6 || out.length >= max) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel, depth + 1);
      else if (e.isFile()) out.push(rel);
    }
  };
  walk(root, "", 0);
  return out.sort();
}

/**
 * What copying Team memory from one folder to another does: files the new folder lacks are copied
 * (copied); files it already has with other content are left alone (skipped); identical ones count
 * as copied. dryRun: only report.
 */
export function copyMemory(from: string, to: string, dryRun: boolean): { copied: string[]; skipped: string[] } {
  const copied: string[] = [];
  const skipped: string[] = [];
  if (path.resolve(from) === path.resolve(to)) return { copied, skipped };
  // A folder that isn't there yet holds no links: every file goes in.
  const fresh = !fs.existsSync(to);
  for (const rel of filesOf(from)) {
    const src = path.join(from, ...rel.split("/"));
    const dest = path.join(to, ...rel.split("/"));
    const st = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!fresh && (!staysInside(to, dest) || st?.isSymbolicLink())) {
      skipped.push(rel);
      continue;
    }
    if (st) {
      let same = false;
      try {
        same = st.isFile() && fs.readFileSync(src).equals(fs.readFileSync(dest));
      } catch {
        /* unreadable: left alone */
      }
      (same ? copied : skipped).push(rel);
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    }
    copied.push(rel);
  }
  return { copied, skipped };
}
