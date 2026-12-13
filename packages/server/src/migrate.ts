import fs from "node:fs";
import path from "node:path";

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
 * the old folder's project in any of `roots` (or from `known`, the file a history scan found) to the
 * new folder's project in `destRoot`, where the CLI resumes it from. Returns the transcript's new
 * path, or undefined when no transcript was found. Files already at the destination are kept.
 */
export function copyClaudeHistory(roots: string[], destRoot: string, nativeId: string, from: string, to: string, known?: string): string | undefined {
  if (!/^[\w-]{1,200}$/.test(nativeId)) return undefined;
  const name = `${nativeId}.jsonl`;
  const candidates = [...(known && path.basename(known) === name ? [known] : []), ...roots.flatMap((r) => folderForms(from).map((f) => path.join(r, claudeProjectName(f), name)))];
  const file = candidates.find((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile());
  if (!file) return undefined;
  const destDir = path.join(destRoot, claudeProjectName(to));
  const dest = path.join(destDir, name);
  fs.mkdirSync(destDir, { recursive: true });
  if (!fs.existsSync(dest)) fs.copyFileSync(file, dest);
  const side = file.slice(0, -".jsonl".length);
  const sideDest = path.join(destDir, nativeId);
  if (fs.statSync(side, { throwIfNoEntry: false })?.isDirectory()) fs.cpSync(side, sideDest, { recursive: true, force: false, errorOnExist: false });
  return dest;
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
  for (const rel of filesOf(from)) {
    const src = path.join(from, ...rel.split("/"));
    const dest = path.join(to, ...rel.split("/"));
    const st = fs.lstatSync(dest, { throwIfNoEntry: false });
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
