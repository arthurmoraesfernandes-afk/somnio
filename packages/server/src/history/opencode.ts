import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { cleanTitle, listDir, parseJson, type HistoryEntry, type HistoryReader } from "./common.js";

/** OpenCode keeps every session in one SQLite database (opencode.db, or a per-channel opencode-*.db). */
type Db = { prepare(sql: string): { all(...args: unknown[]): any[]; get(...args: unknown[]): any }; close(): void };

/** Sessions listed per database, newest first: real stores hold thousands. */
const MAX_SESSIONS = 5000;
/** The most recently updated sessions get an exact transcript revision (counts + latest part change). */
const EXACT_REVS = 50;

const exists = (p: string) => fsp.stat(p).then(() => true, () => false);

/**
 * Opens the vendor's database read-only. While OpenCode runs, its WAL and shared-memory files exist
 * and the connection uses them. With OpenCode closed they are gone, and a plain read-only open would
 * create them: then the file is read as immutable instead. (OpenCode closing in the instant between
 * the check and the open can still leave empty sidecars behind; the database itself is never written.)
 */
async function withDb<T>(file: string, fn: (db: Db) => T): Promise<T> {
  // Loaded lazily: node:sqlite is only needed (and only present on newer runtimes) for this reader.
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
    // OpenCode started while the closed file was read: read again through its WAL.
    if (live || !(await exists(`${file}-wal`))) return result;
  }
  throw new Error("Database busy");
}

function columns(db: Db, table: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
}

const DEFAULT_TITLE = /^(New session|Child session) - \d{4}-\d\d-\d\dT/;

function modelName(raw: unknown): string | undefined {
  const m = typeof raw === "string" ? parseJson(raw) : raw;
  if (!m || typeof m !== "object") return typeof raw === "string" && raw ? raw : undefined;
  const id = (m as any).id ?? (m as any).modelID;
  const provider = (m as any).providerID;
  return id ? (provider ? `${provider}/${id}` : String(id)) : undefined;
}

function userText(db: Db, sessionId: string): string {
  // Through the (session_id, time_created, id) index: the first user messages only.
  const msgs = db.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id LIMIT 8").all(sessionId);
  for (const m of msgs) {
    if (parseJson(m.data)?.role !== "user") continue;
    for (const r of db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY id LIMIT 8").all(m.id)) {
      const d = parseJson(r.data);
      if (d?.type === "text" && d.text && !d.synthetic) return d.text;
    }
  }
  return "";
}

/** Titles already derived, per database and session (by its update time), so a rescan reuses them. */
const titles = new Map<string, Map<string, { updated: number; title: string }>>();

