import type { PlanEntry, TranscriptItem } from "./index";

/** One row of a session's task list; id is the agent's own task id where it keeps one. */
export interface TaskEntry extends PlanEntry {
  id?: string;
}

/** A session's task list (its agent's plan, todos or tasks) and its goal (`/goal`), when it has them. */
export interface SessionTasks {
  entries: TaskEntry[];
  goal?: string;
}

/**
 * Tools that write a whole todo list or plan, by normalised name (lowercase, letters and digits only,
 * any MCP server prefix dropped): Claude Code's TodoWrite, Codex's update_plan, Gemini's write_todos,
 * Qwen's and Cursor's todo_write, OpenCode's todowrite, Kimi's SetTodoList, Copilot's update_todo...
 */
const LIST_TOOLS = new Set(["todowrite", "writetodos", "todoswrite", "updateplan", "updatetodo", "updatetodos", "updatetodolist", "settodolist", "settodos", "todolistwrite", "managetodolist", "todolist", "todos", "todo"]);
const LIST_KEYS = ["todos", "plan", "items", "tasks", "todoList", "todo_list", "steps", "entries", "list"];
const TEXT_KEYS = ["content", "text", "description", "step", "title", "task", "subject", "name"];
const DONE = new Set(["completed", "complete", "done", "finished", "success", "succeeded", "checked"]);
const ACTIVE = new Set(["inprogress", "active", "running", "doing", "started", "working", "current"]);
const GONE = new Set(["deleted", "removed", "cancelled", "canceled"]);

function toolKey(name: string): string {
  const last = name.split(/__|[./:]/).pop() ?? name;
  return last.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parsed(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

function statusOf(e: Record<string, unknown>): PlanEntry["status"] | "deleted" {
  const raw = e.status ?? e.state;
  if (typeof raw === "string") {
    const s = raw.toLowerCase().replace(/[^a-z]/g, "");
    if (DONE.has(s)) return "completed";
    if (ACTIVE.has(s)) return "in_progress";
    if (GONE.has(s)) return "deleted";
    return "pending";
  }
  return e.completed === true || e.done === true || e.checked === true ? "completed" : "pending";
}

/** "- [x] step" checklists (Copilot, Goose and others write their todos as Markdown). */
function checklist(text: string): TaskEntry[] | undefined {
  const out: TaskEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:[-*+]|\d+[.)])?\s*\[([ xX~>-]?)\]\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const mark = m[1]!.toLowerCase();
    out.push({ content: m[2]!, status: mark === "x" ? "completed" : mark === "~" || mark === ">" || mark === "-" ? "in_progress" : "pending" });
  }
  return out.length ? out : undefined;
}

/** The list a todo/plan tool's input carries, in any vendor's shape. */
function listOf(input: unknown): TaskEntry[] | undefined {
  const v = parsed(input);
  let arr: unknown;
  if (Array.isArray(v)) arr = v;
  else if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of LIST_KEYS) {
      const x = parsed(o[k]);
      if (Array.isArray(x)) {
        arr = x;
        break;
      }
      if (typeof x === "string") {
        const c = checklist(x);
        if (c) return c;
      }
    }
    if (arr === undefined) for (const k of ["content", "text", "markdown"]) if (typeof o[k] === "string") return checklist(o[k] as string);
  } else if (typeof v === "string") return checklist(v);
  if (!Array.isArray(arr)) return undefined;
  const out: TaskEntry[] = [];
  for (const raw of arr) {
    if (typeof raw === "string") {
      if (raw.trim()) out.push({ content: raw.trim(), status: "pending" });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    const content = TEXT_KEYS.map((k) => e[k]).find((x): x is string => typeof x === "string" && !!x.trim());
    if (!content) continue;
    const status = statusOf(e);
    if (status === "deleted") continue;
    const id = typeof e.id === "string" || typeof e.id === "number" ? String(e.id) : undefined;
    out.push({ content: content.trim(), status, ...(id ? { id } : {}), ...(typeof e.priority === "string" ? { priority: e.priority } : {}) });
  }
  return out;
}

/** The id Claude Code gave a task it created ("Task #3 created successfully: ...", or the SDK's JSON). */
function createdId(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const j = parsed(output);
  if (j && typeof j === "object") {
    const o = j as Record<string, any>;
    const id = o.task?.id ?? o.taskId ?? o.id;
    if (typeof id === "string" || typeof id === "number") return String(id);
  }
  return /#(\d+)\b/.exec(output)?.[1] ?? /\btask\s+(\d+)\b/i.exec(output)?.[1];
}

function upsert(entries: TaskEntry[], e: TaskEntry): TaskEntry[] {
  const i = entries.findIndex((x) => (e.id !== undefined && x.id === e.id) || (x.id === undefined && x.content === e.content));
  if (i < 0) return [...entries, e];
  const next = entries.slice();
  next[i] = { ...entries[i]!, ...e };
  return next;
}

/** `/goal <condition>` sets a goal (Claude Code, Codex, Grok, Qwen...); `/goal clear` drops it. */
function goalOf(text: string): string | null | undefined {
  const m = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  const arg = (m[1] ?? "").trim();
  if (!arg) return undefined; // Shows the current goal.
  return /^(clear|off|stop|none|reset|cancel|done)$/i.test(arg) ? null : arg;
}

/**
 * A session's task list from its transcript: the latest plan the driver reported, todo/plan tools
 * from any vendor's history, and Claude Code's TaskCreate/TaskUpdate. Folding the same items again
 * onto the result changes nothing, so a client can fold a loaded tail onto the server's full result.
 * Subagents' own calls (parentToolId) are theirs, not the session's.
 */
export function foldTasks(items: readonly TranscriptItem[], base?: SessionTasks): SessionTasks {
  let entries: TaskEntry[] = base?.entries ?? [];
  let goal = base?.goal;
  for (const it of items) {
    if (it.type === "plan") entries = it.entries.map((e) => ({ content: e.content, status: e.status, ...(e.priority ? { priority: e.priority } : {}) }));
    else if (it.type === "user") {
      if (it.from) continue;
      const g = goalOf(it.text);
      if (g !== undefined) goal = g ?? undefined;
    } else if (it.type === "tool" && !it.parentToolId && it.status !== "error") {
      const key = toolKey(it.name);
      const input = parsed(it.input);
      const o = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      if (key === "taskcreate") {
        const content = typeof o.subject === "string" ? o.subject.trim() : "";
        if (!content) continue;
        const id = createdId(it.output);
        entries = upsert(entries, { content, status: "pending", ...(id ? { id } : {}) });
      } else if (key === "taskupdate") {
        const raw = o.taskId ?? o.id ?? o.task_id;
        if (typeof raw !== "string" && typeof raw !== "number") continue;
        const id = String(raw);
        const i = entries.findIndex((x) => x.id === id);
        if (i < 0) continue;
        const status = typeof o.status === "string" ? statusOf({ status: o.status }) : undefined;
        if (status === "deleted") entries = entries.filter((_, n) => n !== i);
        else {
          entries = entries.slice();
          entries[i] = { ...entries[i]!, ...(status ? { status } : {}), ...(typeof o.subject === "string" && o.subject.trim() ? { content: o.subject.trim() } : {}) };
        }
      } else if (LIST_TOOLS.has(key)) {
        const list = listOf(input);
        if (!list) continue;
        // Cursor's todo_write with merge patches rows by id; every other list tool sends the whole list.
        if (o.merge === true && entries.length) for (const e of list) entries = upsert(entries, e);
        else entries = list;
      }
    }
  }
  return { entries, ...(goal ? { goal } : {}) };
}
