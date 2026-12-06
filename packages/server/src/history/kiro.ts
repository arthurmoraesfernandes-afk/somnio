import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { SessionOrigin, TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { cleanTitle, listDir, parseJson, readHeadLines, readTailLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";
import { columns, withDb } from "./sqlite.js";

/**
 * Kiro CLI has kept sessions in three stores:
 * - 3.x: <KIRO_HOME or ~/.kiro>/sessions/<workspace bucket>/sess_<id>/session.json (id, title,
 *   workspacePaths, createdAt, lastModifiedAt, modelId) and messages.jsonl, an event log of
 *   {timestamp, payload: {type: user | assistant | tool_call | tool_result | turn_start | turn_end ...}}.
 * - 2.x classic mode: sessions/cli/<id>.json (session_id, cwd, title, timestamps, session_state) and
 *   <id>.jsonl, lines of {version, kind: Prompt | AssistantMessage | ToolResults | Clear, data}.
 * - 1.x and 2.x: the conversations_v2 table of data.sqlite3 in Kiro's data folder, one
 *   ConversationState JSON per conversation (history of user and assistant messages).
 */

const HEAD = 64 * 1024;
const SMALL_MAX = 1024 * 1024;
const MAX_ROWS = 5000;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const time = (v: unknown): number | undefined =>
  typeof v === "string" ? Date.parse(v) || undefined : typeof v === "number" && Number.isFinite(v) && v > 0 ? (v > 1e11 ? v : v * 1000) : undefined;

/** Kiro's own data folder (data.sqlite3), per platform. */
export function kiroDataDb(env: Record<string, string | undefined> = process.env, platform = process.platform, home = os.homedir()): string {
  if (platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "kiro-cli", "data.sqlite3");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3");
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "kiro-cli", "data.sqlite3");
}

async function readSmallJson(file: string): Promise<Record<string, any>> {
  try {
    const st = await fsp.stat(file);
    if (st.size > SMALL_MAX) return {};
    const v = parseJson(await fsp.readFile(file, "utf8"));
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

/** A session's client, where the store names one; Kiro CLI otherwise. */
function kiroOrigin(meta: Record<string, any>): SessionOrigin {
  const s = String(meta.source ?? meta.client ?? meta.origin ?? meta.clientName ?? "").toLowerCase();
  if (!s) return "cli";
  if (s.includes("somnio")) return "somnio";
  if (s.includes("ide") || s.includes("vscode") || s.includes("acp")) return "ide";
  if (s.includes("headless") || s.includes("sdk")) return "sdk";
  return "cli";
}

const kindOf = (file: string): "v3" | "cli" | "db" => (file.endsWith(".sqlite3") ? "db" : path.basename(file) === "messages.jsonl" ? "v3" : "cli");

/** Text of a content value: a string, or blocks of {type: text, text} / {kind: text, data}. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return isObj(content) ? textOf(content.text ?? content.content ?? content.data) : "";
  return content
    .map((c) => (typeof c === "string" ? c : isObj(c) && (c.type === "text" || c.kind === "text") ? (typeof c.text === "string" ? c.text : typeof c.data === "string" ? c.data : "") : ""))
    .filter(Boolean)
    .join("\n");
}

export const kiroHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    for (const b of await listDir(root)) {
      if (!b.isDirectory()) continue;
      const dir = path.join(root, b.name);
      if (b.name === "cli") {
        for (const f of await listDir(dir)) if (f.isFile() && f.name.endsWith(".jsonl")) out.push({ path: path.join(dir, f.name), sidecars: [path.join(dir, `${f.name.slice(0, -6)}.json`)] });
        continue;
      }
      for (const s of await listDir(dir)) if (s.isDirectory() && s.name.startsWith("sess_")) out.push({ path: path.join(dir, s.name, "messages.jsonl"), sidecars: [path.join(dir, s.name, "session.json")] });
    }
    // The older database sits in Kiro's data folder, beside the sessions root only when it was moved.
    for (const db of [path.join(root, "data.sqlite3"), kiroDataDb()]) {
      if (out.some((f) => f.path === db)) continue;
      if (await fsp.stat(db).then((s) => s.isFile(), () => false)) out.push({ path: db });
    }
    return out;
  },

  async summarize(file, agentId) {
    return (await this.summarizeAll!(file, agentId))[0] ?? null;
  },

  async summarizeAll(file, agentId): Promise<HistoryEntry[]> {
    const kind = kindOf(file.path);
    if (kind === "db") return summarizeDb(file.path, agentId);
    const stat = await fsp.stat(file.path);
    const meta = await readSmallJson(file.sidecars?.[0] ?? "");
    const head = (await readHeadLines(file.path, HEAD)).map(parseJson).filter(isObj);
    const tail = (await readTailLines(file.path, stat.size, 32 * 1024)).map(parseJson).filter(isObj);
    if (kind === "v3") {
      const native = str(meta.id) ?? path.basename(path.dirname(file.path));
      const prompt = head.map((r) => (r.payload?.type === "user" ? textOf(r.payload.content) : "")).find(Boolean);
      const lastTime = (rs: any[]) => [...rs].reverse().map((r) => time(r.timestamp)).find(Boolean);
      const paths = Array.isArray(meta.workspacePaths) ? meta.workspacePaths.filter((p: unknown) => typeof p === "string") : [];
      return [
        {
          id: `h:${agentId}:${native}`,
          agentId,
          nativeId: native,
          title: cleanTitle(str(meta.title) || prompt || "") || "Untitled",
          cwd: paths[0] ?? str(meta.cwd) ?? "",
          origin: kiroOrigin(meta),
          originDetail: "kiro",
          kind: str(meta.parentSessionId) ? "subagent" : "top",
          parentId: str(meta.parentSessionId) ? `h:${agentId}:${meta.parentSessionId}` : undefined,
          createdAt: time(meta.createdAt) ?? time(head[0]?.timestamp) ?? stat.birthtimeMs,
          updatedAt: lastTime(tail) ?? (stat.size <= HEAD ? lastTime(head) : undefined) ?? time(meta.lastModifiedAt) ?? stat.mtimeMs,
          model: str(meta.modelId),
          path: file.path,
        },
      ];
    }
    const native = str(meta.session_id) ?? path.basename(file.path, ".jsonl");
    const prompt = head.map((r) => (r.kind === "Prompt" ? textOf(r.data?.content) : "")).find(Boolean);
    const turns = meta.session_state?.conversation_metadata?.user_turn_metadatas;
    const lastTurn = Array.isArray(turns) ? [...turns].reverse().map((t: any) => time(t?.end_timestamp)).find(Boolean) : undefined;
    return [
      {
        id: `h:${agentId}:${native}`,
        agentId,
        nativeId: native,
        title: cleanTitle(str(meta.title) || prompt || "") || "Untitled",
        cwd: str(meta.cwd) ?? "",
        origin: kiroOrigin(meta),
        originDetail: "kiro classic",
        kind: "top",
        createdAt: time(meta.created_at) ?? stat.birthtimeMs,
        updatedAt: Math.max(time(meta.updated_at) ?? 0, lastTurn ?? 0) || stat.mtimeMs,
        model: str(meta.session_state?.rts_model_state?.model_info?.model_id),
        path: file.path,
      },
    ];
  },

  async load(entry) {
    const kind = kindOf(entry.path);
    if (kind === "db") {
      const value = await withDb(entry.path, (db) => db.prepare("SELECT value FROM conversations_v2 WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 1").get(entry.nativeId)?.value);
      const state = typeof value === "string" ? parseJson(value) : null;
      return kiroStateItems(isObj(state) ? state : {});
    }
    const text = await fsp.readFile(entry.path, "utf8");
    const records: any[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      const r = parseJson(line);
      if (isObj(r)) records.push(r);
    }
    return kind === "v3" ? kiroV3Items(records) : kiroCliItems(records);
  },
};

async function summarizeDb(file: string, agentId: string): Promise<HistoryEntry[]> {
  return withDb(file, (db) => {
    if (!columns(db, "conversations_v2").has("conversation_id")) return [];
    const rows = db
      .prepare(
        `SELECT key, conversation_id, created_at, updated_at,
           json_extract(value, '$.history[0].user.content.Prompt.prompt') AS prompt,
           COALESCE(json_extract(value, '$.model_info.model_id'), json_extract(value, '$.model')) AS model
         FROM conversations_v2 ORDER BY updated_at DESC LIMIT ${MAX_ROWS}`
      )
      .all();
    const seen = new Set<string>();
    const out: HistoryEntry[] = [];
    for (const r of rows) {
      const id = String(r.conversation_id ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const updatedAt = time(Number(r.updated_at)) ?? 0;
      out.push({
        id: `h:${agentId}:${id}`,
        agentId,
        nativeId: id,
        title: cleanTitle(str(r.prompt) ?? "") || "Untitled",
        cwd: str(r.key) ?? "",
        origin: "cli",
        originDetail: "kiro tui",
        kind: "top",
        createdAt: time(Number(r.created_at)) ?? updatedAt,
        updatedAt,
        model: str(r.model),
        path: file,
        rev: `${updatedAt}`,
      });
    }
    return out;
  });
}

function describe(name: string, input: unknown): { title: string; kind: string } {
  const n = name.toLowerCase();
  const i = isObj(input) ? input : {};
  try {
    if (n === "execute_bash" || n === "execute_cmd" || n === "shell") return describeTool("bash", i);
    if (n === "fs_read") return describeTool("read", { path: i.path ?? i.operations?.[0]?.path });
    if (n === "fs_write") return describeTool(i.command === "create" ? "write" : "edit", i);
    if (n === "use_subagent" || n === "subagent" || n === "delegate") return describeTool("task", { description: i.task ?? i.prompt ?? i.description ?? i.query });
    return describeTool(name, input);
  } catch {
    return { title: name, kind: "other" };
  }
}

type Tool = Extract<TranscriptItem, { type: "tool" }>;

function addTool(items: TranscriptItem[], tools: Map<string, Tool>, id: string, name: string, input: unknown, at?: number): Tool {
  const d = describe(name, input);
  const tool: Tool = { type: "tool", id, name, title: d.title, kind: d.kind, input, status: "running", at };
  tools.set(id, tool);
  items.push(tool);
  return tool;
}

function finish(tool: Tool | undefined, output: string, error: boolean) {
  if (!tool) return;
  tool.output = output || tool.output;
  tool.status = error ? "error" : "done";
}

function settle(items: TranscriptItem[]): TranscriptItem[] {
  for (const it of items) {
    if (it.type === "tool" && (it.status === "pending" || it.status === "running")) it.status = "error";
    if (it.type === "assistant" || it.type === "thinking") it.text = it.text.trim();
  }
  return items;
}

/** Kiro 3.x messages.jsonl. */
export function kiroV3Items(records: any[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, Tool>();
  records.forEach((r, line) => {
    const p = isObj(r.payload) ? r.payload : {};
    const at = time(r.timestamp);
    switch (p.type) {
      case "user": {
        const text = textOf(p.content).trim();
        if (text) items.push({ type: "user", id: `user:${line + 1}`, text, at });
        return;
      }
      case "assistant": {
        // Streamed fragments keep their own spacing (" it.", indented code); whole messages are trimmed at the end.
        const text = textOf(p.content);
        const thinking = p.operationType === "Reasoning";
        const prev = items[items.length - 1];
        // Streamed pieces of one message share an id.
        const id = str(p.messageId) ?? str(p.id);
        if (id && prev && (prev.type === "assistant" || prev.type === "thinking") && prev.id === id && (prev.type === "thinking") === thinking) {
          prev.text += text;
          return;
        }
        if (!text.trim()) return;
        items.push({ type: thinking ? "thinking" : "assistant", id: id ?? `assistant:${line + 1}`, text, at });
        return;
      }
      case "tool_call": {
        const id = str(p.toolCallId) ?? str(p.toolUseId) ?? str(p.id) ?? `tool:${line + 1}`;
        if (tools.has(id)) return;
        addTool(items, tools, id, str(p.toolName) ?? str(p.name) ?? "tool", p.input ?? p.args ?? p.arguments ?? p.parameters, at);
        return;
      }
      case "tool_result": {
        const id = str(p.toolCallId) ?? str(p.toolUseId) ?? str(p.id);
        const tool = id ? tools.get(id) : [...tools.values()].reverse().find((t) => t.status === "running");
        finish(tool, textOf(p.content) || toolOutputText(p.output ?? p.result ?? ""), p.status === "error" || p.isError === true || p.success === false);
        return;
      }
      case "error": {
        const text = str(p.message) ?? str(p.content) ?? str(p.error);
        if (text) items.push({ type: "notice", id: `notice:${line + 1}`, level: "error", text, at });
        return;
      }
    }
  });
  return settle(items);
}

/** Kiro 2.x classic-mode cli/<id>.jsonl. */
export function kiroCliItems(records: any[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, Tool>();
  records.forEach((r, line) => {
    const d = isObj(r.data) ? r.data : {};
    const content: any[] = Array.isArray(d.content) ? d.content : [];
    const at = time(d.meta?.timestamp ?? d.timestamp);
    if (r.kind === "Prompt") {
      const text = textOf(content).trim();
      if (text) items.push({ type: "user", id: `user:${line + 1}`, text, at });
    } else if (r.kind === "AssistantMessage") {
      const text = textOf(content).trim();
      if (text) items.push({ type: "assistant", id: `assistant:${line + 1}`, text, at });
      content.forEach((c, i) => {
        if (!isObj(c) || c.kind !== "toolUse") return;
        const t = isObj(c.data) ? c.data : {};
        addTool(items, tools, str(t.toolUseId) ?? str(t.tool_use_id) ?? str(t.id) ?? `tool:${line + 1}:${i}`, str(t.name) ?? "tool", t.input ?? t.args, at);
      });
    } else if (r.kind === "ToolResults") {
      for (const c of content) {
        const t = isObj(c) && isObj(c.data) ? c.data : isObj(c) ? c : {};
        const id = str(t.toolUseId) ?? str(t.tool_use_id) ?? str(t.id);
        const tool = id ? tools.get(id) : [...tools.values()].find((x) => x.status === "running");
        finish(tool, textOf(t.content) || toolOutputText(t.content ?? ""), String(t.status ?? "").toLowerCase() === "error");
      }
    }
  });
  return settle(items);
}

/** Kiro's ConversationState (data.sqlite3): history entries of {user, assistant}. */
export function kiroStateItems(state: Record<string, any>): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, Tool>();
  const history: any[] = Array.isArray(state.history) ? state.history : [];
  history.forEach((h, n) => {
    const user = isObj(h?.user) ? h.user : {};
    const at = time(user.timestamp);
    const c = isObj(user.content) ? user.content : {};
    const prompt = str(c.Prompt?.prompt) ?? str(c.CancelledToolUses?.prompt);
    const results: any[] = c.ToolUseResults?.tool_use_results ?? c.CancelledToolUses?.tool_use_results ?? [];
    for (const res of Array.isArray(results) ? results : []) {
      const out = (Array.isArray(res?.content) ? res.content : []).map((b: any) => (typeof b?.Text === "string" ? b.Text : b?.Json !== undefined ? JSON.stringify(b.Json, null, 2) : "")).filter(Boolean).join("\n");
      finish(tools.get(String(res?.tool_use_id)), out, String(res?.status ?? "").toLowerCase() === "error");
    }
    if (prompt) items.push({ type: "user", id: `user:${n}`, text: prompt, at });
    const a = isObj(h?.assistant) ? h.assistant : {};
    const msg = isObj(a.Response) ? a.Response : isObj(a.ToolUse) ? a.ToolUse : {};
    const text = str(msg.content)?.trim();
    if (text) items.push({ type: "assistant", id: str(msg.message_id) ?? `assistant:${n}`, text, at });
    for (const t of Array.isArray(msg.tool_uses) ? msg.tool_uses : []) if (str(t?.id)) addTool(items, tools, t.id, str(t.orig_name) ?? str(t.name) ?? "tool", t.orig_args ?? t.args, at);
  });
  return settle(items);
}
