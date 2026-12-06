import { describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { inputView, mcpTitle, shapeOf, spawnOf, toolBaseName } from "../src/toolView";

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
    expect(inputView(tool({ kind: "execute", input: { command: "ls -la", description: "List" } }), false)).toEqual({ command: "ls -la", rest: { description: "List" } });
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
