import fsp from "node:fs/promises";
import path from "node:path";

import type { TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { addCompaction, CODEX_COMPACTED } from "../compaction.js";
import { cleanTitle, listDir, parseJson, readHeadLines, readTailLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";

/**
 * Kimi Code keeps each session in <KIMI_CODE_HOME>/sessions/wd_<dir>_<hash>/session_<uuid>/:
 * state.json (cwd, title, archived, timestamps, and an agents map in which subagents name their
 * parentAgentId) and one event log per agent at agents/<agentId>/wire.jsonl. Older sessions keep
 * state in session-meta/state.json and the main log at the session root.
 */

const STATE_MAX = 256 * 1024;
const HEAD = 64 * 1024;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** Kimi's own order: state.json, then the legacy session-meta/state.json. */
const statePaths = (sessionDir: string) => [path.join(sessionDir, "state.json"), path.join(sessionDir, "session-meta", "state.json")];

async function readState(sessionDir: string): Promise<Record<string, any> | null> {
  for (const file of statePaths(sessionDir)) {
    const state = await readStateFile(file);
    if (state) return state;
  }
  return null;
}

async function readStateFile(file: string): Promise<Record<string, any> | null> {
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

const SKILL_PART = "skill activation";
/** Hook output Kimi adds to a prompt before recording it. */
const isHookPart = (p: unknown) => isObj(p) && p.type === "text" && isObj(p.meta) && p.meta.source === "user prompt submit hook";
const isSkillPart = (p: unknown) => isObj(p) && p.type === "text" && isObj(p.meta) && p.meta.source === SKILL_PART;

/** Drop skill bodies bundled into a typed prompt (Kimi's stripBundledSkillBlocks). */
function withoutBundledSkills(input: unknown, origin: any): unknown[] {
  const parts = Array.isArray(input) ? input : [];
  const bundled = isObj(origin) && origin.kind === "user" && Array.isArray(origin.skillActivations) ? origin.skillActivations.length : 0;
  if (parts.some(isSkillPart)) return parts.filter((p) => !isSkillPart(p));
  if (!bundled) return parts;
  // Older records carry no part markers: the first unmarked text parts are the skill bodies.
  let left = bundled;
  return parts.filter((p) => !(left > 0 && isObj(p) && p.type === "text" && (p.meta as any)?.source === undefined && left--));
}

/** Input the user gave: a typed prompt, or a slash command they ran (Kimi's undo-anchor rule). */
function userOrigin(origin: unknown): boolean {
  if (origin === undefined) return true;
  if (!isObj(origin)) return false;
  return origin.kind === "user" || ((origin.kind === "skill_activation" || origin.kind === "plugin_command") && origin.trigger === "user-slash");
}

/** Kimi's undo-anchor rule (projectTurnUndo): continuations and empty legacy prompts don't count. */
function isAnchor(r: any): boolean {
  if (!userOrigin(r.origin)) return false;
  if (r.type === "turn.steer") return true;
  if (r.trigger === "continue") return false;
  return !(r.trigger === undefined && typeof r.promptId !== "string" && (!Array.isArray(r.input) || r.input.length === 0));
}

/**
 * A slash command as the user typed it: its first input part holds the expanded skill or command
 * body, and anything after it is the caller's own text (Kimi's userSlashSkillPromptText).
 */
function slashText(r: any): string {
  const origin = r.origin;
  if (!isObj(origin) || origin.trigger !== "user-slash") return "";
  const skill = origin.kind === "skill_activation" ? str(origin.skillName) : undefined;
  const plugin = origin.kind === "plugin_command" && str(origin.commandName) ? [str(origin.pluginId), origin.commandName].filter(Boolean).join(":") : undefined;
  const name = skill ? (origin.skillSource === "builtin" ? skill : `skill:${skill}`) : plugin;
  if (!name) return "";
  const args = (str(origin.skillArgs) ?? str(origin.commandArgs) ?? "").trim();
  const command = args ? `/${name} ${args}` : `/${name}`;
  // A plugin command's input is only its expanded body.
  if (plugin) return command;
  const parts = (Array.isArray(r.input) ? r.input : []).filter((p: unknown) => !isHookPart(p));
  const caller = textOf(isObj(parts[0]) && parts[0].type === "text" ? parts.slice(1) : parts).trim();
  if (!caller) return command;
  return caller.startsWith("/") ? caller : `${command} ${caller}`;
}

/** A prompt or steering message the user gave (main agent), or the task a subagent was given. */
function promptText(r: any, subagent: boolean): string {
  if (!isObj(r) || (r.type !== "turn.prompt" && r.type !== "turn.steer")) return "";
  if (subagent) {
    // Subagent tasks open with a generated git-context block (self-closing, or paired in a repository).
    return textOf(r.input).replace(/^\s*(?:<git-context\b[^>]*\/>|<git-context\b[^>]*>[\s\S]*?<\/git-context>)\s*/, "");
  }
  if (!userOrigin(r.origin)) return "";
  const input = (Array.isArray(r.input) ? r.input : []).filter((p) => !isHookPart(p));
  return slashText(r) || textOf(withoutBundledSkills(input, r.origin));
}

function layout(file: string) {
  const dir = path.dirname(file);
  // agents/<id>/wire.jsonl, or a legacy session's root wire.jsonl (its main agent).
  if (path.basename(path.dirname(dir)) === "agents") return { agent: path.basename(dir), sessionDir: path.dirname(path.dirname(dir)) };
  return { agent: "main", sessionDir: dir };
}

export const kimiHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    for (const wd of await listDir(root)) {
      if (!wd.isDirectory()) continue;
      for (const s of await listDir(path.join(root, wd.name))) {
        if (!s.isDirectory() || !s.name.startsWith("session_")) continue;
        const sdir = path.join(root, wd.name, s.name);
        const sidecars = statePaths(sdir);
        const agents = (await listDir(path.join(sdir, "agents"))).filter((a) => a.isDirectory());
        for (const a of agents) out.push({ path: path.join(sdir, "agents", a.name, "wire.jsonl"), sidecars });
        if (!agents.some((a) => a.name === "main")) {
          const legacy = (await listDir(sdir)).some((f) => f.isFile() && f.name === "wire.jsonl");
          if (legacy) out.push({ path: path.join(sdir, "wire.jsonl"), sidecars });
        }
      }
    }
    return out;
  },

  async summarize({ path: file }, agentId): Promise<HistoryEntry | null> {
    const stat = await fsp.stat(file);
    const { agent, sessionDir } = layout(file);
    const state = (await readState(sessionDir)) ?? {};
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
    const text = await fsp.readFile(entry.path, "utf8");
    const records: any[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      // Every record keeps its place: agent.switched edges address records by line.
      const r = parseJson(line);
      records.push(isObj(r) ? r : {});
    }
    return kimiItems(records, layout(entry.path).agent !== "main");
  },
};

interface Edge {
  line: number;
  branch: string;
  base: { branch: string; line: number };
  legacyUndoLine?: number;
}

/**
 * The records of the active branch, as Kimi's own reader projects them: each agent.switched edge
 * opens a branch that continues its base branch up to base.line (inclusive). Lines count from 1.
 * Returns null when the edges are inconsistent, so the caller can fall back to the whole log.
 */
function activeChain(records: any[]): { chain: { r: any; line: number }[]; paired: Set<number> } | null {
  const edges: Edge[] = [];
  records.forEach((r, i) => {
    if (r.type !== "agent.switched" || typeof r.branch !== "string" || !isObj(r.base)) return;
    if (typeof r.base.branch !== "string" || typeof r.base.line !== "number") return;
    edges.push({ line: i + 1, branch: r.branch, base: { branch: r.base.branch, line: r.base.line }, legacyUndoLine: typeof r.legacyUndoLine === "number" ? r.legacyUndoLine : undefined });
  });
  const paired = new Set(edges.flatMap((e) => (e.legacyUndoLine === undefined ? [] : [e.legacyUndoLine])));
  const segments = new Map<string, { edge?: Edge; toLine: number }>();
  let branch = "main";
  let opening: Edge | undefined;
  for (const edge of edges) {
    segments.set(branch, { edge: opening, toLine: edge.line });
    branch = edge.branch;
    opening = edge;
  }
  segments.set(branch, { edge: opening, toLine: Math.max(records.length, opening ? opening.line : 0) });
  const lines: number[] = [];
  const visited = new Set<string>();
  const walk = (b: string, upto?: number): boolean => {
    const seg = segments.get(b);
    if (!seg || visited.has(b)) return false;
    visited.add(b);
    if (seg.edge && !walk(seg.edge.base.branch, seg.edge.base.line)) return false;
    const floor = seg.edge ? seg.edge.line + 1 : 1;
    const ceil = Math.min(upto ?? seg.toLine, records.length);
    for (let line = floor; line <= ceil; line++) if (records[line - 1].type !== "agent.switched") lines.push(line);
    return true;
  };
  if (!walk(branch)) return null;
  return { chain: lines.map((line) => ({ r: records[line - 1], line })), paired };
}

function outputText(out: unknown): string {
  if (typeof out === "string") return out;
  try {
    return toolOutputText(out);
  } catch {
    return "";
  }
}

/** A compaction's summary: its display text, else what the model sees, else a legacy summary message. */
function kimiSummary(r: any): string | undefined {
  if (str(r.summary)) return r.summary;
  if (str(r.contextSummary)) return r.contextSummary;
  const c = isObj(r.summary) ? r.summary.content : undefined;
  const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => isObj(b) && b.type === "text" && str(b.text)).map((b: any) => b.text).join("\n") : "";
  return t || undefined;
}

