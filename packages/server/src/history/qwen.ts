import fsp from "node:fs/promises";
import path from "node:path";

import type { SessionOrigin, ToolStatus, TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { addCompaction, CODEX_COMPACTED } from "../compaction.js";
import { cleanTitle, listDir, parseJson, readHeadLines, readJsonl, readTailLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";

/**
 * Qwen Code keeps one JSONL per session in <runtime>/projects/<sanitized cwd>/chats/<sessionId>.jsonl,
 * and each subagent's transcript in .../subagents/<sessionId>/agent-<id>.jsonl beside a .meta.json
 * (parentAgentId names the launching subagent for nested ones). Records chain through
 * uuid/parentUuid (a rewind starts a new branch); messages use Gemini-style parts.
 */

const META_MAX = 64 * 1024;
const HOOK_OPEN = "<qwen:user-prompt-submit-context>\n";
const HOOK_CLOSE = "\n</qwen:user-prompt-submit-context>";
/** System records that are not part of the conversation chain (Qwen's isTranscriptConversationRecord). */
const SIDE_SUBTYPES = new Set([
  "session_artifact_event",
  "session_artifact_snapshot",
  "session_sources_snapshot",
  "generated_ui_state",
  "managed_session_header_v1",
  "managed_session_event_v1",
  "managed_session_commit_v1",
  "managed_session_snapshot_base_v1",
]);

const HEAD = 64 * 1024;
const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const time = (v: unknown): number | undefined => (typeof v === "string" ? Date.parse(v) || undefined : undefined);
const partsOf = (r: any): Record<string, any>[] => (Array.isArray(r?.message?.parts) ? r.message.parts.filter(isObj) : []);
const isText = (p: Record<string, any>) => typeof p.text === "string" && p.text !== "" && !p.thought;
const isConversation = (r: any) => !(r.type === "system" && typeof r.subtype === "string" && SIDE_SUBTYPES.has(r.subtype));

function isHookPart(p: unknown): boolean {
  const t = isObj(p) && typeof p.text === "string" ? p.text.trim() : "";
  return t.startsWith(HOOK_OPEN) && t.endsWith(HOOK_CLOSE);
}

/** What the user typed: Qwen's display projection, which drops hook-injected model context. */
function userText(r: any, sidechainOk: boolean): string {
  if (!isObj(r) || r.type !== "user" || (r.provenance && r.provenance !== "real_user") || (r.isSidechain && !sidechainOk)) return "";
  const raw: unknown[] = Array.isArray(r.message?.parts) ? r.message.parts : [];
  const hookTail = raw.length > 1 && isHookPart(raw[raw.length - 1]);
  const payload = isObj(r.systemPayload) ? r.systemPayload : undefined;
  if (payload && (typeof payload.hookContext === "string" || hookTail) && typeof payload.displayText === "string") return payload.displayText;
  const parts = !payload && hookTail ? raw.slice(0, -1) : raw;
  return parts.filter(isObj).filter(isText).map((p: any) => p.text).join("\n");
}

/** A subagent's launch task, stored as a system record when it is not its first user message. */
function launchText(r: any): string {
  return r?.type === "system" && r.subtype === "agent_launch_prompt" ? (str(r.systemPayload?.displayText) ?? "") : "";
}

async function readMeta(file: string): Promise<Record<string, any> | null> {
  try {
    const fh = await fsp.open(file, "r");
    try {
      const buf = Buffer.alloc(META_MAX);
      const { bytesRead } = await fh.read(buf, 0, META_MAX, 0);
      const meta = JSON.parse(buf.subarray(0, bytesRead).toString("utf8"));
      return isObj(meta) ? meta : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** Qwen's session_source records which integration created a session. */
function qwenOrigin(source: string | undefined): SessionOrigin {
  const s = (source ?? "").toLowerCase();
  if (!s) return "cli";
  if (s.includes("somnio")) return "somnio";
  if (s.includes("vscode") || s.includes("jetbrains") || s.includes("ide") || s.includes("zed") || s.includes("acp")) return "ide";
  if (s.includes("desktop")) return "desktop";
  if (s.includes("sdk") || s.includes("daemon") || s.includes("headless")) return "sdk";
  if (s.includes("cloud") || s.includes("web")) return "cloud";
  if (s.includes("cli") || s.includes("tui")) return "cli";
  return "unknown";
}

const metaPath = (file: string) => file.replace(/\.jsonl$/, ".meta.json");
const inSubagents = (file: string) => path.basename(path.dirname(path.dirname(file))) === "subagents";

export const qwenHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    for (const proj of await listDir(root)) {
      if (!proj.isDirectory()) continue;
      const pdir = path.join(root, proj.name);
      const chats = path.join(pdir, "chats");
      for (const f of await listDir(chats)) if (f.isFile() && f.name.endsWith(".jsonl")) out.push({ path: path.join(chats, f.name) });
      const subs = path.join(pdir, "subagents");
      for (const s of await listDir(subs)) {
        if (!s.isDirectory()) continue;
        for (const f of await listDir(path.join(subs, s.name))) {
          if (!f.isFile() || !/^agent-.*\.jsonl$/.test(f.name)) continue;
          const file = path.join(subs, s.name, f.name);
          out.push({ path: file, sidecars: [metaPath(file)] });
        }
      }
    }
    return out;
  },

  async summarize({ path: file }, agentId): Promise<HistoryEntry | null> {
    const stat = await fsp.stat(file);
    const head = (await readHeadLines(file, HEAD)).map(parseJson).filter(isObj);
    const tail = (await readTailLines(file, stat.size, 32 * 1024)).map(parseJson).filter(isObj);
    const all = [...head, ...tail];
    const sub = inSubagents(file);
    // Identity comes from the layout, so a session whose records are all too large to sample still lists.
    const session = sub ? path.basename(path.dirname(file)) : path.basename(file, ".jsonl");
    const meta = sub ? await readMeta(metaPath(file)) : null;
    const agent = sub ? path.basename(file, ".jsonl").replace(/^agent-/, "") : "";
    const first = all.find((r) => r.sessionId) ?? {};
    let title = "";
    for (const r of all) {
      const t = r.type === "system" && r.subtype === "custom_title" ? str(r.systemPayload?.customTitle) : undefined;
      if (t) title = t;
    }
    const sys = (subtype: string) => all.find((r) => r.type === "system" && r.subtype === subtype && isObj(r.systemPayload))?.systemPayload;
    const source = str(sys("session_source")?.sourceType);
    // A sub-session created through create_sub_session names its parent session.
    const parentSession = str(sys("parent_session")?.parentSessionId);
    const prompt = head.map((r) => userText(r, sub) || launchText(r)).find(Boolean) ?? "";
    const lastTime = (rs: any[]) => [...rs].reverse().map((r) => time(r.timestamp)).find(Boolean);
    const lastModel = (rs: any[]) => str([...rs].reverse().find((r) => r.type === "assistant" && str(r.model))?.model);
    const parentAgent = str(meta?.parentAgentId);
    const parentId = sub ? (parentAgent ? `h:${agentId}:${session}:${parentAgent}` : `h:${agentId}:${session}`) : parentSession ? `h:${agentId}:${parentSession}` : undefined;
    const version = str(first.version);
    return {
      id: sub ? `h:${agentId}:${session}:${agent}` : `h:${agentId}:${session}`,
      agentId,
      nativeId: sub ? agent : session,
      title: cleanTitle(title || (sub ? str(meta?.description) : "") || prompt || (sub ? str(meta?.agentType) : "") || "") || "Untitled",
      cwd: str(first.cwd) ?? "",
      origin: qwenOrigin(source),
      originDetail: ["qwen", version, source].filter(Boolean).join(" "),
      kind: parentId ? "subagent" : "top",
      parentId,
      createdAt: head.map((r) => time(r.timestamp)).find(Boolean) ?? stat.birthtimeMs,
      // The head only stands in for the latest activity when it covers the whole file.
      updatedAt: lastTime(tail) ?? (stat.size <= HEAD ? lastTime(head) : undefined) ?? stat.mtimeMs,
      model: lastModel(tail) ?? lastModel(head),
      path: file,
    };
  },

  async load(entry) {
    const records: any[] = [];
    for await (const r of readJsonl(entry.path)) if (isObj(r)) records.push(r);
    return qwenItems(records, inSubagents(entry.path));
  },
};

/** The active branch in chain order: walk back from the last conversation record through parentUuid. */
function activeBranch(records: any[]): any[] {
  const byUuid = new Map<string, any>();
  for (const r of records) if (typeof r.uuid === "string" && isConversation(r)) byUuid.set(r.uuid, r);
  const leaf = [...records].reverse().find((r) => typeof r.uuid === "string" && isConversation(r));
  if (!leaf) return records.filter(isConversation);
  const chain: any[] = [];
  const seen = new Set<string>();
  for (let cur: any = leaf; cur && !seen.has(cur.uuid); cur = typeof cur.parentUuid === "string" ? byUuid.get(cur.parentUuid) : undefined) {
    seen.add(cur.uuid);
    chain.push(cur);
  }
  return chain.reverse();
}

const TOOL_STATUS = new Map<string, ToolStatus>([
  ["success", "done"],
  ["error", "error"],
  ["cancelled", "error"],
]);

/** Transcript items for one Qwen session. Subagent files mark every record isSidechain, inputs included. */
export function qwenItems(all: any[], subagent = false): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, number>();
  for (const r of activeBranch(all)) {
    const at = time(r.timestamp);
    const parts = partsOf(r);
    if (r.type === "user") {
      const text = userText(r, subagent);
      if (text) items.push({ type: "user", id: String(r.uuid), text, at });
    } else if (r.type === "system" && r.subtype === "chat_compression") {
      const first = isObj(r.systemPayload) && Array.isArray(r.systemPayload.compressedHistory) ? r.systemPayload.compressedHistory[0] : undefined;
      const summary = isObj(first) && first.role === "user" && Array.isArray(first.parts) ? first.parts.filter(isText).map((p: any) => p.text).join("\n") : undefined;
      addCompaction(items, { id: String(r.uuid), text: CODEX_COMPACTED, at, summary });
    } else if (r.type === "system") {
      const text = launchText(r);
      if (text) items.push({ type: "user", id: String(r.uuid), text, at });
    } else if (r.type === "assistant") {
      parts.forEach((p, i) => {
        const id = `${r.uuid}:${i}`;
        if (p.thought && typeof p.text === "string" && p.text) items.push({ type: "thinking", id, text: p.text, at });
        else if (isText(p)) items.push({ type: "assistant", id, text: p.text, at });
        else if (isObj(p.functionCall)) {
          const name = str(p.functionCall.name) ?? "tool";
          const args = isObj(p.functionCall.args) ? p.functionCall.args : {};
          const { title, kind } = describeTool(name, args);
          const callId = str(p.functionCall.id) ?? id;
          tools.set(callId, items.length);
          items.push({ type: "tool", id: callId, name, title, kind, input: args, status: "done", at });
        }
      });
    } else if (r.type === "tool_result") {
      const result = isObj(r.toolCallResult) ? r.toolCallResult : {};
      for (const p of parts) {
        const res = isObj(p.functionResponse) ? p.functionResponse : undefined;
        if (!res) continue;
        const idx = tools.get(str(res.id) ?? str(result.callId) ?? "");
        const tool = idx === undefined ? undefined : (items[idx] as Extract<TranscriptItem, { type: "tool" }>);
        if (!tool) continue;
        const response = isObj(res.response) ? res.response : undefined;
        const out = response?.error ?? response?.output ?? res.response;
        tool.output = typeof out === "string" ? out : toolOutputText(out);
        tool.status = TOOL_STATUS.get(str(result.status) ?? "") ?? (response?.error ? "error" : "done");
      }
    }
  }
  return items;
}
