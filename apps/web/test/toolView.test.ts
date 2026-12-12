import { describe, expect, it } from "vitest";

import { isSessionId, type TranscriptItem } from "@somnio/protocol";

import { callLabel, groupLabel, groupSummary, inputView, isSessionField, isSomnioTool, mcpTitle, sessionLinkOf, shapeOf, spawnOf, thinkingLabel, toolBaseName } from "../src/toolView";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;
const tool = (t: Partial<ToolItem>): ToolItem => ({ type: "tool", id: "t", name: "x", title: "x", status: "done", ...t });

describe("spawn cards", () => {
  it("reads Somnio's start_session from any vendor's naming, with the child from its result", () => {
    const input = { agent: "codex", prompt: "Fix it", background: "Repo is X", model: "gpt-6.2-sol", worktree: true };
    const output = JSON.stringify({ session_id: "s9", agent: "codex", title: "Fix" });
    for (const name of ["mcp__somnio__start_session", "somnio/start_session"]) {
      expect(spawnOf(tool({ name, title: "somnio · start_session", input, output }))).toMatchObject({
        kind: "session",
        agent: "codex",
        model: "gpt-6.2-sol",
        context: "Repo is X",
        prompt: "Fix it",
        worktree: true,
        childId: "s9",
        title: "Fix",
      });
    }
    expect(toolBaseName({ name: "mcp__somnio__start_session", title: "" })).toBe("start_session");
  });

  it("reads vendor subagent tools", () => {
    const s = spawnOf(tool({ name: "Task", kind: "agent", childSessionId: "c1", input: { description: "Audit", prompt: "Look", subagent_type: "Explore", model: "haiku" } }));
    expect(s).toMatchObject({ kind: "subagent", title: "Audit", agent: "Explore", model: "haiku", prompt: "Look", childId: "c1" });
    expect(spawnOf(tool({ name: "Read", kind: "read" }))).toBeNull();
    // Codex collaboration steps other than a spawn stay plain rows.
    expect(spawnOf(tool({ name: "agent.spawnAgent", kind: "agent", input: { prompt: "Go" } }))).toMatchObject({ kind: "subagent", prompt: "Go" });
    expect(spawnOf(tool({ name: "agent.sendInput", kind: "agent", input: { prompt: "More" }, childSessionId: "c" }))).toBeNull();
    expect(spawnOf(tool({ name: "agent.sendInput", title: "Subagent: call start_session", kind: "agent", input: { agent: "x", prompt: "call start_session" } }))).toBeNull();
  });
});

describe("readable values", () => {
  it("shows a list of flat records as a table and nested objects as fields", () => {
    const agents = JSON.stringify([{ id: "claude", name: "Claude Code", enabled: true }, { id: "codex", name: "Codex", enabled: false }]);
    expect(shapeOf(agents)).toMatchObject({ kind: "table", columns: ["id", "name", "enabled"], rows: [["claude", "Claude Code", true], ["codex", "Codex", false]] });
    expect(shapeOf({ you: { id: "a" }, sessions: [] })).toMatchObject({ kind: "fields", fields: [["you", { kind: "fields" }], ["sessions", { kind: "empty" }]] });
    expect(shapeOf("line\nline")).toMatchObject({ kind: "text", long: true });
  });

  it("splits shell commands out and leaves out what a diff already shows", () => {
    // The description is the row's label, so the details leave it out.
    expect(inputView(tool({ kind: "execute", input: { command: "ls -la", description: "List", timeout: 5 } }), false)).toEqual({ command: "ls -la", rest: { timeout: 5 } });
    expect(inputView(tool({ kind: "edit", input: { file_path: "a", old_string: "x", new_string: "y" } }), true)).toEqual({ rest: undefined });
    expect(inputView(tool({ kind: "read", title: "Read src/a.ts", input: { file_path: "/p/src/a.ts", limit: 20 } }), false)).toEqual({ rest: { limit: 20 } });
    expect(inputView(tool({ kind: "read", title: "Read", input: { file_path: "/p/src/a.ts" } }), false)).toEqual({ rest: { file_path: "/p/src/a.ts" } });
    expect(inputView(tool({ kind: "read", title: "Read package.json", input: { file_path: "/p/age.json" } }), false)).toEqual({ rest: { file_path: "/p/age.json" } });
    expect(inputView(tool({ kind: "other", title: "x", input: { replace_all: false } }), false)).toEqual({ rest: { replace_all: false } });
    expect(inputView(tool({ kind: "edit", title: "Edit a.ts", input: { file_path: "a.ts", replace_all: false, old_string: "x", new_string: "y" } }), true)).toEqual({ rest: undefined });
    expect(mcpTitle("somnio · list_agents")).toEqual({ server: "somnio", tool: "List agents" });
    expect(mcpTitle("Read src/a.ts")).toBeNull();
  });
});