/** Transcript items from one agent's wire.jsonl, following the active branch. */
export function kimiItems(records: any[], subagent = false): TranscriptItem[] {
  const projected = activeChain(records) ?? { chain: records.map((r, i) => ({ r, line: i + 1 })), paired: new Set<number>() };
  const items: TranscriptItem[] = [];
  // Item index where each undoable turn starts (Kimi's undo anchors, reset at clear and compaction).
  let anchors: number[] = [];
  const tools = new Map<string, number>();
  for (const { r, line } of projected.chain) {
    const at = num(r.time);
    if (r.type === "turn.prompt" || r.type === "turn.steer") {
      if (isAnchor(r)) anchors.push(items.length);
      const text = promptText(r, subagent);
      if (text) items.push({ type: "user", id: str(r.promptId) ?? str(r.messageId) ?? `turn:${line}`, text, at });
    } else if (r.type === "context.clear" || r.type === "context.apply_compaction") {
      anchors = [];
      if (r.type === "context.apply_compaction") addCompaction(items, { id: `compact:${line}`, text: CODEX_COMPACTED, at, summary: kimiSummary(r) });
    } else if (r.type === "context.undo") {
      // A switch's paired legacy undo is already applied by the branch projection.
      if (projected.paired.has(line)) continue;
      const count = r.count;
      if (!Number.isSafeInteger(count) || count <= 0 || count > anchors.length) continue;
      const cut = anchors[anchors.length - count]!;
      anchors = anchors.slice(0, anchors.length - count);
      items.length = cut;
      for (const [id, idx] of tools) if (idx >= cut) tools.delete(id);
    } else if (r.type === "context.append_loop_event" && isObj(r.event)) {
      const e = r.event;
      if (e.type === "content.part" && isObj(e.part)) {
        const id = str(e.uuid) ?? `part:${line}`;
        if (e.part.type === "think" && str(e.part.think)) items.push({ type: "thinking", id, text: e.part.think, at });
        else if (e.part.type === "text" && str(e.part.text)) items.push({ type: "assistant", id, text: e.part.text, at });
      } else if (e.type === "tool.call") {
        const name = str(e.name) ?? "tool";
        const args = isObj(e.args) ? e.args : {};
        const { title, kind } = describeTool(name, args);
        const id = str(e.toolCallId) ?? str(e.uuid) ?? `tool:${line}`;
        tools.set(id, items.length);
        items.push({ type: "tool", id, name, title, kind, input: args, status: "done", at });
      } else if (e.type === "tool.result") {
        const idx = tools.get(str(e.toolCallId) ?? "");
        const tool = idx === undefined ? undefined : (items[idx] as Extract<TranscriptItem, { type: "tool" }>);
        if (!tool) continue;
        const res = isObj(e.result) ? e.result : {};
        tool.output = outputText(res.output ?? res.error ?? e.result);
        tool.status = res.isError === true ? "error" : "done";
      }
    }
  }
  return items;
}
