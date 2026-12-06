/** How tool calls read in the transcript: spawn cards and structured values instead of raw JSON. */

import type { TranscriptItem } from "@somnio/protocol";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** A session or subagent a tool call started, as its card shows it. */
export interface Spawn {
  /** "session": Somnio's start_session (any vendor); "subagent": a vendor's own Task/Agent tool. */
  kind: "session" | "subagent";
  title?: string;
  /** Agent id (start_session) or the subagent type the vendor names. */
  agent?: string;
  model?: string;
  effort?: string;
  mode?: string;
  worktree?: boolean;
  /** Background the parent gave beyond the task. */
  context?: string;
  prompt?: string;
  /** The started session, where known. */
  childId?: string;
}

/** The tool part of an MCP name or title: `mcp__somnio__start_session`, `somnio · start_session`, `somnio/start_session`. */
export function toolBaseName(item: Pick<ToolItem, "name" | "title">): string {
  const pick = (s: string) => s.split(/__|·|\/|\./).pop()!.trim().toLowerCase();
  return pick(item.name || item.title || "");
}

/** Parses JSON a tool returned as text; anything else is undefined. */
export function parseJson(text: string | undefined): unknown {
  const t = text?.trim();
  if (!t || !/^[[{]/.test(t)) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

export function spawnOf(item: ToolItem): Spawn | null {
  // Codex names each collaboration step (agent.spawnAgent, agent.sendInput, agent.wait, agent.closeAgent): only a spawn starts one.
  if (/^agent\./.test(item.name) && !/spawn/i.test(item.name)) return null;
  const i = obj(item.input);
  // The title counts only as a whole tool name ("somnio · start_session"), never as prompt text.
  if (toolBaseName(item) === "start_session" || /(^|·\s*|\/|__)start_session$/.test(item.title.trim())) {
    if (!str(i.agent) && !str(i.prompt)) return null;
    const out = obj(parseJson(item.output));
    return {
      kind: "session",
      title: str(i.title) ?? str(out.title),
      agent: str(out.agent) ?? str(i.agent),
      model: str(i.model),
      effort: str(i.effort),
      mode: str(i.mode),
      worktree: i.worktree === true || i.worktree === "true",
      context: str(i.background),
      prompt: str(i.prompt),
      childId: str(out.session_id),
    };
  }
  if (item.kind !== "agent") return null;
  return {
    kind: "subagent",
    title: str(i.description) ?? str(i.title) ?? str(i.name),
    agent: str(i.subagent_type) ?? str(i.agent_type) ?? str(i.agent),
    model: str(i.model),
    effort: str(i.effort) ?? str(i.reasoning_effort),
    context: str(i.context) ?? str(i.background),
    prompt: str(i.prompt) ?? str(i.task) ?? str(i.message) ?? str(i.objective) ?? str(i.query),
    childId: item.childSessionId,
  };
}

/** `snake_case`, `camelCase` and `kebab-case` as words: "session id", "default model". */
export function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words || key;
}

/** A tool name as a phrase: `list_agents` reads "List agents". */
export function toolPhrase(name: string): string {
  const h = humanize(name);
  return h.charAt(0).toUpperCase() + h.slice(1);
}

/** An MCP title (`server · tool`) split for display; other titles are left alone. */
export function mcpTitle(title: string): { server: string; tool: string } | null {
  const m = /^([^\s·]+) · ([\w.-]+)$/.exec(title);
  return m ? { server: m[1]!, tool: toolPhrase(m[2]!) } : null;
}

export type Shape =
  | { kind: "empty" }
  | { kind: "bool"; value: boolean }
  | { kind: "text"; value: string; long: boolean }
  | { kind: "list"; values: Shape[] }
  | { kind: "table"; columns: string[]; rows: unknown[][] }
  | { kind: "fields"; fields: [string, Shape][] };

const primitive = (v: unknown) => v == null || ["string", "number", "boolean"].includes(typeof v);
const MAX_COLUMNS = 7;
const MAX_ROWS = 200;
const MAX_DEPTH = 5;

/** How a value reads: text, a list, a table (a list of flat records sharing their keys) or fields. */
export function shapeOf(value: unknown, depth = 0): Shape {
  if (value == null || value === "") return { kind: "empty" };
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "number") return { kind: "text", value: String(value), long: false };
  if (typeof value === "string") {
    // JSON inside a string (a tool result passed through) reads as the value it holds.
    const inner = depth < MAX_DEPTH ? parseJson(value) : undefined;
    if (inner !== undefined) return shapeOf(inner, depth + 1);
    return { kind: "text", value, long: value.length > 80 || value.includes("\n") };
  }
  if (depth >= MAX_DEPTH) return { kind: "text", value: JSON.stringify(value), long: true };
  if (Array.isArray(value)) {
    if (!value.length) return { kind: "empty" };
    const records = value.every((v) => v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(primitive));
    if (records) {
      const columns = [...new Set(value.flatMap((v) => Object.keys(v as object)))];
      if (columns.length <= MAX_COLUMNS)
        return { kind: "table", columns, rows: value.slice(0, MAX_ROWS).map((v) => columns.map((c) => (v as Record<string, unknown>)[c])) };
    }
    return { kind: "list", values: value.slice(0, MAX_ROWS).map((v) => shapeOf(v, depth + 1)) };
  }
  if (typeof value === "object") {
    const fields = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, shapeOf(v, depth + 1)] as [string, Shape]);
    return fields.length ? { kind: "fields", fields } : { kind: "empty" };
  }
  return { kind: "text", value: String(value), long: false };
}

