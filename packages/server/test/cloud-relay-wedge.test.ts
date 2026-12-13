import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { cloudPolling, cloudSend } from "../src/drivers/cloud.js";
import { SessionManager, sendRetry } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
import { TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

// A failed, refused or never-answered send of a cloud session's request results holds nothing else up:
// later messages and nested-session reports still go, and the results go later, or a short note does.

const fake = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
const saved = { retry: sendRetry.ms, send: cloudSend.ms };
afterEach(async () => {
  await mgr?.shutdown();
  terms?.shutdown();
  mgr = undefined;
  terms = undefined;
  sendRetry.ms = saved.retry;
  cloudSend.ms = saved.send;
});

function cloudManager(env: Record<string, string> = {}) {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
  const store = tempStore();
  store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, ...env }, enabled: true });
  const m = (mgr = new SessionManager(store));
  m.terminals = terms = new TerminalManager(() => undefined);
  m.mcp = new McpServer(m.mcpHost, "1");
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  m.cloudClone = async () => clone;
  const sent = (): string[] => {
    try {
      return JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts ?? [];
    } catch {
      return [];
    }
  };
  return Object.assign(m, { sentToCloud: sent, dataDir: store.dataDir });
}

const block = (tool: string, args: Record<string, unknown> = {}) => `<somnio-request>${JSON.stringify({ tool, arguments: args })}</somnio-request>`;

