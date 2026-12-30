import fs from "node:fs";
import os from "node:os";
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

describe("everything under a session", () => {
  it("lists the vendor's subagents and those of nested sessions, each nested session only as their group", async () => {
    const store = tempStore();
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")], env: {}, enabled: true });
    store.saveAgent({ id: "acp", name: "ACP", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const withHelper = async (s: { id: string }) => {
      await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
      await mgr!.send(s.id, "hi");
      const perm = (await waitFor(async () => (await mgr!.open(s.id)).items.find((i) => i.type === "permission"))) as any;
      mgr!.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "acceptForSession" });
    };
    const lead = await mgr.create({ agentId: "codex", cwd: process.cwd(), mode: "full-access", title: "Lead" });
    await withHelper(lead);
    // Nested sessions without subagents under them are not listed at all.
    const thread = await mgr.create({ agentId: "acp", cwd: process.cwd(), nestedUnder: lead.id, prompt: "hello", title: "Thread" });
    await mgr.create({ agentId: "codex", cwd: process.cwd(), nestedUnder: thread.id, title: "Inner" });
    // A nested session's subagent is listed under it, the nested session being its group.
    const worker = await mgr.create({ agentId: "codex", cwd: process.cwd(), mode: "full-access", nestedUnder: thread.id, title: "Worker" });
    await withHelper(worker);
    const list = await waitFor(async () => {
      const l = await mgr!.subagents(lead.id);
      return l.filter((i) => i.title === "helper").length === 2 ? l : undefined;
    });
    const rows = list.map((i) => [i.title, i.kind, i.under ?? null]).sort((x, y) => String(x).localeCompare(String(y)));
    expect(rows).toEqual([
      ["helper", "subagent", null],
      ["helper", "subagent", worker.id],
      ["Thread", "nested", null],
      ["Worker", "nested", thread.id],
    ].sort((x, y) => String(x).localeCompare(String(y))));
    // The thread's own list starts from it.
    expect((await mgr.subagents(thread.id)).map((i) => [i.title, i.under ?? null])).toEqual([["Worker", null], ["helper", worker.id]]);
  });

  it("never lets nested sessions without subagents crowd the subagents out", async () => {
    const store = tempStore();
    store.saveAgent({ id: "acp", name: "ACP", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const host = await mgr.create({ agentId: "acp", cwd: process.cwd(), title: "Host" });
    const base = { agentId: "acp", cwd: process.cwd(), origin: "somnio", status: "closed", live: false, updatedAt: 1 } as const;
    // One old subagent, then far more than the cap of newer nested sessions with nothing under them.
    const extra = [
      { ...base, id: "sub-old", title: "old helper", kind: "subagent", parentId: host.id, createdAt: 1 },
      ...Array.from({ length: 250 }, (_, i) => ({ ...base, id: `nest-${i}`, title: `n${i}`, kind: "top", nestedUnder: host.id, createdAt: 10 + i })),
      { ...base, id: "seat", title: "seat", kind: "top", nestedUnder: host.id, role: "worker", createdAt: 5 },
      { ...base, id: "seat-sub", title: "seat helper", kind: "subagent", parentId: "seat", createdAt: 6 },
    ] as any[];
    const real = (mgr as any).catalog.bind(mgr);
    let cached: any[] | undefined;
    (mgr as any).catalog = () => (cached ??= [...real(), ...extra]);
    expect((await mgr.subagents(host.id)).map((i) => i.id)).toEqual(["sub-old"]);
  });

  it("tells agent-team teammates from subagents, from the history the CLI wrote", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-team-"));
    const proj = path.join(root, "-proj");
    const id = "11111111-0000-4000-8000-000000000001";
    const row = (r: object) => JSON.stringify({ sessionId: id, cwd: "/proj", entrypoint: "cli", ...r });
    const at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString();
    fs.mkdirSync(path.join(proj, id, "subagents"), { recursive: true });
    fs.writeFileSync(
      path.join(proj, `${id}.jsonl`),
      [
        row({ type: "user", uuid: "u", timestamp: at(0), message: { role: "user", content: "Form a team" } }),
        row({ type: "assistant", uuid: "a", timestamp: at(1), message: { id: "m1", role: "assistant", model: "claude-sonnet-5-5", content: [
          { type: "tool_use", id: "t1", name: "Agent", input: { description: "Research", prompt: "Look around", name: "researcher", team_name: "session-1" } },
          { type: "tool_use", id: "t2", name: "Agent", input: { description: "Explore", prompt: "Find files" } },
        ] } }),
        row({ type: "user", uuid: "r1", timestamp: at(2), toolUseResult: { agentId: "mate" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] } }),
        row({ type: "user", uuid: "r2", timestamp: at(3), toolUseResult: { agentId: "sub" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "found" }] } }),
      ].join("\n") + "\n",
    );
    for (const [agent, text] of [["mate", "Look around"], ["sub", "Find files"]] as const)
      fs.writeFileSync(path.join(proj, id, "subagents", `agent-${agent}.jsonl`), JSON.stringify({ type: "user", uuid: `${agent}-u`, sessionId: id, isSidechain: true, agentId: agent, timestamp: at(1), message: { role: "user", content: text } }) + "\n");
    const store = tempStore();
    store.saveSettings({ scanHistory: true });
    store.saveAgent({ ...store.agent("claude")!, historyDir: root });
    for (const a of store.agents()) if (a.id !== "claude") store.saveAgent({ ...a, enabled: false });
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    const list = await mgr.subagents(`h:claude:${id}`);
    expect(Object.fromEntries(list.map((i) => [i.id.split(":").pop(), i.kind]))).toEqual({ "agent-mate": "teammate", "agent-sub": "subagent" });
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
