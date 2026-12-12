/** How tool calls read in the transcript: spawn cards and structured values instead of raw JSON. */

import { isSessionId, type TranscriptItem } from "@somnio/protocol";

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

/**
 * Whether a call is to one of Somnio's own MCP tools (server "somnio"), whatever the vendor:
 * `mcp__somnio__read_session`, `somnio/read_session`, `somnio.read_session`, `somnio · read_session`.
 * Other servers' tools (another vendor's, Playwright, ...) never count, whatever their fields are called.
 */
export function isSomnioTool(item: Pick<ToolItem, "name" | "title">): boolean {
  const named = (s: string | undefined) => !!s && /^(mcp__somnio__|somnio\s*(·|\/|\.)\s*)[\w-]+$/i.test(s.trim());
  return named(item.name) || named(item.title);
}

/** Fields of Somnio's session tools that hold a session id (an `id` counts beside an `agent`). */
export function isSessionField(key: string, fields: [string, unknown][]): boolean {
  if (/^(session_id|nested_under|nestedUnder|parent_session|lead|you|from_session)$/.test(key)) return true;
  return key === "id" && fields.some(([k]) => k === "agent" || k === "agentName");
}

/** The session a field of Somnio's tools links to: only a real id, never an alias such as "parent" or "self". */
export function sessionLinkOf(key: string, value: unknown, fields: [string, unknown][]): string | undefined {
  return typeof value === "string" && isSessionId(value) && isSessionField(key, fields) ? value : undefined;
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
      // The row's label already reads the description.
      if (typeof i.description === "string") delete i.description;
    }
  }
  return { command, rest: Object.keys(i).length ? i : undefined };
}

// ---------------------------------------------------------------------------
// One-line labels, the way Claude's apps show tool calls: "Edited model-steering.md",
// "Read 3 files, edited a file, ran a command".
// ---------------------------------------------------------------------------

