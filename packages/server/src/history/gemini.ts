import fsp from "node:fs/promises";
import path from "node:path";

import type { TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { addCompaction, CODEX_COMPACTED } from "../compaction.js";
import { cleanTitle, listDir, parseJson, type HistoryFile, type HistoryReader } from "./common.js";

interface GeminiSession {
  sessionId?: string;
  startTime?: string;
  lastUpdated?: string;
  kind?: string;
  messages: any[];
  meta: Record<string, any>;
}

/** Gemini CLI writes either one JSON document or a JSONL log with `$set` patches and replaced message ids. */
export function parseGeminiFile(text: string): GeminiSession {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") && !trimmed.includes("\n{")) {
    const doc = parseJson(trimmed);
    if (doc) return { sessionId: doc.sessionId, startTime: doc.startTime, lastUpdated: doc.lastUpdated, kind: doc.kind, messages: doc.messages ?? [], meta: doc };
  }
  const order: string[] = [];
  const byId = new Map<string, any>();
  const meta: Record<string, any> = {};
  const put = (m: any) => {
    const id = m.id ?? `anon-${order.length}`;
    if (!byId.has(id)) order.push(id);
    byId.set(id, m);
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rec = parseJson(line);
    if (!rec) continue;
    if (rec.$set) {
      for (const [k, v] of Object.entries(rec.$set)) {
        if (k === "messages" && Array.isArray(v)) v.forEach(put);
        else meta[k] = v;
      }
    } else if (rec.type && (rec.content !== undefined || rec.toolCalls)) put(rec);
    else Object.assign(meta, rec);
  }
  return { sessionId: meta.sessionId, startTime: meta.startTime, lastUpdated: meta.lastUpdated, kind: meta.kind, messages: order.map((id) => byId.get(id)), meta };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === "string" ? c : c?.text ?? "")).join("");
  return "";
}

function isSeed(text: string): boolean {
  return /^\s*<session_context>/.test(text);
}

export const geminiHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    for (const proj of await listDir(root)) {
      if (!proj.isDirectory()) continue;
      const chats = path.join(root, proj.name, "chats");
      for (const f of await listDir(chats)) if (f.isFile() && /^session-.*\.jsonl?$/.test(f.name)) out.push({ path: path.join(chats, f.name) });
    }
    return out;
  },

  async summarize({ path: file }, agentId) {
    const pdir = path.dirname(path.dirname(file));
    let cwd = "";
    try {
      cwd = (await fsp.readFile(path.join(pdir, ".project_root"), "utf8")).trim();
    } catch {
      /* older layout has no marker */
    }
    const name = path.basename(file);
    const stat = await fsp.stat(file);
    const s = parseGeminiFile(await fsp.readFile(file, "utf8"));
    const firstUser = s.messages.find((m) => m.type === "user" && contentText(m.content) && !isSeed(contentText(m.content)));
    const isSub = !!s.kind && s.kind !== "main";
    // Gemini writes a session for every ACP start, holding only its setup context: nothing to list.
    if (!isSub && !s.meta.summary && s.messages.every((m) => m?.type === "user" && isSeed(contentText(m.content)))) return null;
    const nativeId = s.sessionId ?? name.replace(/\.jsonl?$/, "");
    return {
      id: `h:${agentId}:${nativeId}${isSub ? `:${name}` : ""}`,
      agentId,
      nativeId,
      title: cleanTitle(s.meta.summary ?? (firstUser ? contentText(firstUser.content) : "")) || "Untitled",
      cwd,
      origin: "cli",
      originDetail: s.kind,
      kind: isSub ? "subagent" : "top",
      parentId: isSub && s.meta.parentSessionId ? `h:${agentId}:${s.meta.parentSessionId}` : undefined,
      createdAt: Date.parse(s.startTime ?? "") || stat.birthtimeMs,
      updatedAt: Date.parse(s.lastUpdated ?? "") || stat.mtimeMs,
      model: s.messages.find((m) => m.model)?.model,
      path: file,
    };
  },

  async load(entry) {
    return geminiItems(parseGeminiFile(await fsp.readFile(entry.path, "utf8")));
  },
};

export function geminiItems(s: GeminiSession): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let compressed = false;
  for (const m of s.messages) {
    const at = m.timestamp ? Date.parse(m.timestamp) : undefined;
    const text = contentText(m.content);
    // Compression writes its snapshot as a user message and the model's acknowledgement after it.
    const ack = compressed && (m.type === "gemini" || m.type === "model") && !m.toolCalls?.length && /^Got it\. Thanks for the additional context!?\s*$/.test(text.trim());
    compressed = false;
    if (ack) continue;
    if (m.type === "user" && /^\s*<state_snapshot>/.test(text)) {
      addCompaction(items, { id: m.id, text: CODEX_COMPACTED, at, summary: text });
      compressed = true;
    } else if (m.type === "user") {
      if (text && !isSeed(text)) items.push({ type: "user", id: m.id, text, at });
    } else if (m.type === "gemini" || m.type === "model") {
      const thoughts = Array.isArray(m.thoughts) ? m.thoughts.map((t: any) => (typeof t === "string" ? t : [t.subject, t.description].filter(Boolean).join(": "))).join("\n\n") : "";
      if (thoughts) items.push({ type: "thinking", id: `${m.id}:t`, text: thoughts, at });
      for (const tc of m.toolCalls ?? []) {
        const { title, kind } = describeTool(tc.name, tc.args);
        items.push({
          type: "tool",
          id: tc.id ?? `${m.id}:${tc.name}`,
          name: tc.name,
          title: tc.displayName && tc.displayName !== tc.name ? `${tc.displayName}: ${title}` : title,
          kind,
          input: tc.args,
          output: tc.resultDisplay ? toolOutputText(tc.resultDisplay) : tc.result ? toolOutputText(tc.result) : undefined,
          status: tc.status === "error" || tc.status === "cancelled" ? "error" : "done",
          at,
        });
      }
      if (text) items.push({ type: "assistant", id: m.id, text, at });
    } else if (m.type === "error") {
      items.push({ type: "notice", id: m.id, level: "error", text, at });
    } else if (m.type === "info" || m.type === "warning") {
      items.push({ type: "notice", id: m.id, level: m.type === "info" ? "info" : "warning", text, at });
    }
  }
  return items;
}
