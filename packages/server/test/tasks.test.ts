import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { foldTasks, type TranscriptItem } from "@somnio/protocol";

import { parseClaudeTranscript } from "../src/history/claude.js";
import { parseCodexRollout } from "../src/history/codex.js";
import { geminiItems } from "../src/history/gemini.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const tool = (id: string, name: string, input: unknown, extra: Partial<Extract<TranscriptItem, { type: "tool" }>> = {}): TranscriptItem => ({ type: "tool", id, name, title: name, input, status: "done", ...extra });
const user = (id: string, text: string, from?: boolean): TranscriptItem => ({ type: "user", id, text, ...(from ? { from: { sessionId: "s_x", agentId: "claude", title: "x" } as any } : {}) });

describe("foldTasks", () => {
  it("takes the latest plan a driver reported", () => {
    const items: TranscriptItem[] = [
      { type: "plan", id: "p", entries: [{ content: "a", status: "pending" }] },
      { type: "plan", id: "p2", entries: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }] },
    ];
    expect(foldTasks(items).entries).toEqual([{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }]);
  });

  it("reads every vendor's todo and plan tools", () => {
    expect(foldTasks([tool("1", "update_plan", { plan: [{ step: "read", status: "completed" }, { step: "write", status: "in_progress" }] })]).entries).toEqual([
      { content: "read", status: "completed" },
      { content: "write", status: "in_progress" },
    ]);
    expect(foldTasks([tool("1", "write_todos", { todos: [{ description: "x", status: "in_progress" }, { description: "y", status: "cancelled" }] })]).entries).toEqual([{ content: "x", status: "in_progress" }]);
    expect(foldTasks([tool("1", "todowrite", JSON.stringify({ todos: [{ id: "t1", content: "x", status: "completed", priority: "high" }] }))]).entries).toEqual([{ id: "t1", content: "x", status: "completed", priority: "high" }]);
    expect(foldTasks([tool("1", "SetTodoList", { todos: [{ title: "x", status: "Done" }] })]).entries).toEqual([{ content: "x", status: "completed" }]);
    expect(foldTasks([tool("1", "update_todo", { todos: "- [x] one\n- [ ] two\n- [~] three" })]).entries).toEqual([
      { content: "one", status: "completed" },
      { content: "two", status: "pending" },
      { content: "three", status: "in_progress" },
    ]);
    expect(foldTasks([tool("1", "mcp__todo__todo_write", { content: "1. [x] a\n2. [ ] b" })]).entries.map((e) => e.status)).toEqual(["completed", "pending"]);
  });

  it("patches rows by id when a list tool merges", () => {
    const items = [tool("1", "todo_write", { todos: [{ id: "a", content: "a", status: "pending" }, { id: "b", content: "b", status: "pending" }] }), tool("2", "todo_write", { merge: true, todos: [{ id: "a", content: "a", status: "completed" }] })];
    expect(foldTasks(items).entries.map((e) => e.status)).toEqual(["completed", "pending"]);
  });

  it("builds Claude Code's task list from TaskCreate and TaskUpdate", () => {
    const items = [
      tool("1", "TaskCreate", { subject: "Plan", description: "d" }, { output: "Task #1 created successfully: Plan" }),
      tool("2", "TaskCreate", { subject: "Build" }, { output: JSON.stringify({ task: { id: "2", subject: "Build" } }) }),
      tool("3", "TaskCreate", { subject: "Drop me" }, { output: "Task #3 created successfully: Drop me" }),
      tool("4", "TaskUpdate", { taskId: "1", status: "completed" }),
      tool("5", "TaskUpdate", { task_id: "2", status: "in_progress" }),
      tool("6", "TaskUpdate", { taskId: "3", status: "deleted" }),
      tool("7", "TaskUpdate", { taskId: "9", status: "completed" }),
    ];
    expect(foldTasks(items).entries).toEqual([
      { id: "1", content: "Plan", status: "completed" },
      { id: "2", content: "Build", status: "in_progress" },
    ]);
  });

  it("keeps a task created before its result arrives, and gives it its id once it does", () => {
    const running = foldTasks([tool("1", "TaskCreate", { subject: "Plan" }, { status: "running" })]);
    expect(running.entries).toEqual([{ content: "Plan", status: "pending" }]);
    expect(foldTasks([tool("1", "TaskCreate", { subject: "Plan" }, { output: "Task #1 created successfully: Plan" })], running).entries).toEqual([{ id: "1", content: "Plan", status: "pending" }]);
  });

  it("ignores subagents' calls, failed calls and unrelated tools", () => {
    const items = [
      tool("1", "TodoWrite", { todos: [{ content: "sub", status: "pending" }] }, { parentToolId: "agent1" }),
      tool("2", "update_plan", { plan: [{ step: "x", status: "pending" }] }, { status: "error" }),
      tool("3", "Read", { todos: [{ content: "nope", status: "pending" }] }),
    ];
    expect(foldTasks(items)).toEqual({ entries: [] });
  });

  it("follows /goal, and not messages from other sessions", () => {
    expect(foldTasks([user("1", "/goal ship the release")]).goal).toBe("ship the release");
    expect(foldTasks([user("1", "/goal ship it"), user("2", "/goal")]).goal).toBe("ship it");
    expect(foldTasks([user("1", "/goal ship it"), user("2", "/goal clear")]).goal).toBeUndefined();
    expect(foldTasks([user("1", "/goal from a peer", true)]).goal).toBeUndefined();
    expect(foldTasks([user("1", "/goals are nice")]).goal).toBeUndefined();
  });

  it("folding a loaded tail onto the full result gives the full result", () => {
    const items = [
      user("0", "/goal finish"),
      tool("1", "TaskCreate", { subject: "A" }, { output: "Task #1 created successfully: A" }),
      tool("2", "TaskCreate", { subject: "B" }, { output: "Task #2 created successfully: B" }),
      tool("3", "TaskUpdate", { taskId: "1", status: "in_progress" }),
      tool("4", "TaskUpdate", { taskId: "1", status: "completed" }),
      tool("5", "TaskUpdate", { taskId: "2", status: "in_progress" }),
    ];
    const full = foldTasks(items);
    for (let start = 0; start <= items.length; start++) expect(foldTasks(items.slice(start), full)).toEqual(full);
    expect(foldTasks(items, full)).toEqual(full);
  });
});

