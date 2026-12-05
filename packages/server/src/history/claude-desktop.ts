import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Claude Desktop keeps nested sessions (a session started from another one with its start_session
 * tool) in its own session index, not in the CLI transcripts: one JSON file per desktop session,
 * `claude-code-sessions/<account>/<org>/local_<uuid>.json`, whose `spawnedFrom.sessionId` names the
 * parent desktop session and whose `cliSessionId` names the CLI transcript. This reads that index
 * so desktop sessions nest in Somnio the way they do in Claude Desktop.
 */

export interface DesktopLink {
  /** CLI session id of the session it nests under. */
  parentCli: string;
}

export interface DesktopIndex {
  /** CLI session id -> its parent, for nested desktop sessions. */
  links: Map<string, DesktopLink>;
  /** CLI session id -> the title Claude Desktop shows. */
  titles: Map<string, string>;
}

/** Where Claude Desktop keeps its data folder on this platform. */
export function claudeDesktopDir(env: Record<string, string | undefined> = process.env): string {
  if (env.SOMNIO_CLAUDE_DESKTOP_DIR) return env.SOMNIO_CLAUDE_DESKTOP_DIR;
  const home = os.homedir();
  if (process.platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Claude");
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude");
}

interface Record_ {
  id: string;
  cli?: string;
  prior: string[];
  parent?: string;
  detached: boolean;
  title?: string;
}

/** Parsed index files by path, re-read only when their mtime or size changes. */
const cache = new Map<string, { mtimeMs: number; size: number; rec: Record_ | null }>();

function parse(text: string): Record_ | null {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j.sessionId !== "string") return null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return {
    id: j.sessionId,
    cli: str(j.cliSessionId) ?? str(j.lastAssistantCliSessionId),
    prior: Array.isArray(j.priorCliSessionIds) ? j.priorCliSessionIds.filter((x: unknown) => typeof x === "string") : [],
    parent: str(j.spawnedFrom?.sessionId),
    detached: !!j.lineageDetached,
    title: str(j.title),
  };
}

async function list(dir: string, depth: number, out: string[]): Promise<void> {
  if (depth > 3) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await list(p, depth + 1, out);
    else if (e.isFile() && /^local_.*\.json$/.test(e.name)) out.push(p);
  }
}

/** Read (incrementally) Claude Desktop's session index under `root` (claude-code-sessions). */
export async function readDesktopIndex(root: string): Promise<DesktopIndex> {
  const files: string[] = [];
  await list(root, 0, files);
  const seen = new Set(files);
  for (const k of [...cache.keys()]) if (k.startsWith(root) && !seen.has(k)) cache.delete(k);
  const recs: Record_[] = [];
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++]!;
      try {
        const st = await fsp.stat(f);
        const hit = cache.get(f);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
          if (hit.rec) recs.push(hit.rec);
          continue;
        }
        const rec = st.size > 4 * 1024 * 1024 ? null : parse(await fsp.readFile(f, "utf8"));
        cache.set(f, { mtimeMs: st.mtimeMs, size: st.size, rec });
        if (rec) recs.push(rec);
      } catch {
        /* gone meanwhile */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, files.length) }, worker));
  const byId = new Map(recs.map((r) => [r.id, r]));
  const links = new Map<string, DesktopLink>();
  const titles = new Map<string, string>();
  for (const r of recs) {
    const clis = [r.cli, ...r.prior].filter((x): x is string => !!x);
    if (r.title) for (const c of clis) titles.set(c, r.title);
    if (!r.parent || r.detached) continue;
    const parentCli = byId.get(r.parent)?.cli;
    if (!parentCli) continue;
    for (const c of clis) if (c !== parentCli) links.set(c, { parentCli });
  }
  return { links, titles };
}