/** A row's label: a muted verb phrase and, where it names one, a brighter target (a file name). */
export interface Label {
  verb: string;
  target?: string;
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const oneLine = (s: string, max = 120) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

/** Files a call reads or writes, from its input or its diffs. */
export function callFiles(item: ToolItem): string[] {
  const i = obj(item.input);
  const named = [i.file_path, i.path, i.filePath, i.notebook_path, i.absolute_path].find((v): v is string => typeof v === "string" && !!v);
  const fromDiff = (item.diff ?? []).map((d) => d.path).filter(Boolean);
  const list = Array.isArray(i.paths) ? i.paths.filter((p): p is string => typeof p === "string") : [];
  return [...new Set([...(named ? [named] : []), ...fromDiff, ...list])];
}

/** An edit that writes a new file: a Write/create tool, or every diff without old text. */
function creates(item: ToolItem): boolean {
  if (/^(write|write_file|create_file|create)$/i.test(toolBaseName(item))) return true;
  return !!item.diff?.length && item.diff.every((d) => d.oldText == null || d.oldText === "");
}

type Act = "read" | "edit" | "create" | "command" | "search" | "fetch" | "web" | "agent" | "plan" | "tool";

function actOf(item: ToolItem): Act {
  const n = toolBaseName(item);
  switch (item.kind) {
    case "read":
      return "read";
    case "edit":
    case "delete":
    case "move":
      return creates(item) ? "create" : "edit";
    case "execute":
      return "command";
    case "search":
      return "search";
    case "fetch":
      return /search/.test(n) ? "web" : "fetch";
    case "agent":
      return "agent";
    case "think":
    case "switch_mode":
      return "plan";
    default:
      return "tool";
  }
}

/** The label of one call inside a group (or on its own, before any summary). */
export function callLabel(item: ToolItem, cwd?: string): Label {
  const i = obj(item.input);
  const files = callFiles(item);
  const file = files.length === 1 ? baseName(files[0]!) : undefined;
  const many = files.length > 1 ? `${files.length} files` : undefined;
  const desc = str(i.description);
  switch (actOf(item)) {
    case "read":
      return file ? { verb: "Read", target: file } : many ? { verb: `Read ${many}` } : { verb: "Read a file" };
    case "create":
      return file ? { verb: "Created", target: file } : { verb: many ? `Created ${many}` : "Created a file" };
    case "edit":
      return file ? { verb: item.kind === "delete" ? "Deleted" : item.kind === "move" ? "Moved" : "Edited", target: file } : { verb: many ? `Edited ${many}` : "Edited files" };
    case "command": {
      // Claude's and Gemini's shell tools carry a description the model wrote for the user.
      if (desc) return { verb: oneLine(desc) };
      const c = i.command ?? i.cmd;
      const cmd = Array.isArray(c) ? c.join(" ") : str(c) ?? item.title;
      return { verb: "Ran", target: oneLine(cwd ? cmd.split(cwd + "/").join("") : cmd, 90) };
    }
    case "search": {
      const pattern = str(i.pattern) ?? str(i.query) ?? str(i.glob);
      if (/^(ls|list_directory|list_dir)$/.test(toolBaseName(item))) return { verb: "Listed", target: baseName(str(i.path) ?? str(i.dir_path) ?? ".") };
      if (/glob|find/.test(toolBaseName(item))) return pattern ? { verb: "Found files", target: oneLine(pattern, 80) } : { verb: "Found files" };
      return pattern ? { verb: "Searched for", target: oneLine(pattern, 80) } : { verb: desc ? oneLine(desc) : "Searched the code" };
    }
    case "web": {
      const q = str(i.query);
      return q ? { verb: "Searched the web for", target: oneLine(q, 80) } : { verb: "Searched the web" };
    }
    case "fetch": {
      const url = str(i.url);
      let host: string | undefined;
      try {
        host = url ? new URL(url).host : undefined;
      } catch {
        host = url;
      }
      return host ? { verb: "Fetched", target: host } : { verb: "Fetched a page" };
    }
    case "agent": {
      const title = str(i.description) ?? str(i.title) ?? str(i.name);
      return title ? { verb: oneLine(title) } : { verb: "Ran an agent" };
    }
    case "plan":
      return { verb: /todo|plan/i.test(toolBaseName(item)) ? "Updated the plan" : oneLine(item.title) };
    default: {
      const mcp = mcpTitle(item.title);
      return { verb: mcp ? mcp.tool : desc ? oneLine(desc) : toolPhrase(toolBaseName(item) || item.title) };
    }
  }
}

/** A thinking block as a row: its first line (summarized thinking opens with a short heading). */
export function thinkingLabel(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return oneLine(line.replace(/^#+\s*/, "").replace(/\*\*|__/g, ""), 110) || "Thought";
}

const count = (n: number, one: string, many: string) => (n === 1 ? one : many.replace("#", String(n)));

const PHRASES: Record<Act, [string, string]> = {
  read: ["read a file", "read # files"],
  edit: ["edited a file", "edited # files"],
  create: ["created a file", "created # files"],
  command: ["ran a command", "ran # commands"],
  search: ["searched the code", "ran # searches"],
  fetch: ["fetched a page", "fetched # pages"],
  web: ["searched the web", "searched the web # times"],
  agent: ["ran an agent", "ran # agents"],
  plan: ["updated the plan", "updated the plan"],
  tool: ["used a tool", "used # tools"],
};

type Row = TranscriptItem;

/**
 * A group's header: "Read 3 files, edited a file, ran a command", in the order each kind first
 * appears. A group that only reads and writes one file names it: "Read and edited roster.md".
 * Thinking, notices and other rows count only when nothing else is there.
 */
export function groupLabel(items: Row[]): Label {
  const tools = items.filter((t): t is ToolItem => t.type === "tool");
  const acts: Act[] = [];
  const files = new Map<Act, Set<string>>();
  const calls = new Map<Act, number>();
  const toolNames = new Set<string>();
  for (const t of tools) {
    const a = actOf(t);
    if (!acts.includes(a)) acts.push(a);
    calls.set(a, (calls.get(a) ?? 0) + 1);
    const set = files.get(a) ?? new Set<string>();
    for (const f of callFiles(t)) set.add(f);
    files.set(a, set);
    if (a === "tool") toolNames.add(toolBaseName(t));
  }
  const fileActs = acts.filter((a) => a === "read" || a === "edit" || a === "create");
  const allFiles = new Set(fileActs.flatMap((a) => [...(files.get(a) ?? [])]));
  if (tools.length && fileActs.length === acts.length && allFiles.size === 1) {
    const verbs = fileActs.map((a) => (a === "read" ? "read" : a === "edit" ? "edited" : "created"));
    const v = verbs.length > 1 ? `${verbs.slice(0, -1).join(", ")} and ${verbs[verbs.length - 1]}` : verbs[0]!;
    return { verb: v.charAt(0).toUpperCase() + v.slice(1), target: baseName([...allFiles][0]!) };
  }
  const parts = acts.map((a) => {
    const fileCount = files.get(a)?.size ?? 0;
    const n = a === "read" || a === "edit" || a === "create" ? fileCount || calls.get(a)! : a === "tool" ? toolNames.size : calls.get(a)!;
    if (a === "tool" && toolNames.size === 1) {
      const t = tools.find((x) => actOf(x) === "tool")!;
      return `used ${(mcpTitle(t.title)?.tool ?? toolPhrase(toolBaseName(t))).toLowerCase()}`;
    }
    return count(n, ...PHRASES[a]);
  });
  if (!parts.length) {
    const peers = items.filter((t) => t.type === "user" && t.from).length;
    const answered = items.filter((t) => t.type === "permission" || t.type === "question").length;
    if (peers) parts.push(count(peers, "got a message", "got # messages"));
    if (answered) parts.push(count(answered, "answered a prompt", "answered # prompts"));
    if (!parts.length) parts.push(items.some((t) => t.type === "thinking") ? "thought" : "worked");
  }
  const text = parts.join(", ");
  return { verb: text.charAt(0).toUpperCase() + text.slice(1) };
}

/** Labels from the agent's CLI or a helper model for a group's calls, in order, each once. */
export function groupSummary(items: Row[]): string | undefined {
  const tools = items.filter((t): t is ToolItem => t.type === "tool");
  if (!tools.length || tools.some((t) => !t.summary)) return undefined;
  const seen = [...new Set(tools.map((t) => t.summary!))];
  return seen.map((s, k) => (k && /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s)).join(", ");
}
