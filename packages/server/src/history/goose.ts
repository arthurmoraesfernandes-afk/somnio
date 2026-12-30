import fsp from "node:fs/promises";
import path from "node:path";

import type { SessionOrigin, TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { addCompaction, CODEX_COMPACTED } from "../compaction.js";
import { cleanTitle, parseJson, type HistoryEntry, type HistoryReader } from "./common.js";
import { columns, withDb, type Db } from "./sqlite.js";

/**
 * goose keeps every session in one SQLite database, <data dir>/sessions/sessions.db: a sessions table
 * (name, working_dir, session_type, parent_session_id for subagents) and a messages table whose rows
 * hold each message's content blocks as JSON. Older JSONL sessions are imported into it by goose.
 */

/** Sessions listed per database, newest first. */
const MAX_SESSIONS = 5000;
/** The most recently updated sessions get an exact transcript revision (count + latest message). */
const EXACT_REVS = 50;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** goose writes TIMESTAMP columns as SQLite's "YYYY-MM-DD HH:MM:SS" (UTC) or as RFC 3339. */
function sqlTime(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e11 ? v : v * 1000;
  if (typeof v !== "string" || !v) return undefined;
  const iso = /^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d(\.\d+)?)?$/.test(v) ? `${v.replace(" ", "T")}Z` : v;
  return Date.parse(iso) || undefined;
}
/** Message times are Unix seconds (milliseconds in some rows). */
const msgTime = (v: unknown): number | undefined => (typeof v === "number" && v > 0 ? (v > 1e10 ? v : v * 1000) : typeof v === "bigint" ? msgTime(Number(v)) : undefined);

/** goose's session types: user (desktop app and CLI share one list), acp (other ACP clients), and automated kinds. */
function gooseOrigin(type: string | undefined): SessionOrigin {
  switch (type) {
    case undefined:
    case "user":
      return "desktop";
    case "terminal":
      return "cli";
    case "acp":
      return "ide";
    case "scheduled":
    case "hidden":
    case "gateway":
      return "sdk";
    default:
      return "unknown";
  }
}

function modelName(raw: unknown, provider: unknown): string | undefined {
  const m = typeof raw === "string" ? parseJson(raw) : raw;
  const name = isObj(m) ? str(m.model_name) ?? str(m.modelName) ?? str(m.model) : undefined;
  if (!name) return undefined;
  return str(provider) && !name.includes("/") ? `${provider}/${name}` : name;
}

function firstUserText(db: Db, sessionId: string): string {
  const rows = db.prepare("SELECT content_json FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_timestamp, id LIMIT 8").all(sessionId);
  for (const r of rows) {
    const blocks = parseJson(r.content_json);
    for (const b of Array.isArray(blocks) ? blocks : []) if (b?.type === "text" && str(b.text)) return b.text;
  }
  return "";
}

/** Titles already derived, per database and session (by its update time), so a rescan reuses them. */
const titles = new Map<string, Map<string, { updated: number; title: string }>>();