describe("cloud request results that can't go out", () => {
  it("cuts large results to their share of a bounded answer and saves the whole of each", async () => {
    const m = cloudManager();
    // tools/list returns every tool with its arguments (about 10k characters); six of them share one answer.
    const asks = Array.from({ length: 6 }, () => block("tools/list")).join("\n");
    await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Listing.\n${asks}`, cloud: { repo: "octo/repo" } });
    const result = await waitFor(() => m.sentToCloud().find((p) => p.startsWith("<somnio-result>")), 20_000);
    expect(result.length).toBeLessThan(52_000);
    const saved = [...result.matchAll(/the full result is saved at (.+?)\. Ask again/g)].map((x) => x[1]!);
    expect(saved).toHaveLength(6);
    const full = fs.readFileSync(saved[0]!, "utf8");
    expect(full.length).toBeGreaterThan(8_000);
    expect(JSON.parse(full).some((t: { name: string }) => t.name === "list_sessions")).toBe(true);
  }, 30_000);

  it("keeps posting reports while a refused answer waits, then sends a short note in its place", async () => {
    sendRetry.ms = 2_000;
    // Every results message over 3000 characters is refused, as too large to post.
    const m = cloudManager({ FAKE_SEND_MAX: "3000" });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Listing.\n${block("tools/list")}`, cloud: { repo: "octo/repo" } });
    const live = (m as any).sessions.get(lead.id);
    await waitFor(() => live.cloudRetry?.length > 0, 20_000);
    // A thread nested under it finishes and reports while the answer waits to be tried again. (A
    // second fake cloud session would share the fake's one conversation, so the thread is a stand-in.)
    (m as any).noteTurnEnd({ summary: { id: "thread-1", title: "Thread", agentId: "claude", nestedUnder: lead.id }, items: [{ type: "assistant", id: "a1", text: "thread done" }] });
    await waitFor(() => m.sentToCloud().some((p) => p.includes("<somnio-session-event>") && p.includes("thread done")), 20_000);
    const note = await waitFor(() => m.sentToCloud().find((p) => p.startsWith("<somnio-result>")), 30_000);
    expect(note).toContain("Not confirmed: the results of your requests ([1] tools/list) could not be posted");
    expect(note).toContain("request too large");
    const saved = /The full results are saved at (.+?)\.\n/.exec(note)?.[1];
    expect(fs.readFileSync(saved!, "utf8")).toContain("[1] tools/list");
    // The report went before the note: nothing waited behind the refused answer.
    const order = m.sentToCloud();
    expect(order.findIndex((p) => p.includes("<somnio-session-event>"))).toBeLessThan(order.indexOf(note));
    await waitFor(async () => (await m.open(lead.id)).summary.cloud?.answering === undefined, 10_000);
  }, 60_000);

  it("cuts off a send that never answers and delivers the answer on a later try", async () => {
    // The first retry waits long enough to be seen waiting, even on a slow machine.
    sendRetry.ms = 3_000;
    cloudSend.ms = 1_000;
    const hang = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-hang-")), "hang");
    fs.writeFileSync(hang, "");
    const m = cloudManager({ FAKE_SEND_HANG: hang });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Agents?\n${block("list_agents")}`, cloud: { repo: "octo/repo" } });
    const live = (m as any).sessions.get(lead.id);
    await waitFor(() => live.cloudRetry?.length > 0, 20_000);
    // The cut-off send is tried again: this time the cloud answers.
    fs.rmSync(hang);
    const result = await waitFor(() => m.sentToCloud().find((p) => p.startsWith("<somnio-result>")), 20_000);
    expect(result).toContain("[1] list_agents");
    expect(result).not.toContain("Not confirmed");
    // It says it answers earlier requests, and only the send that went counts as sent.
    expect(result).toContain("Late: these answer requests you sent earlier");
    expect(result).toMatch(/\n\[answers cl-\d+-q0\]\n\n\[1\] list_agents/);
    expect(live.driver.relayed).toHaveLength(1);
    await waitFor(async () => (await m.open(lead.id)).summary.cloud?.answering === undefined, 10_000);
  }, 40_000);

  it("keeps the oldest unanswered reply owed while a newer answer goes out", async () => {
    const m = cloudManager();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const live = (m as any).sessions.get(s.id);
    live.cloudOwed = [3, 7];
    (m as any).patch(live, { cloud: { ...live.summary.cloud, answering: 3 } }, false);
    (m as any).answered(live, [7]);
    expect(live.summary.cloud.answering).toBe(3);
    (m as any).answered(live, [3]);
    expect(live.summary.cloud.answering).toBeUndefined();
    // Two answers owed for one position: each answer settles one of them.
    live.cloudOwed = [5, 5];
    (m as any).patch(live, { cloud: { ...live.summary.cloud, answering: 5 } }, false);
    (m as any).answered(live, [5]);
    expect(live.summary.cloud.answering).toBe(5);
    (m as any).answered(live, [5]);
    expect(live.summary.cloud.answering).toBeUndefined();
  }, 20_000);

  it("gives up on an answer nothing can carry, says so, and leaves its reply owed", async () => {
    sendRetry.ms = 300;
    // Every results message is refused, the short note too.
    const m = cloudManager({ FAKE_SEND_MAX: "10" });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Agents?\n${block("list_agents")}`, cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(lead.id)).items.some((i) => i.type === "notice" && i.text.startsWith("Request results not delivered")), 30_000);
    const live = (m as any).sessions.get(lead.id);
    expect(live.cloudGaveUp).toBe(true);
    expect(live.cloudRetry ?? []).toHaveLength(0);
    expect(live.summary.cloud.answering).toBeDefined();
    expect(m.sentToCloud().some((p) => p.startsWith("<somnio-result>"))).toBe(false);
  }, 40_000);

  it("holds a refused answer as its short note when the person stops the session", async () => {
    sendRetry.ms = 5_000;
    const m = cloudManager({ FAKE_SEND_MAX: "3000" });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Listing.\n${block("tools/list")}`, cloud: { repo: "octo/repo" } });
    const live = (m as any).sessions.get(lead.id);
    await waitFor(() => live.cloudRetry?.length > 0, 20_000);
    (m as any).stopCloudRequests(live);
    expect(live.cloudRetry).toHaveLength(0);
    expect(live.cloudHeld).toHaveLength(1);
    expect(live.cloudHeld[0]).toMatch(/^\[answers cl-\d+-q0\]\n\nNot confirmed: the results of your requests \(\[1\] tools\/list\)/);
    expect(live.cloudHeld[0].length).toBeLessThan(1_500);
    expect(live.cloudHeldOwed).toEqual([live.summary.cloud.answering]);
  }, 30_000);

  it("puts held answers back as their short note when the message carrying them is refused", async () => {
    const m = cloudManager({ FAKE_SEND_MAX: "3000" });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle" && (await m.open(lead.id)).items.some((i) => i.type === "assistant"));
    const live = (m as any).sessions.get(lead.id);
    // As answers held back over a Stop: one large result.
    live.cloudHeld = [`[1] tools/list\n${"x".repeat(5_000)}`];
    live.cloudHeldOwed = [1];
    await m.send(lead.id, "carry on").catch(() => undefined);
    await waitFor(() => live.cloudHeld?.[0]?.startsWith("Not confirmed:"), 20_000);
    expect(live.cloudHeld).toHaveLength(1);
    expect(live.cloudHeld[0]).toContain("([1] tools/list)");
    expect(live.cloudHeld[0]).toContain("request too large");
    expect(live.cloudHeldOwed).toEqual([1]);
    // The next message carries the short note and goes.
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    await m.send(lead.id, "again");
    await waitFor(() => m.sentToCloud().some((p) => p.startsWith("<somnio-result>\nNot confirmed:") && p.includes("again")), 20_000);
  }, 40_000);

  it("turns a report batch refused a few times into one short line, and a newer report still goes", async () => {
    sendRetry.ms = 300;
    const m = cloudManager({ FAKE_EVENT_MAX: "4000" });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle" && (await m.open(lead.id)).items.some((i) => i.type === "assistant"));
    const live = (m as any).sessions.get(lead.id);
    live.notes = [{ sessionId: "thread-big", text: "y".repeat(5_000) }];
    (m as any).wake(live);
    const line = await waitFor(() => m.sentToCloud().find((p) => p.includes("<somnio-session-event>")), 20_000);
    expect(line).toContain("1 earlier report could not be posted to you (request too large), from: thread-big.");
    expect(line).not.toContain("yyyy");
    // A newer report goes on its own.
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    (m as any).noteTurnEnd({ summary: { id: "thread-2", title: "Thread 2", agentId: "claude", nestedUnder: lead.id }, items: [{ type: "assistant", id: "a1", text: "second done" }] });
    await waitFor(() => m.sentToCloud().some((p) => p.includes("<somnio-session-event>") && p.includes("second done")), 20_000);
  }, 40_000);

  it("lists working sessions first and leaves closed ones out unless asked", async () => {
    const m = cloudManager();
    const a = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:a", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    const b = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:b", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(b.id)).summary.status === "idle");
    const closed = (m as any).sessions.get(b.id);
    (m as any).patch(closed, { status: "closed" }, false);
    const running = (m as any).sessions.get(a.id);
    (m as any).patch(running, { status: "running" }, false);
    const out = JSON.parse(await m.mcpHost.call(a.id, "list_sessions", {}));
    expect(out.sessions.map((x: { id: string }) => x.id)).toEqual([a.id]);
    const all = JSON.parse(await m.mcpHost.call(a.id, "list_sessions", { include_closed: true }));
    expect(all.sessions.map((x: { id: string }) => x.id)).toEqual([a.id, b.id]);
    const one = JSON.parse(await m.mcpHost.call(a.id, "list_sessions", { include_closed: true, limit: 1 }));
    expect(one.more).toContain("1 more");
    (m as any).patch(running, { status: "idle" }, false);
  }, 30_000);
});