describe("Claude-style labels", () => {
  const tool = (over: Record<string, unknown>) => ({ type: "tool", id: String(Math.random()), name: "x", title: "x", status: "done", ...over }) as any;
  const read = (p: string) => tool({ name: "Read", kind: "read", title: `Read ${p}`, input: { file_path: p } });
  const edit = (p: string) => tool({ name: "Edit", kind: "edit", title: `Edit ${p}`, input: { file_path: p, old_string: "a", new_string: "b" } });
  const bash = (command: string, description?: string) => tool({ name: "Bash", kind: "execute", title: command, input: { command, description } });

  it("labels one call by what it did", () => {
    expect(callLabel(edit("/r/docs/model-steering.md"))).toEqual({ verb: "Edited", target: "model-steering.md" });
    expect(callLabel(tool({ name: "Write", kind: "edit", input: { file_path: "/r/a.sh", content: "x" } }))).toEqual({ verb: "Created", target: "a.sh" });
    expect(callLabel(bash("rg -n foo", "Checked for steering-name guards"))).toEqual({ verb: "Checked for steering-name guards" });
    expect(callLabel(bash("/r/x/run.sh --fast"), "/r/x")).toEqual({ verb: "Ran", target: "run.sh --fast" });
    expect(callLabel(tool({ name: "WebFetch", kind: "fetch", input: { url: "https://docs.example.com/a" } }))).toEqual({ verb: "Fetched", target: "docs.example.com" });
    expect(callLabel(tool({ name: "mcp__somnio__list_agents", kind: "other", title: "somnio · list_agents" }))).toEqual({ verb: "List agents" });
  });

  it("sums a group up the way Claude's app does", () => {
    expect(groupLabel([read("/a"), read("/b"), read("/c"), edit("/d"), bash("ls")]).verb).toBe("Read 3 files, edited a file, ran a command");
    expect(groupLabel([edit("/a"), edit("/b"), bash("x"), bash("y")]).verb).toBe("Edited 2 files, ran 2 commands");
    expect(groupLabel([read("/r/openai-roster.md"), edit("/r/openai-roster.md")])).toEqual({ verb: "Read and edited", target: "openai-roster.md" });
    expect(groupLabel([{ type: "thinking", id: "t", text: "hm" } as any, { type: "notice", id: "n", level: "info", text: "x" } as any]).verb).toBe("Thought");
  });

  it("joins the CLI's own summaries once each, and only when every call has one", () => {
    const a = { ...read("/a"), summary: "Read a.txt and b.txt" };
    const b = { ...bash("ls"), summary: "Listed directory files" };
    expect(groupSummary([a, { ...a, id: "z" }, b])).toBe("Read a.txt and b.txt, listed directory files");
    expect(groupSummary([a, bash("ls")])).toBeUndefined();
    expect(groupSummary([{ ...a, summary: "Read x" }, { ...b, summary: "NPE fixed" }])).toBe("Read x, NPE fixed");
  });

  it("titles thinking by its opening line", () => {
    expect(thinkingLabel("**Planning the release**\n\nFirst I will...")).toBe("Planning the release");
    expect(thinkingLabel("")).toBe("Thought");
  });
});

describe("session ids in tool values", () => {
  it("links sessions only in Somnio's own tools, whichever vendor calls them", () => {
    for (const name of ["mcp__somnio__read_session", "somnio/read_session", "somnio.read_session"]) expect(isSomnioTool({ name, title: "" })).toBe(true);
    expect(isSomnioTool({ name: "x", title: "somnio · list_sessions" })).toBe(true);
    // Another server's fields called session_id, id or lead are its own ids, not Somnio sessions.
    for (const name of ["mcp__playwright__browser_navigate", "mcp__github__get_pr", "mcp__notsomnio__read_session", "read_session", "Bash"]) expect(isSomnioTool({ name, title: name })).toBe(false);
    expect(isSomnioTool({ name: "Bash", title: "echo somnio · x" })).toBe(false);
  });

  it("names the fields of Somnio's tools that hold a session id", () => {
    expect(isSessionField("session_id", [])).toBe(true);
    expect(isSessionField("lead", [])).toBe(true);
    expect(isSessionField("id", [["id", "s1"], ["agent", "codex"]])).toBe(true);
    expect(isSessionField("id", [["id", "s1"], ["name", "x"]])).toBe(false);
    expect(isSessionField("title", [])).toBe(false);
  });

  it("links only real session ids, never the aliases a nested session passes", () => {
    for (const id of ["s_mxjta2p5bef22f", "h:claude:3f1c2a9e-1b2c-4d5e-8f90-123456789abc", "h:gemini:abc:sub"]) expect(isSessionId(id)).toBe(true);
    for (const v of ["parent", "self", "", "s_", "s_ab cd", "h:claude:", "session s_abc", "s1"]) expect(isSessionId(v)).toBe(false);
    // A nested session's send_message to "parent" shows the word, not a struck-through link.
    expect(sessionLinkOf("session_id", "parent", [["session_id", "parent"], ["message", "done"]])).toBeUndefined();
    expect(sessionLinkOf("session_id", "self", [["session_id", "self"]])).toBeUndefined();
    expect(sessionLinkOf("session_id", "s_mxjta2p5bef22f", [["session_id", "s_mxjta2p5bef22f"]])).toBe("s_mxjta2p5bef22f");
    expect(sessionLinkOf("id", "s_abc123", [["id", "s_abc123"], ["agent", "codex"]])).toBe("s_abc123");
    expect(sessionLinkOf("title", "s_abc123", [["title", "s_abc123"]])).toBeUndefined();
    expect(sessionLinkOf("session_id", 42, [["session_id", 42]])).toBeUndefined();
  });
});
