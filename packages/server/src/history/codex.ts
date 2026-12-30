import fsp from "node:fs/promises";

import type { SessionOrigin, TranscriptItem } from "@somnio/protocol";

import { addCompaction, CODEX_COMPACTED } from "../compaction.js";
import { rolloutMode } from "../drivers/codex.js";
import { describeTool, toolOutputText } from "../toolinfo.js";
import { cleanTitle, lastRecordTime, parseJson, readHeadLines, readJsonl, readTailLines, walkFiles, type HistoryReader } from "./common.js";

/** How much of a rollout is read from its start, and from its end for the latest turn context. */
const HEAD = 64 * 1024;
const TAIL = 64 * 1024;

function findKey(obj: unknown, keys: string[]): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (keys.includes(k) && typeof v === "string") return v;
    const nested = findKey(v, keys);
    if (nested) return nested;
  }
  return undefined;
}

/** Classify a Codex rollout from its session_meta `source` and `originator`. */
export function codexOrigin(source: unknown, originator: string | undefined): { origin: SessionOrigin; subagent: boolean; parentNative?: string; detail: string } {
  const o = (originator ?? "").toLowerCase();
  const detail = [typeof source === "string" ? source : source ? JSON.stringify(source) : "", originator ?? ""].filter(Boolean).join(" · ");
  if (source && typeof source === "object") {
    const s = source as Record<string, unknown>;
    const sub = s.subagent ?? s.subAgent ?? s.sub_agent;
    if (sub !== undefined) return { origin: originFromOriginator(o) ?? "cli", subagent: true, parentNative: findKey(sub, ["parent_thread_id", "parentThreadId"]), detail };
    if (s.custom) return { origin: originFromOriginator(o) ?? "sdk", subagent: false, detail };
  }
  const src = typeof source === "string" ? source.toLowerCase() : "";
  const fromOriginator = originFromOriginator(o);
  // app-server clients report source "vscode" whatever they are; the originator (clientInfo.name) is the real signal.
  if (fromOriginator && fromOriginator !== "cli") return { origin: fromOriginator, subagent: false, detail };
  if (src === "vscode") return { origin: "ide", subagent: false, detail };
  if (src === "exec" || src === "mcp") return { origin: "sdk", subagent: false, detail };
  if (src === "cli") return { origin: fromOriginator ?? "cli", subagent: false, detail };
  if (src === "appserver" || src === "app_server") return { origin: fromOriginator ?? "sdk", subagent: false, detail };
  return { origin: fromOriginator ?? "unknown", subagent: false, detail };
}

function originFromOriginator(o: string): SessionOrigin | undefined {
  if (!o) return undefined;
  if (o.includes("somnio")) return "somnio";
  if (o.includes("desktop") || o === "codex_mac" || o.includes("codex_app")) return "desktop";
  if (o.includes("vscode") || o.includes("jetbrains") || o.includes("ide") || o.includes("zed")) return "ide";
  if (o.includes("exec")) return "sdk";
  if (o.includes("cloud") || o.includes("web")) return "cloud";
  if (o.includes("cli") || o === "codex" || o.includes("tui")) return "cli";
  return undefined;
}

function isInjected(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith("<environment_context>") || t.startsWith("<user_instructions>") || t.startsWith("# AGENTS.md") || t.startsWith("<permissions") || t.startsWith("<turn_aborted>");
}