export const gooseHistory: HistoryReader = {
  async files(root) {
    // GOOSE_PATH_ROOT or a history folder setting may name the database itself.
    if (await fsp.stat(root).then((st) => st.isFile(), () => false)) return [{ path: root }];
    const db = path.join(root, "sessions.db");
    return (await fsp.stat(db).then(() => true, () => false)) ? [{ path: db }] : [];
  },

  async summarize(file, agentId) {
    return (await this.summarizeAll!(file, agentId))[0] ?? null;
  },

  async summarizeAll({ path: file }, agentId): Promise<HistoryEntry[]> {
    return withDb(file, (db) => {
      const cols = columns(db, "sessions");
      if (!cols.has("id")) return [];
      const pick = (c: string) => (cols.has(c) ? c : `NULL AS ${c}`);
      const archived = cols.has("archived_at") ? "WHERE archived_at IS NULL" : "";
      const rows = db
        .prepare(
          `SELECT id, ${pick("name")}, ${pick("description")}, ${pick("user_set_name")}, ${pick("session_type")}, ${pick("working_dir")}, ${pick("created_at")}, ${pick("updated_at")},
             ${pick("model_config_json")}, ${pick("provider_name")}, ${pick("parent_session_id")} FROM sessions ${archived} ORDER BY updated_at DESC LIMIT ${MAX_SESSIONS}`
        )
        .all();
      const exact = db.prepare("SELECT COUNT(*) AS n, MAX(id) AS last, MAX(created_timestamp) AS at FROM messages WHERE session_id = ?");
      const known = titles.get(file) ?? new Map();
      const kept = new Map<string, { updated: number; title: string }>();
      const out: HistoryEntry[] = [];
      for (const [i, r] of rows.entries()) {
        const id = String(r.id);
        const type = str(r.session_type);
        const updated = sqlTime(r.updated_at) ?? 0;
        let title = str(r.name) ?? str(r.description);
        if (!title) {
          const prev = known.get(id);
          const derived = prev && prev.updated === updated ? prev.title : firstUserText(db, id);
          kept.set(id, { updated, title: derived });
          title = derived;
        }
        const x = i < EXACT_REVS ? exact.get(id) : null;
        const updatedAt = Math.max(updated, msgTime(x?.at) ?? 0);
        const sub = type === "sub_agent" || !!str(r.parent_session_id);
        out.push({
          id: `h:${agentId}:${id}`,
          agentId,
          nativeId: id,
          title: cleanTitle(title ?? "") || "Untitled",
          cwd: str(r.working_dir) ?? "",
          origin: gooseOrigin(sub ? undefined : type),
          originDetail: ["goose", type].filter(Boolean).join(" "),
          kind: sub ? "subagent" : "top",
          parentId: sub && str(r.parent_session_id) ? `h:${agentId}:${r.parent_session_id}` : undefined,
          createdAt: sqlTime(r.created_at) ?? updatedAt,
          updatedAt,
          model: modelName(r.model_config_json, r.provider_name),
          path: file,
          rev: x ? `${updatedAt}:${x.n}:${x.last ?? 0}` : `${updated}`,
        });
      }
      // A subagent runs for its parent: it takes the parent's origin.
      const origins = new Map(out.map((e) => [e.id, e.origin]));
      for (const e of out) if (e.kind === "subagent" && e.parentId && origins.has(e.parentId)) e.origin = origins.get(e.parentId)!;
      titles.set(file, kept);
      return out;
    });
  },

  async load(entry) {
    return withDb(entry.path, (db) => {
      const cols = columns(db, "messages");
      const meta = cols.has("metadata_json") ? "metadata_json" : "NULL AS metadata_json";
      const rows = db.prepare(`SELECT id, role, content_json, created_timestamp, ${meta} FROM messages WHERE session_id = ? ORDER BY created_timestamp, id`).all(entry.nativeId);
      return gooseItems(rows, entry.agentId);
    });
  },
};

/** describeTool for goose's extension__tool names, with the developer extension's tools mapped. */
function describe(full: string, input: unknown): { title: string; kind: string } {
  const name = full.includes("__") ? full.slice(full.lastIndexOf("__") + 2) : full;
  const i = isObj(input) ? input : {};
  try {
    if (name === "text_editor") {
      const cmd = str(i.command);
      if (cmd === "view") return describeTool("read", i);
      if (cmd === "write") return describeTool("write", i);
      if (cmd) return describeTool("edit", i);
    }
    if (name === "delegate" || name === "summon" || name === "subagent") return describeTool("task", { description: i.instructions ?? i.task ?? i.prompt ?? i.description });
    return describeTool(name, input);
  } catch {
    return { title: full, kind: "other" };
  }
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return toolOutputText(content);
  // Content blocks meant only for the user or only for the model carry an audience; show the user's.
  const shown = content.filter((c) => !Array.isArray(c?.annotations?.audience) || c.annotations.audience.includes("user"));
  return toolOutputText((shown.length ? shown : content).map((c) => (c?.type === "resource" && c.resource ? { type: "text", text: c.resource.text ?? c.resource.uri ?? "" } : c)));
}

