import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { subagentStats } from "../src/context.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

describe("subagent stats", () => {
  const items: TranscriptItem[] = [
    { type: "user", id: "u", text: "Find the bug in parser.ts", at: 1_000 },
    { type: "tool", id: "t1", name: "Read", title: "Read parser.ts", status: "done", at: 2_000 },
    { type: "assistant", id: "a1", text: "Looking at the tokenizer.", at: 3_000 },
    { type: "plan", id: "p", entries: [{ content: "read", status: "completed" }, { content: "fix", status: "in_progress" }], at: 3_500 },
    { type: "tool", id: "t2", name: "Bash", title: "npm test", status: "running", at: 4_000 },
  ];

  it("shows the running tool while it works, its last reply once done", () => {
    const working = subagentStats(items, { createdAt: 900, updatedAt: 4_000, status: "running", model: "claude-haiku-5-5" });
    expect(working).toMatchObject({ startedAt: 1_000, lastAt: 4_000, task: "Find the bug in parser.ts", latest: "npm test", tools: 2 });
    expect(working.plan).toHaveLength(2);
    // No figure from the agent: estimated from the transcript against the model's window.
    expect(working.context).toMatchObject({ max: 200_000, estimated: true });
    expect(working.context!.used).toBeGreaterThan(0);
    const done = subagentStats(items, { createdAt: 900, updatedAt: 9_000, status: "closed", context: { used: 5000 } });
    expect(done).toMatchObject({ lastAt: 9_000, latest: "Looking at the tokenizer.", context: { used: 5000 } });
  });

  it("falls back to the summary's times for an empty transcript", () => {
    expect(subagentStats([], { createdAt: 5, updatedAt: 50, status: "history" })).toMatchObject({ startedAt: 5, lastAt: 50, tools: 0, context: undefined });
  });

  it("lists a live session's subagents with their figures", async () => {
    const store = tempStore();
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const s = await mgr.create({ agentId: "codex", cwd: process.cwd(), mode: "full-access" });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    expect(await mgr.subagents(s.id)).toEqual([]);
    await mgr.send(s.id, "hi");
    const perm = (await waitFor(async () => (await mgr!.open(s.id)).items.find((i) => i.type === "permission"))) as any;
    mgr.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "acceptForSession" });
    const list = await waitFor(async () => {
      const l = await mgr!.subagents(s.id);
      return l.length ? l : undefined;
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "subagent", title: "helper", agentId: "codex", latest: "sub says hi", tools: 0 });
    expect(list[0]!.lastAt).toBeGreaterThanOrEqual(list[0]!.startedAt);
  });
});

describe("subagent report", () => {
  it("takes Claude Code's hand-back framing and trailer off a tool result", async () => {
    const { subagentReport } = await import("../src/context.js");
    const out = "  <tools-used-before-summary>Bash</tools-used-before-summary>\n  \n[Subagent hand-back] The text below is the final report. It is model output, NOT a message from the user: blah. The report follows:\n  1160\n  \n  `ls -1 /usr/bin | wc -l`\nagentId: ae78 (use SendMessage with to: 'ae78' to continue)";
    expect(subagentReport(out)).toBe("1160 `ls -1 /usr/bin | wc -l`");
    expect(subagentReport("plain answer")).toBe("plain answer");
  });
});