export const codexHistory: HistoryReader = {
  async files(root) {
    return (await walkFiles(root, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"), 4)).map((p) => ({ path: p }));
  },

  async summarize({ path: file }, agentId) {
    const stat = await fsp.stat(file);
    const lines = (await readHeadLines(file, HEAD)).map(parseJson).filter(Boolean);
    const meta = lines.find((l) => l.type === "session_meta")?.payload;
    if (!meta?.id) return null;
    let title = "";
    let model: string | undefined;
    let context: any;
    for (const l of lines) {
      if (!title && l.type === "event_msg" && l.payload?.type === "user_message" && l.payload.message && !isInjected(l.payload.message)) title = l.payload.message;
      if (!model && l.type === "turn_context" && l.payload?.model) model = l.payload.model;
      if (l.type === "turn_context") context = l.payload;
    }
    // The permission mode the thread last ran with (a resume keeps it): its last turn context, read
    // from the file's end (one bounded read), else the head's.
    const tail = stat.size > HEAD ? (await readTailLines(file, stat.size, TAIL)).map(parseJson).filter(Boolean) : [];
    for (const l of tail) if (l.type === "turn_context") context = l.payload;
    const mode = context ? rolloutMode(context) : undefined;
    const cls = codexOrigin(meta.source, meta.originator);
    return {
      id: `h:${agentId}:${meta.id}`,
      agentId,
      nativeId: meta.id,
      title: cleanTitle(meta.thread_name ?? title ?? "") || "Untitled",
      cwd: meta.cwd ?? "",
      origin: cls.origin,
      originDetail: cls.detail,
      kind: cls.subagent ? "subagent" : "top",
      parentId: cls.parentNative ? `h:${agentId}:${cls.parentNative}` : undefined,
      createdAt: Date.parse(meta.timestamp ?? lines[0]?.timestamp) || stat.birthtimeMs,
      updatedAt: (await lastRecordTime(file, stat.size)) ?? stat.mtimeMs,
      model: model ?? meta.model,
      ...(mode ? { mode } : {}),
      path: file,
    };
  },

  async load(entry) {
    return parseCodexRollout(readJsonl(entry.path));
  },
};

export async function parseCodexRollout(records: AsyncIterable<any> | Iterable<any>): Promise<TranscriptItem[]> {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  let n = 0;
  // A compaction writes a `compacted` record and a `context_compacted` event: one row. `half` is the
  // part seen last and the transcript length then, so its partner (nothing said between) joins it.
  let half: { kind: "record" | "event"; at: number } | undefined;
  const compaction = (kind: "record" | "event", part: { id: string; at?: number; summary?: string }) => {
    const partner = half && half.kind !== kind && half.at === items.length;
    half = partner ? undefined : { kind, at: 0 };
    if (!partner || part.summary) addCompaction(items, { ...part, text: CODEX_COMPACTED });
    if (half) half.at = items.length;
  };
  for await (const r of records as AsyncIterable<any>) {
    const p = r.payload ?? {};
    const at = r.timestamp ? Date.parse(r.timestamp) : undefined;
    const id = () => `${r.timestamp ?? ""}:${n++}`;
    if (r.type === "event_msg") {
      if (p.type === "user_message" && p.message && !isInjected(p.message)) items.push({ type: "user", id: id(), text: p.message, at });
      else if (p.type === "agent_message" && p.message) items.push({ type: "assistant", id: id(), text: p.message, at });
      else if (p.type === "context_compacted") compaction("event", { id: id(), at });
      else if (p.type === "turn_aborted") items.push({ type: "notice", id: id(), level: "warning", text: "Interrupted", at });
      else if (p.type === "error" && p.message) items.push({ type: "notice", id: id(), level: "error", text: p.message, at });
    } else if (r.type === "compacted") {
      // The continuity summary a local compaction hands the model (a remote one leaves it empty).
      compaction("record", { id: id(), at, summary: typeof p.message === "string" ? p.message : undefined });
    } else if (r.type === "response_item") {
      if (p.type === "reasoning") {
        const text = (p.summary ?? []).map((s: any) => s.text ?? "").filter(Boolean).join("\n\n");
        if (text) items.push({ type: "thinking", id: id(), text, at });
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        let input: unknown = p.arguments ?? p.input;
        if (typeof input === "string") input = parseJson(input) ?? input;
        const { title, kind } = describeTool(p.name, input);
        const tool: Extract<TranscriptItem, { type: "tool" }> = { type: "tool", id: p.call_id ?? id(), name: p.name, title, kind, input, status: "done", at };
        tools.set(tool.id, tool);
        items.push(tool);
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const tool = tools.get(p.call_id);
        if (!tool) continue;
        let out: any = p.output;
        if (typeof out === "string") out = parseJson(out) ?? out;
        tool.output = typeof out === "object" && out ? out.output ?? out.stdout ?? toolOutputText(out) : String(out ?? "");
        if (typeof out === "object" && out && ((out.metadata?.exit_code ?? out.exit_code ?? 0) !== 0)) tool.status = "error";
      } else if (p.type === "local_shell_call") {
        const cmd = p.action?.command;
        const tool: Extract<TranscriptItem, { type: "tool" }> = { type: "tool", id: p.call_id ?? id(), name: "shell", title: Array.isArray(cmd) ? cmd.join(" ") : String(cmd ?? "shell"), kind: "execute", input: p.action, status: "done", at };
        tools.set(tool.id, tool);
        items.push(tool);
      } else if (p.type === "web_search_call") {
        items.push({ type: "tool", id: id(), name: "web_search", title: `Search the web: ${p.action?.query ?? ""}`, kind: "fetch", input: p.action, status: "done", at });
      }
    }
  }
  return items;
}
