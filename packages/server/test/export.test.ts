import type { SessionSummary, TranscriptItem } from "@somnio/protocol";
import { describe, expect, it } from "vitest";

import { toMarkdown } from "../src/export";

const summary = {
  id: "s1",
  agentId: "claude",
  nativeId: "abc",
  title: "Fix bug",
  cwd: "/repo",
  origin: "somnio",
  kind: "primary",
  createdAt: Date.UTC(2026, 11, 6),
  updatedAt: Date.UTC(2026, 11, 6),
  status: "idle",
  model: "opus",
  live: false,
} as unknown as SessionSummary;

describe("toMarkdown", () => {
  it("writes header, prompts, replies, tools, plans and outcomes", () => {
    const items: TranscriptItem[] = [
      { type: "user", id: "u", text: "fix it" },
      { type: "thinking", id: "t", text: "hmm" },
      { type: "assistant", id: "a", text: "Done." },
      { type: "assistant", id: "nested", text: "inside subagent", parentToolId: "x" },
      { type: "tool", id: "e", name: "Edit", title: "Edit a.ts", status: "done", input: { path: "a.ts" }, diff: [{ path: "a.ts", oldText: "x\n", newText: "y\n" }] },
      { type: "tool", id: "b", name: "Bash", title: "ls", status: "error", input: { command: "ls" }, output: "has ``` fence" },
      { type: "plan", id: "p", entries: [{ content: "one", status: "completed" }, { content: "two", status: "pending" }] },
      { type: "permission", id: "q", request: { requestId: "r", title: "Run ls", options: [{ id: "ok", label: "Allow once", kind: "allow_once" }] }, resolution: "ok" },
      { type: "notice", id: "n", level: "info", text: "hidden" },
      { type: "result", id: "r", isError: true, text: "boom" },
    ];
    const md = toMarkdown(summary, items, "Claude");
    expect(md).toContain("# Fix bug");
    expect(md).toContain("- **Agent:** Claude");
    expect(md).toContain("- **Session:** abc");
    expect(md).toContain("## User\n\nfix it");
    expect(md).toContain("<details><summary>Thinking</summary>");
    expect(md).toContain("## Assistant\n\nDone.");
    expect(md).not.toContain("inside subagent");
    expect(md).toContain("```diff\n-x\n+y\n```");
    expect(md).not.toContain('"path": "a.ts"');
    expect(md).toContain("**ls** (failed)");
    expect(md).toContain("````\nhas ``` fence\n````");
    expect(md).toContain("- [x] one\n- [ ] two");
    expect(md).toContain("> Run ls → Allow once");
    expect(md).not.toContain("hidden");
    expect(md).toContain("> error: boom");
    expect(md).not.toMatch(/\n{3,}/);
  });

  it("clips long tool output", () => {
    const md = toMarkdown(summary, [{ type: "tool", id: "x", name: "Read", title: "Read", status: "done", output: "a".repeat(5000) }], "Claude");
    expect(md).toContain("… (1000 more characters)");
  });
});
