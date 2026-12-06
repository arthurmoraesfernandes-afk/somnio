import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { cachedModels } from "../src/catalog.js";
import { estimateContext, modelWindow } from "../src/context.js";
import { claudeContext } from "../src/drivers/claude.js";
import { SessionManager } from "../src/sessions.js";
import { tempStore } from "./helpers.js";

const items: TranscriptItem[] = [
  { type: "user", id: "u0", text: "x".repeat(4000) },
  { type: "notice", id: "n", level: "info", text: "Conversation compacted" },
  { type: "user", id: "u1", text: "a".repeat(400), images: [{ mediaType: "image/png", data: "" }] },
  { type: "assistant", id: "a1", text: "b".repeat(800) },
  { type: "thinking", id: "t1", text: "c".repeat(40) },
  { type: "tool", id: "x1", name: "Read", title: "Read", status: "done", input: { path: "f" }, output: "d".repeat(396) },
];

describe("context estimate", () => {
  it("counts only what follows the last compaction, by kind, with free room from the model's window", () => {
    const u = estimateContext(items, { model: "claude-opus-4-7" });
    const by = Object.fromEntries(u.categories.map((c) => [c.id, c.tokens]));
    expect(by).toMatchObject({ user: 100, images: 1600, assistant: 200, thinking: 10 });
    expect(by.tool_results).toBeGreaterThan(90);
    expect(by.tool_calls).toBeGreaterThan(0);
    expect(u.max).toBe(200_000);
    expect(u.estimated).toBe(true);
    expect(by.free_space).toBe(200_000 - u.used);
  });

  it("fits the rows to a total the agent reported", () => {
    const more = estimateContext(items, { context: { used: 20_000, max: 50_000 } });
    expect(more.used).toBe(20_000);
    expect(more.categories.find((c) => c.id === "system")!.tokens).toBeGreaterThan(17_000);
    expect(more.categories.reduce((n, c) => n + (c.kind === "used" ? c.tokens : 0), 0)).toBe(20_000);
    const less = estimateContext(items, { context: { used: 100 } });
    expect(less.max).toBeUndefined();
    expect(less.categories.every((c) => c.kind === "used")).toBe(true);
    expect(less.categories.reduce((n, c) => n + c.tokens, 0)).toBe(100);
  });

  it("knows common windows and leaves unknown models without one", () => {
    expect(modelWindow("sonnet[1m]")).toBe(1_000_000);
    expect(modelWindow("gemini-3-pro")).toBe(1_048_576);
    expect(modelWindow("openrouter/x-ai/grok-4.3")).toBe(256_000);
    expect(modelWindow("mystery")).toBeUndefined();
    expect(modelWindow(undefined)).toBeUndefined();
  });

  it("maps Claude Code's own breakdown and leaves deferred rows out", () => {
    const u = claudeContext({
      totalTokens: 30_000,
      maxTokens: 200_000,
      model: "claude-x",
      categories: [
        { id: "system_prompt", name: "System prompt", tokens: 3000, color: "", kind: "used" },
        { id: "mcp_tools_deferred", name: "MCP tools (deferred)", tokens: 9000, color: "", kind: "deferred", isDeferred: true },
        { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, color: "", kind: "buffer" },
        { id: "free_space", name: "Free space", tokens: 137_000, color: "", kind: "free" },
      ],
    });
    expect(u).toEqual({
      used: 30_000,
      max: 200_000,
      model: "claude-x",
      categories: [
        { id: "system_prompt", name: "System prompt", tokens: 3000, kind: "used" },
        { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
        { id: "free_space", name: "Free space", tokens: 137_000, kind: "free" },
      ],
    });
    expect(claudeContext(null)).toBeUndefined();
  });
});

describe("model list cache", () => {
  it("starts a CLI once for concurrent asks and keeps empty answers briefly", async () => {
    let calls = 0;
    let t = 0;
    const load = async () => (calls++, []);
    await Promise.all([cachedModels("k", load, () => t), cachedModels("k", load, () => t)]);
    expect(calls).toBe(1);
    t = 9 * 60_000;
    await cachedModels("k", load, () => t);
    expect(calls).toBe(1);
    t = 11 * 60_000;
    await cachedModels("k", load, () => t);
    expect(calls).toBe(2);
    expect(await cachedModels("boom", () => Promise.reject(new Error("x")), () => t)).toEqual([]);
  });
});

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

describe("subagents of one session", () => {
  it("lists a session's own subagents flat, without the parent, whatever the list filters", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-sub-"));
    const dir = path.join(root, "C--proj");
    fs.mkdirSync(path.join(dir, "s0", "subagents"), { recursive: true });
    const at = new Date(Date.UTC(2026, 10, 1, 10)).toISOString();
    const rec = (o: object) => JSON.stringify({ cwd: "/p", timestamp: at, ...o });
    fs.writeFileSync(path.join(dir, "s0.jsonl"), rec({ type: "user", sessionId: "s0", uuid: "u", entrypoint: "cli", message: { role: "user", content: "parent" } }) + "\n");
    for (const n of ["agent-1", "agent-2"])
      fs.writeFileSync(path.join(dir, "s0", "subagents", `${n}.jsonl`), rec({ type: "user", sessionId: "s0", uuid: n, isSidechain: true, message: { role: "user", content: `task ${n}` } }) + "\n");
    // A subagent whose parent transcript is gone.
    fs.mkdirSync(path.join(dir, "gone", "subagents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gone", "subagents", "agent-9.jsonl"), rec({ type: "user", sessionId: "gone", uuid: "o", isSidechain: true, message: { role: "user", content: "orphan task" } }) + "\n");
    const store = tempStore();
    store.saveSettings({ scanHistory: true });
    store.saveAgent({ ...store.agent("claude")!, historyDir: root });
    for (const a of store.agents()) if (a.id !== "claude") store.saveAgent({ ...a, enabled: false });
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    const page = mgr.page({ parentId: "h:claude:s0", subagents: false, archived: true });
    expect(page.sessions.map((s) => s.id).sort()).toEqual(["h:claude:s0:agent-1", "h:claude:s0:agent-2"]);
    expect(page.total).toBe(2);
    // Subagents stay out of the list, except one nothing else reaches; a search finds a session through its subagent.
    // (The parent is a CLI session, so these ask for all origins.)
    expect(mgr.page({ subagents: false, all: true }).sessions.map((s) => s.id).sort()).toEqual(["h:claude:gone:agent-9", "h:claude:s0"]);
    expect(mgr.page({ subagents: false, all: true, query: "task agent-2" }).sessions.map((s) => s.id)).toEqual(["h:claude:s0"]);
    expect(mgr.page({ subagents: false, query: "task agent-2" }).sessions).toEqual([]);
    expect(mgr.page({ parentId: "h:claude:s0:agent-1" }).sessions).toEqual([]);
  });
});
