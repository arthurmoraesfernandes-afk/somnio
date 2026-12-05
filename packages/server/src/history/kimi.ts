import fsp from "node:fs/promises";
import path from "node:path";

import type { TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { cleanTitle, listDir, parseJson, readHeadLines, readJsonl, readTailLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";

/**
 * Kimi Code keeps each session in <KIMI_CODE_HOME>/sessions/wd_<dir>_<hash>/session_<uuid>/:
 * state.json (cwd, title, archived, timestamps, and an agents map in which subagents name their
 * parentAgentId) and one event log per agent at agents/<agentId>/wire.jsonl.
 */

const STATE_MAX = 256 * 1024;
const HEAD = 64 * 1024;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

async function readState(file: string): Promise<Record<string, any> | null> {
  try {
    const fh = await fsp.open(file, "r");
    try {
      const buf = Buffer.alloc(STATE_MAX);
      const { bytesRead } = await fh.read(buf, 0, STATE_MAX, 0);
      const state = JSON.parse(buf.subarray(0, bytesRead).toString("utf8"));
      return isObj(state) ? state : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

const textOf = (input: unknown): string =>
  (Array.isArray(input) ? input : [])
    .filter((p) => isObj(p) && p.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("\n");

/** A prompt the user typed (main agent), or the task a subagent was given. */
function promptText(r: any, subagent: boolean): string {
  if (!isObj(r) || r.type !== "turn.prompt") return "";
  if (!subagent && r.origin?.kind !== "user") return "";
  // Subagent tasks open with a generated <git-context .../> block.
  return textOf(r.input).replace(/^\s*<git-context\b[^>]*\/>\s*/, "");
}

function layout(file: string) {
  const agentDir = path.dirname(file);
  const sessionDir = path.dirname(path.dirname(agentDir));
  return { agent: path.basename(agentDir), sessionDir, statePath: path.join(sessionDir, "state.json") };
}

export const kimiHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    for (const wd of await listDir(root)) {
      if (!wd.isDirectory()) continue;
      for (const s of await listDir(path.join(root, wd.name))) {
        if (!s.isDirectory() || !s.name.startsWith("session_")) continue;
        const sdir = path.join(root, wd.name, s.name);
        for (const a of await listDir(path.join(sdir, "agents"))) {
          if (a.isDirectory()) out.push({ path: path.join(sdir, "agents", a.name, "wire.jsonl"), sidecars: [path.join(sdir, "state.json")] });
        }
      }
    }
    return out;
  },

  async summarize({ path: file }, agentId): Promise<HistoryEntry | null> {
    const stat = await fsp.stat(file);
    const { agent, sessionDir, statePath } = layout(file);
    const state = (await readState(statePath)) ?? {};
    if (state.archived === true) return null;
    const session = str(state.id) ?? path.basename(sessionDir);
    const info = isObj(state.agents) && isObj(state.agents[agent]) ? state.agents[agent] : {};
    const sub = agent !== "main" && (info.type === "sub" || info.type === undefined);
    if (agent !== "main" && !sub) return null;
    const head = (await readHeadLines(file, HEAD)).map(parseJson).filter(isObj);
    const tail = (await readTailLines(file, stat.size, 32 * 1024)).map(parseJson).filter(isObj);
    const prompt = head.map((r) => promptText(r, sub)).find(Boolean) ?? "";
    const parent = str(info.parentAgentId) ?? str(info.labels?.parentAgentId);
    const lastModel = (rs: any[]) => str([...rs].reverse().find((r) => r.type === "turn.ended" && str(r.replyModel?.model))?.replyModel?.model);
    const lastTime = (rs: any[]) => [...rs].reverse().map((r) => num(r.time)).find(Boolean);
    return {
      id: sub ? `h:${agentId}:${session}:${agent}` : `h:${agentId}:${session}`,
      agentId,
      nativeId: sub ? agent : session,
      title: cleanTitle((sub ? "" : str(state.title)) || prompt || (sub ? str(info.labels?.profileName) : "") || "") || "Untitled",
      cwd: str(state.cwd) ?? "",
      origin: "cli",
      originDetail: "kimi",
      kind: sub ? "subagent" : "top",
      parentId: sub ? (parent && parent !== "main" ? `h:${agentId}:${session}:${parent}` : `h:${agentId}:${session}`) : undefined,
      createdAt: (sub ? num(head.find((r) => r.type === "metadata")?.created_at) : num(state.createdAt)) ?? stat.birthtimeMs,
      updatedAt: lastTime(tail) ?? (stat.size <= HEAD ? lastTime(head) : undefined) ?? (sub ? undefined : num(state.updatedAt)) ?? stat.mtimeMs,
      model: lastModel(tail) ?? lastModel(head),
      path: file,
    };
  },

  async load(entry) {
    const records: any[] = [];
    for await (const r of readJsonl(entry.path)) if (isObj(r)) records.push(r);
    return kimiItems(records, layout(entry.path).agent !== "main");
  },
};

/** Transcript items from one agent's wire.jsonl. context.undo drops the last `count` turns. */
export function kimiItems(records: any[], subagent = false): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const turnStarts: number[] = [];
  const tools = new Map<string, number>();
  for (const r of records) {
    const at = num(r.time);
    if (r.type === "turn.prompt") {
      const text = promptText(r, subagent);
      if (!text) continue;
      turnStarts.push(items.length);
      items.push({ type: "user", id: str(r.promptId) ?? `turn:${items.length}`, text, at });
    } else if (r.type === "context.undo") {
      const count = typeof r.count === "number" && r.count > 0 ? Math.floor(r.count) : 0;
      if (!count || !turnStarts.length) continue;
      const cut = turnStarts[Math.max(0, turnStarts.length - count)]!;
      turnStarts.length = Math.max(0, turnStarts.length - count);
      items.length = cut;
      for (const [id, idx] of tools) if (idx >= cut) tools.delete(id);
    } else if (r.type === "context.append_loop_event" && isObj(r.event)) {
      const e = r.event;
      if (e.type === "content.part" && isObj(e.part)) {
        const id = str(e.uuid) ?? `part:${items.length}`;
        if (e.part.type === "think" && str(e.part.think)) items.push({ type: "thinking", id, text: e.part.think, at });
        else if (e.part.type === "text" && str(e.part.text)) items.push({ type: "assistant", id, text: e.part.text, at });
      } else if (e.type === "tool.call") {
        const name = str(e.name) ?? "tool";
        const args = isObj(e.args) ? e.args : {};
        const { title, kind } = describeTool(name, args);
        const id = str(e.toolCallId) ?? str(e.uuid) ?? `tool:${items.length}`;
        tools.set(id, items.length);
        items.push({ type: "tool", id, name, title, kind, input: args, status: "done", at });
      } else if (e.type === "tool.result") {
        const idx = tools.get(str(e.toolCallId) ?? "");
        const tool = idx === undefined ? undefined : (items[idx] as Extract<TranscriptItem, { type: "tool" }>);
        if (!tool) continue;
        const res = isObj(e.result) ? e.result : {};
        const out = res.output ?? res.error ?? e.result;
        tool.output = typeof out === "string" ? out : toolOutputText(out);
        tool.status = res.isError === true ? "error" : "done";
      }
    }
  }
  return items;
}