/** Transcript items from goose's message rows (content blocks in content_json). */
export function gooseItems(rows: { id?: unknown; role?: unknown; content_json?: unknown; created_timestamp?: unknown; metadata_json?: unknown }[], agentId = "goose"): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, number>();
  rows.forEach((r, row) => {
    const meta = typeof r.metadata_json === "string" ? parseJson(r.metadata_json) : null;
    const blocks = typeof r.content_json === "string" ? parseJson(r.content_json) : null;
    if (isObj(meta) && (meta.compactionSummary === true || meta.compaction_summary === true)) {
      const summary = Array.isArray(blocks) ? blocks.filter((b) => isObj(b) && b.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n") : undefined;
      addCompaction(items, { id: `compact:${String(r.id ?? row)}`, text: CODEX_COMPACTED, at: msgTime(typeof r.created_timestamp === "bigint" ? Number(r.created_timestamp) : r.created_timestamp), summary });
      return;
    }
    if (isObj(meta) && (meta.userVisible === false || meta.user_visible === false)) return;
    if (!Array.isArray(blocks)) return;
    const at = msgTime(typeof r.created_timestamp === "bigint" ? Number(r.created_timestamp) : r.created_timestamp);
    const key = `${String(r.id ?? row)}`;
    const texts: string[] = [];
    const flush = () => {
      const text = texts.join("\n").trim();
      texts.length = 0;
      if (!text) return;
      items.push(r.role === "user" ? { type: "user", id: `user:${key}:${items.length}`, text, at } : { type: "assistant", id: `assistant:${key}:${items.length}`, text, at });
    };
    for (const b of blocks) {
      if (!isObj(b)) continue;
      switch (b.type) {
        case "text":
          if (typeof b.text === "string") texts.push(b.text);
          break;
        case "image":
          texts.push("[image]");
          break;
        case "document":
          texts.push(`[${str(b.name) ?? "document"}]`);
          break;
        case "thinking":
          flush();
          if (str(b.thinking)) items.push({ type: "thinking", id: `thinking:${key}:${items.length}`, text: b.thinking, at });
          break;
        case "toolRequest": {
          flush();
          const id = str(b.id);
          if (!id) break;
          const call = isObj(b.toolCall) ? b.toolCall : {};
          const value = isObj(call.value) ? call.value : {};
          const name = str(value.name) ?? "tool";
          const input = value.arguments ?? undefined;
          const d = describe(name, input);
          tools.set(id, items.length);
          items.push({ type: "tool", id, name, title: d.title, kind: d.kind, input, status: call.status === "error" ? "error" : "running", output: call.status === "error" ? str(call.error) : undefined, at });
          break;
        }
        case "toolResponse": {
          flush();
          const id = str(b.id);
          const idx = id ? tools.get(id) : undefined;
          if (idx === undefined) break;
          const tool = items[idx] as Extract<TranscriptItem, { type: "tool" }>;
          const result = isObj(b.toolResult) ? b.toolResult : {};
          if (result.status === "error") {
            tool.status = "error";
            tool.output = str(result.error) ?? tool.output;
            break;
          }
          const value = result.value;
          const content = isObj(value) ? value.content : value;
          tool.output = contentText(content) || tool.output;
          tool.status = isObj(value) && value.isError === true ? "error" : "done";
          // A delegated task names the subagent session it ran in.
          const child = isObj(value) && isObj(value._meta) ? str(value._meta.subagent_session_id) : undefined;
          if (child) {
            tool.childSessionId = `h:${agentId}:${child}`;
            tool.kind = "agent";
          }
          break;
        }
        case "error":
          flush();
          if (str(b.error) ?? str(b.message)) items.push({ type: "notice", id: `notice:${key}:${items.length}`, level: "error", text: str(b.error) ?? b.message, at });
          break;
      }
    }
    flush();
  });
  for (const it of items) if (it.type === "tool" && (it.status === "pending" || it.status === "running")) it.status = "error";
  return items;
}