export const opencodeHistory: HistoryReader = {
  async files(root) {
    // OPENCODE_DB (or a history folder setting) can name the database file itself.
    if (await fsp.stat(root).then((st) => st.isFile(), () => false)) return [{ path: root }];
    return (await listDir(root)).filter((f) => f.isFile() && /^opencode.*\.db$/.test(f.name)).map((f) => ({ path: path.join(root, f.name) }));
  },

  async summarize() {
    return null;
  },

  async summarizeAll({ path: file }, agentId) {
    return withDb(file, (db) => {
      const have = columns(db, "session");
      if (!have.has("id") || !columns(db, "message").has("session_id") || !columns(db, "part").has("session_id")) return [];
      // Older and newer schemas differ in optional columns: select only what this one has.
      const col = (name: string) => (have.has(name) ? `s.${name}` : `NULL`) + ` AS ${name}`;
      const archived = have.has("time_archived") ? "s.time_archived IS NOT NULL" : "0";
      const select = `SELECT s.id AS id, ${["parent_id", "directory", "title", "version", "model", "time_created", "time_updated"].map(col).join(", ")}, ${archived} AS archived FROM session s`;
      // Archived sessions are filtered in SQL, so they never take a place in the bounded listing.
      const order = have.has("time_updated") ? "s.time_updated" : "s.rowid";
      const page = db.prepare(`${select} WHERE NOT (${archived}) ORDER BY ${order} DESC LIMIT ? OFFSET ?`);
      const byId = new Map<string, any>();
      // A child whose ancestor is archived goes with it; an ancestor past the limit is listed with its child.
      const parentOf = db.prepare(`${select} WHERE s.id = ?`);
      const extra: any[] = [];
      const hidden = (r: any, depth = 0): boolean => {
        if (r.archived) return true;
        if (!r.parent_id || depth > 16) return false;
        let parent = byId.get(String(r.parent_id));
        if (!parent) {
          parent = parentOf.get(r.parent_id);
          if (!parent) return false;
          byId.set(String(parent.id), parent);
          if (!parent.archived) extra.push(parent);
        }
        return hidden(parent, depth + 1);
      };
      // Pages until the listing is full, so hidden rows never take a visible session's place
      // (bounded: at most four listings' worth of rows are read).
      const visible: any[] = [];
      for (let offset = 0; visible.length < MAX_SESSIONS && offset < MAX_SESSIONS * 4; offset += MAX_SESSIONS) {
        const rows = page.all(MAX_SESSIONS, offset);
        for (const r of rows) byId.set(String(r.id), r);
        for (const r of rows) if (visible.length < MAX_SESSIONS && !hidden(r)) visible.push(r);
        if (rows.length < MAX_SESSIONS) break;
      }
      // An ancestor fetched by id may also appear in a page: list it once.
      const seen = new Set(visible.map((r) => String(r.id)));
      const listed = [...visible, ...extra.filter((p) => !seen.has(String(p.id)) && !hidden(p) && (seen.add(String(p.id)), true))];
      const exact = db.prepare(
        `SELECT (SELECT COUNT(*) FROM message WHERE session_id = ?1) AS messages, (SELECT MAX(time_updated) FROM message WHERE session_id = ?1) AS last_message,
           (SELECT COUNT(*) FROM part WHERE session_id = ?1) AS parts, (SELECT MAX(time_updated) FROM part WHERE session_id = ?1) AS last_part`
      );
      const known = titles.get(file) ?? new Map();
      const kept = new Map<string, { updated: number; title: string }>();
      const out: HistoryEntry[] = [];
      for (const [i, r] of listed.entries()) {
        const id = String(r.id);
        const updated = Number(r.time_updated) || 0;
        let title = r.title as string | null;
        if (!title || DEFAULT_TITLE.test(title)) {
          const prev = known.get(id);
          const derived: string = prev && prev.updated === updated ? prev.title : userText(db, id);
          kept.set(id, { updated, title: derived });
          title = derived;
        }
        // The most recently updated sessions (the only ones a CLI is likely still changing) get a
        // revision that sees any message or part change, deletions included. Older ones change
        // their session row when OpenCode touches them again (a resume, a revert).
        const x = i < EXACT_REVS ? exact.get(id) : null;
        const updatedAt = Math.max(updated, Number(x?.last_message) || 0, Number(x?.last_part) || 0);
        out.push({
          id: `h:${agentId}:${id}`,
          agentId,
          nativeId: id,
          title: cleanTitle(title ?? "") || "Untitled",
          cwd: r.directory ?? "",
          // OpenCode records no client: its sessions are made by the opencode program itself
          // (Somnio's own are matched to their records and not listed twice).
          origin: "cli",
          originDetail: r.version ? `opencode ${r.version}` : "opencode",
          kind: r.parent_id ? "subagent" : "top",
          parentId: r.parent_id ? `h:${agentId}:${r.parent_id}` : undefined,
          createdAt: Number(r.time_created) || updatedAt,
          updatedAt,
          model: modelName(r.model),
          path: file,
          // Per session, so a change elsewhere in the shared database leaves this transcript fresh.
          rev: x ? `${updatedAt}:${x.messages}:${x.parts}` : `${updated}`,
        });
      }
      titles.set(file, kept);
      return out;
    });
  },

  async load(entry) {
    return withDb(entry.path, (db) => {
      const messages = db.prepare("SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id").all(entry.nativeId);
      const parts = db.prepare("SELECT id, message_id, data, time_created FROM part WHERE session_id = ? ORDER BY time_created, id").all(entry.nativeId);
      return parseOpencode(messages, parts);
    });
  },
};

/** Map OpenCode messages and their parts (text, reasoning, tool, file, ...) to transcript items. */
export function parseOpencode(messages: { id: string; data: string; time_created?: number }[], parts: { id: string; message_id: string; data: string; time_created?: number }[]): TranscriptItem[] {
  const byMessage = new Map<string, any[]>();
  for (const p of parts) {
    const d = parseJson(p.data);
    if (!d) continue;
    d.__id = p.id;
    d.__at = Number(p.time_created) || undefined;
    const list = byMessage.get(p.message_id) ?? [];
    list.push(d);
    byMessage.set(p.message_id, list);
  }
  const items: TranscriptItem[] = [];
  for (const m of messages) {
    const data = parseJson(m.data) ?? {};
    const at = Number(data.time?.created ?? m.time_created) || undefined;
    const ps = byMessage.get(m.id) ?? [];
    if (data.role === "user") {
      const text = ps
        .filter((p) => p.type === "text" && !p.synthetic && p.text)
        .map((p) => p.text)
        .join("\n");
      if (text) items.push({ type: "user", id: m.id, text, at });
      continue;
    }
    for (const p of ps) {
      const id = `${m.id}:${p.__id}`;
      const pat = p.__at ?? at;
      if (p.type === "text" && p.text && !p.synthetic) items.push({ type: "assistant", id, text: p.text, at: pat });
      else if (p.type === "reasoning" && p.text) items.push({ type: "thinking", id, text: p.text, at: pat });
      else if (p.type === "tool") {
        const st = p.state ?? {};
        const name = String(p.tool ?? "tool");
        const input = st.input;
        const described = describeTool(name, input);
        const status = st.status === "error" ? "error" : st.status === "completed" ? "done" : st.status === "running" ? "running" : st.status === "pending" ? "pending" : "done";
        const output = st.status === "error" ? String(st.error ?? "") : typeof st.output === "string" ? st.output : toolOutputText(st.output);
        items.push({ type: "tool", id: p.callID ?? id, name, title: st.title || described.title, kind: described.kind, input, output: output || undefined, status, at: pat });
      }
    }
    if (data.error) {
      const e = data.error;
      const text = e.data?.message ?? e.message ?? e.name ?? "Error";
      if (e.name !== "MessageAbortedError") items.push({ type: "notice", id: `${m.id}:error`, level: "error", text: String(text), at });
      else items.push({ type: "notice", id: `${m.id}:error`, level: "warning", text: "Interrupted", at });
    }
  }
  return items;
}