describe("task lists from history", () => {
  it("reads Codex's update_plan", async () => {
    const items = await parseCodexRollout([
      { type: "event_msg", timestamp: "2026-08-03T10:00:00Z", payload: { type: "user_message", message: "go" } },
      { type: "response_item", timestamp: "2026-08-03T10:00:01Z", payload: { type: "function_call", name: "update_plan", call_id: "c1", arguments: JSON.stringify({ plan: [{ step: "one", status: "completed" }, { step: "two", status: "in_progress" }] }) } },
    ]);
    expect(foldTasks(items).entries).toEqual([{ content: "one", status: "completed" }, { content: "two", status: "in_progress" }]);
  });

  it("reads Gemini's write_todos", () => {
    const items = geminiItems({ messages: [{ id: "m1", type: "gemini", content: "", toolCalls: [{ id: "t1", name: "write_todos", args: { todos: [{ description: "one", status: "completed" }, { description: "two", status: "pending" }] }, status: "success" }] }] } as any);
    expect(foldTasks(items).entries).toEqual([{ content: "one", status: "completed" }, { content: "two", status: "pending" }]);
  });

  it("reads Claude Code's TaskCreate and TaskUpdate", async () => {
    const asst = (uuid: string, block: unknown) => ({ type: "assistant", uuid, timestamp: "2026-08-03T10:00:00Z", message: { content: [block] } });
    const result = (uuid: string, id: string, text: string) => ({ type: "user", uuid, isMeta: true, message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
    const items = await parseClaudeTranscript([
      asst("a1", { type: "tool_use", id: "tu1", name: "TaskCreate", input: { subject: "Write tests" } }),
      result("r1", "tu1", "Task #1 created successfully: Write tests"),
      asst("a2", { type: "tool_use", id: "tu2", name: "TaskCreate", input: { subject: "Ship" } }),
      result("r2", "tu2", "Task #2 created successfully: Ship"),
      asst("a3", { type: "tool_use", id: "tu3", name: "TaskUpdate", input: { taskId: "1", status: "completed" } }),
      result("r3", "tu3", "Updated task #1 status"),
    ]);
    expect(foldTasks(items).entries).toEqual([
      { id: "1", content: "Write tests", status: "completed" },
      { id: "2", content: "Ship", status: "pending" },
    ]);
  });
});

describe("sessions.open task list", () => {
  let mgr: SessionManager | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
  });

  it("returns a live session's plan and goal from the whole transcript, even beyond the loaded page", async () => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    const m = (mgr = new SessionManager(store));
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), mode: "yolo", prompt: "/goal finish the work" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "please use a tool");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "plan"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "and now just talk");
    await waitFor(async () => (await m.open(s.id)).items.filter((i) => i.type === "assistant").length >= 3);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const page = await m.open(s.id, 1);
    expect(page.more).toBe(true);
    expect(page.items.some((i) => i.type === "plan" || (i.type === "user" && i.text.startsWith("/goal")))).toBe(false);
    expect(page.tasks).toEqual({ entries: [{ content: "write file", status: "completed", priority: "high" }], goal: "finish the work" });
  });

  it("sends no task list for a session without one", async () => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    const m = (mgr = new SessionManager(store));
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.some((i) => i.type === "assistant"));
    expect((await m.open(s.id)).tasks).toBeUndefined();
  });
});

describe("recap as a task list", () => {
  it("reads the helper's JSON: goal, done, current, next", async () => {
    const { recapOf } = await import("../src/helper-automations.js");
    expect(recapOf('```json\n{"recap":"Shipping 0.1.41; tests pass, next publish.","goal":"Ship release 0.1.41","done":["Bump versions","Run the check"],"current":"Build installers","next":["Publish",""]}\n```')).toEqual({
      text: "Shipping 0.1.41; tests pass, next publish.",
      goal: "Ship release 0.1.41",
      done: ["Bump versions", "Run the check"],
      current: "Build installers",
      next: ["Publish"],
    });
    expect(recapOf('{"goal":"Fix login","current":null,"next":["Add a test"]}')).toEqual({ text: "Fix login. Add a test", goal: "Fix login", next: ["Add a test"] });
  });

  it("keeps the sentences when the model ignored the JSON", async () => {
    const { recapOf } = await import("../src/helper-automations.js");
    expect(recapOf("Fixing the login bug;\n next, add a test.")).toEqual({ text: "Fixing the login bug; next, add a test." });
    expect(recapOf("   ")).toBeNull();
  });
});