/** Input keys a tool row already shows in its own way (its title, its diff), left out of its fields. */
const SHOWN_ELSEWHERE = new Set(["old_string", "new_string", "content", "edits", "file_path", "path", "filePath", "absolute_path"]);

const PATH_KEYS = ["file_path", "path", "filePath", "absolute_path"];
/** Built-in tool flags whose false is the default anyway. */
const OFF_BY_DEFAULT = ["replace_all", "run_in_background"];

/** Whether a title shows this file as a whole path segment ("Read src/a.ts" for /p/src/a.ts, not for /p/sa.ts). */
function namesFile(title: string, file: string): boolean {
  const base = file.split(/[\\/]/).pop();
  if (!base) return false;
  const at = title.lastIndexOf(base);
  return at >= 0 && at + base.length === title.trimEnd().length && (at === 0 || /[\s\\/]/.test(title[at - 1]!));
}

/** A tool's input for display: a shell command, or the arguments as fields. */
export function inputView(item: ToolItem, hasDiff: boolean): { command?: string; rest: unknown } {
  const input = item.input;
  // A patch's changes are its diffs.
  if (hasDiff && Array.isArray(input)) return { rest: undefined };
  if (input == null || typeof input !== "object" || Array.isArray(input)) return { rest: input };
  const i = { ...(input as Record<string, unknown>) };
  if (hasDiff) for (const k of SHOWN_ELSEWHERE) delete i[k];
  // A path the row's title already names ("Read src/a.ts"), and built-in flags left off, add nothing.
  for (const k of PATH_KEYS) {
    const v = i[k];
    if (typeof v === "string" && v && namesFile(item.title, v)) delete i[k];
  }
  if (item.kind === "edit" || item.kind === "execute") for (const k of OFF_BY_DEFAULT) if (i[k] === false) delete i[k];
  let command: string | undefined;
  if (item.kind === "execute") {
    const c = i.command ?? i.cmd;
    command = Array.isArray(c) ? c.join(" ") : str(c);
    if (command !== undefined) {
      delete i.command;
      delete i.cmd;
    }
  }
  return { command, rest: Object.keys(i).length ? i : undefined };
}
