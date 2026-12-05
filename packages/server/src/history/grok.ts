import fsp from "node:fs/promises";
import path from "node:path";

import type { TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { cleanTitle, listDir, parseJson, readHeadLines, readJsonl, readTailLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";

/**
 * Grok Build keeps each session in <GROK_HOME>/sessions/<url-encoded cwd>/<session id>/: summary.json
 * (cwd, titles, timestamps, model, session_kind) and updates.jsonl, the ACP session/update stream the
 * agent sent. A subagent runs in a sibling session; its parent lists it under subagents/<id>/meta.json.
 */

const SMALL_MAX = 256 * 1024;
const HEAD = 64 * 1024;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const time = (v: unknown): number | undefined => (typeof v === "string" ? Date.parse(v) || undefined : undefined);
const pos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
/** A record's time in ms: timestamp_us when present, else the whole-second timestamp. */
const stampOf = (r: any): number | undefined => (pos(r?.timestamp_us) ? Math.floor(r.timestamp_us / 1000) : pos(r?.timestamp) ? r.timestamp * 1000 : undefined);

async function readSmallJson(file: string): Promise<Record<string, any> | null> {
  try {
    const fh = await fsp.open(file, "r");
    try {
      const buf = Buffer.alloc(SMALL_MAX);
      const { bytesRead } = await fh.read(buf, 0, SMALL_MAX, 0);
      const v = JSON.parse(buf.subarray(0, bytesRead).toString("utf8"));
      return isObj(v) ? v : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** The ACP update inside one updates.jsonl line. */
const updateOf = (r: any): Record<string, any> | undefined => (isObj(r?.params?.update) ? r.params.update : undefined);

function textOf(content: unknown): string {
  if (!isObj(content)) return "";
  if (content.type === "text") return typeof content.text === "string" ? content.text : "";
  if (content.type === "resource_link") return `[${str(content.name) ?? str(content.uri) ?? ""}](${str(content.uri) ?? ""})`;
  if (content.type === "resource") return str(content.resource?.text) ?? "";
  if (content.type === "image") return "[image]";
  return "";
}

function outputText(v: unknown): string {
  try {
    return toolOutputText(v);
  } catch {
    return "";
  }
}

export const grokHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    const sessions: string[] = [];
    for (const proj of await listDir(root)) {
      if (!proj.isDirectory()) continue;
      for (const s of await listDir(path.join(root, proj.name))) if (s.isDirectory()) sessions.push(path.join(root, proj.name, s.name));
    }
    // A subagent's own session names no parent; the parent's subagents/ folder does. A child may
    // run in another folder (its own cwd or a worktree), so the index spans the whole root.
    const parents = new Map<string, string>();
    for (const sdir of sessions) for (const c of await listDir(path.join(sdir, "subagents"))) if (c.isDirectory()) parents.set(c.name, sdir);
    for (const sdir of sessions) {
      const parent = parents.get(path.basename(sdir));
      out.push({
        path: path.join(sdir, "updates.jsonl"),
        parentNative: parent ? path.basename(parent) : undefined,
        sidecars: [path.join(sdir, "summary.json"), ...(parent ? [path.join(parent, "subagents", path.basename(sdir), "meta.json")] : [])],
      });
    }
    return out;
  },

  async summarize({ path: file, parentNative, sidecars }, agentId): Promise<HistoryEntry | null> {
    const stat = await fsp.stat(file);
    const sdir = path.dirname(file);
    const summary = (await readSmallJson(path.join(sdir, "summary.json"))) ?? {};
    const native = str(summary.info?.id) ?? path.basename(sdir);
    const metaPath = sidecars?.find((p) => path.basename(p) === "meta.json");
    const meta = parentNative && metaPath ? await readSmallJson(metaPath) : null;
    const head = (await readHeadLines(file, HEAD)).map(parseJson).filter(isObj);
    const tail = (await readTailLines(file, stat.size, 32 * 1024)).map(parseJson).filter(isObj);
    const prompt = head.map((r) => updateOf(r)).find((u) => u?.sessionUpdate === "user_message_chunk");
    const lastTime = (rs: any[]) => [...rs].reverse().map(stampOf).find(Boolean);
    const sub = !!parentNative || summary.session_kind === "subagent";
    const parent = parentNative ?? str(meta?.parent_session_id);
    const userTitle = str(summary.title) ?? str(summary.custom_title);
    return {
      id: `h:${agentId}:${native}`,
      agentId,
      nativeId: native,
      title: cleanTitle(userTitle || str(summary.generated_title) || str(summary.session_summary) || (sub ? str(meta?.description) : "") || textOf(prompt?.content) || "") || "Untitled",
      cwd: str(summary.info?.cwd) ?? str(meta?.child_cwd) ?? "",
      origin: summary.session_kind === "headless" ? "sdk" : "cli",
      originDetail: ["grok", str(summary.session_kind)].filter(Boolean).join(" "),
      kind: sub ? "subagent" : "top",
      parentId: sub && parent ? `h:${agentId}:${parent}` : undefined,
      createdAt: time(summary.created_at) ?? stat.birthtimeMs,
      updatedAt: lastTime(tail) ?? (stat.size <= HEAD ? lastTime(head) : undefined) ?? time(summary.last_active_at) ?? time(summary.updated_at) ?? stat.mtimeMs,
      model: str(summary.current_model_id) ?? str(meta?.effective_model_id),
      path: file,
    };
  },

  async load(entry) {
    const records: any[] = [];
    for await (const r of readJsonl(entry.path)) if (isObj(r)) records.push(r);
    return grokItems(records, entry.agentId);
  },
};

const STATUS = new Map<string, "pending" | "running" | "done" | "error">([
  ["pending", "pending"],
  ["in_progress", "running"],
  ["completed", "done"],
  ["failed", "error"],
]);

function describe(name: string, input: unknown): { title: string; kind: string } {
  try {
    return describeTool(name, input);
  } catch {
    return { title: name, kind: "other" };
  }
}

/** Transcript items from Grok's updates.jsonl: message chunks join into one item per run of the same kind. */
export function grokItems(records: any[], agentId = "grok"): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, number>();
  let run: { kind: "user" | "assistant" | "thinking"; key: string; idx: number } | undefined;
  records.forEach((r, line) => {
    const u = updateOf(r);
    if (!u) return;
    // A finished turn ends the current message, even when the next chunk carries no id.
    if (u.sessionUpdate === "turn_completed") run = undefined;
    const at = stampOf(r);
    const kind = u.sessionUpdate === "user_message_chunk" ? "user" : u.sessionUpdate === "agent_message_chunk" ? "assistant" : u.sessionUpdate === "agent_thought_chunk" ? "thinking" : undefined;
    if (kind) {
      const text = textOf(u.content);
      if (!text) return;
      // User chunks of one prompt share a promptIndex; agent chunks may carry a messageId.
      const index = u._meta?.promptIndex;
      const key = kind === "user" ? `p:${typeof index === "number" || typeof index === "string" ? index : ""}` : `m:${str(u.messageId) ?? ""}`;
      const prev = run && run.kind === kind && run.key === key ? items[run.idx] : undefined;
      if (prev && (prev.type === "user" || prev.type === "assistant" || prev.type === "thinking")) {
        prev.text += text;
        return;
      }
      run = { kind, key, idx: items.length };
      items.push({ type: kind, id: `${kind}:${line + 1}`, text, at });
      return;
    }
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
    const id = str(u.toolCallId);
    if (!id) return;
    run = undefined;
    const idx = tools.get(id);
    const prev = idx === undefined ? undefined : (items[idx] as Extract<TranscriptItem, { type: "tool" }>);
    const toolMeta = isObj(u._meta?.["x.ai/tool"]) ? u._meta["x.ai/tool"] : {};
    const name = str(toolMeta.name) ?? prev?.name ?? (u.sessionUpdate === "tool_call" ? str(u.title) : undefined) ?? "tool";
    const input = isObj(u.rawInput) ? u.rawInput : prev?.input;
    const content: any[] = Array.isArray(u.content) ? u.content.filter(isObj) : [];
    const diffs = content.filter((c) => c.type === "diff" && typeof c.path === "string").map((c) => ({ path: c.path, oldText: str(c.oldText), newText: typeof c.newText === "string" ? c.newText : "" }));
    const text = content.filter((c) => c.type !== "diff").map((c) => outputText([c])).filter(Boolean).join("\n");
    const raw = isObj(u.rawOutput) ? (str(u.rawOutput.output_for_prompt) ?? str(u.rawOutput.Content?.content) ?? outputText(u.rawOutput)) : undefined;
    // The first update's content is often the call's own description; a completed update's is the output.
    const finished = u.status === "completed" || u.status === "failed";
    const described = describe(name, input ?? {});
    // A finished subagent call names the child session, which is a history session of its own.
    const child = isObj(u.rawOutput) ? str(u.rawOutput.subagent_id) : undefined;
    const item: Extract<TranscriptItem, { type: "tool" }> = {
      type: "tool",
      id,
      name,
      title: (u.sessionUpdate === "tool_call_update" ? str(u.title) : undefined) ?? prev?.title ?? described.title,
      kind: child || prev?.childSessionId ? "agent" : (str(toolMeta.kind) ?? prev?.kind ?? described.kind),
      input,
      output: finished ? text || raw || prev?.output : prev?.output,
      status: typeof u.status === "string" ? STATUS.get(u.status) ?? "running" : prev?.status ?? "running",
      locations: Array.isArray(u.locations) ? u.locations.map((l: any) => str(l?.path)).filter((p): p is string => !!p) : prev?.locations,
      diff: diffs.length ? diffs : prev?.diff,
      childSessionId: child ? `h:${agentId}:${child}` : prev?.childSessionId,
      at: prev?.at ?? at,
    };
    if (idx === undefined) {
      tools.set(id, items.length);
      items.push(item);
    } else items[idx] = item;
  });
  // A session that ended mid-tool shows it as stopped, never spinning.
  for (const it of items) if (it.type === "tool" && (it.status === "pending" || it.status === "running")) it.status = "error";
  return items;
}
