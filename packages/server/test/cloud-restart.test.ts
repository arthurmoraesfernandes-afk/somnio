import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";
import { cloudPolling } from "../src/drivers/cloud.js";
import { SessionManager } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
import { TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fake = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  terms?.shutdown();
  mgr = undefined;
  terms = undefined;
});

/**
 * A Claude Code with a cloud whose reads after a restart put a few more items before the conversation
 * (as another source of the same conversation may), so every position moves; Somnio's results reached
 * it mid-turn (FAKE_QUEUED), so the read can't tell which rounds they answered. `ran` lists every
 * request Somnio's tools got, across restarts; `gate` holds requests while it is set.
 */
function restartable(env: Record<string, string> = { FAKE_QUEUED: "1" }) {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
  const store = tempStore();
  store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, ...env }, enabled: true });
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  const ran: string[] = [];
  const ctl: { gate?: Promise<void> } = {};
  const start = () => {
    const m = (mgr = new SessionManager(store));
    m.terminals = terms = new TerminalManager(() => undefined);
    const mcp = new McpServer(m.mcpHost, "1");
    const handle = mcp.handle.bind(mcp);
    mcp.handle = async (caller, msg) => {
      if ((msg as { method?: string }).method === "tools/call") {
        ran.push(JSON.stringify((msg as { params?: unknown }).params));
        if (ctl.gate) await ctl.gate;
      }
      return handle(caller, msg);
    };
    m.mcp = mcp;
    m.cloudClone = async () => clone;
    return m;
  };
  const restart = async (m: SessionManager) => {
    await m.shutdown();
    terms?.shutdown();
    shift(4);
    return start();
  };
  /** How many items later reads put before the conversation. */
  const shift = (n: number) => fs.writeFileSync(path.join(conf, "fake-cloud-shift"), String(n));
  const prompts = () => (JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as unknown[]).filter((p): p is string => typeof p === "string");
  const results = () => prompts().filter((p) => p.startsWith("<somnio-result>"));
  return { start, restart, shift, ran, ctl, results };
}

const answeredReplies = (items: TranscriptItem[]) => items.filter((i) => i.type === "assistant" && i.text.startsWith("reply:<somnio-result>")).length;

describe("cloud requests across a restart", () => {
  it("never runs a request again after a restart that moved every position", async () => {
    const t = restartable();
    let m = t.start();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO first", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 1, 30_000);
    await m.send(s.id, "ASK_SOMNIO second");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 2, 30_000);
    expect(t.ran).toHaveLength(2);
    expect(t.results()).toHaveLength(2);
    m = await t.restart(m);
    // Followed again: the conversation is read back with every request in a new place.
    await (m as any).ensureStarted((m as any).sessions.get(s.id));
    await waitFor(async () => (await m.open(s.id)).summary.cloud!.handled! > 5, 20_000);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 20_000);
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.ran).toHaveLength(2);
    expect(t.results()).toHaveLength(2);
    // A new request still runs, once.
    await m.send(s.id, "ASK_SOMNIO third");
    await waitFor(() => t.results().length === 3, 30_000);
    expect(t.ran).toHaveLength(3);
  }, 90_000);

  it("runs an identical request that a later read places where an identical older one was", async () => {
    const t = restartable();
    let m = t.start();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO first", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 1, 30_000);
    await m.send(s.id, "ASK_SOMNIO second");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 2, 30_000);
    m = await t.restart(m);
    await (m as any).ensureStarted((m as any).sessions.get(s.id));
    await waitFor(async () => (await m.open(s.id)).summary.cloud!.handled! > 5, 20_000);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 20_000);
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.ran).toHaveLength(2);
    const old = (await m.open(s.id)).items.filter((i) => i.type === "tool").map((i) => i.id);
    // Later reads put one item before the conversation: the same request, in the same words, lands
    // where the second one was read after the restart, and Somnio's record there is that one's.
    t.shift(1);
    await m.send(s.id, "ASK_SOMNIO third");
    const answer = await waitFor(() => t.results()[2], 30_000);
    expect(answer).toMatch(/^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] list_agents\n/);
    expect(old).toContain((m as any).sessions.get(s.id).driver.relayRounds().flat().at(-1));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 20_000);
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.ran).toHaveLength(3);
    expect(t.results()).toHaveLength(3);
  }, 90_000);

  it("never runs again a request that was running when Somnio stopped, and says its answer was lost", async () => {
    const t = restartable();
    let m = t.start();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:ready", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.some((i) => i.type === "assistant"), 20_000);
    // Somnio stops while the request is running: it never finishes there.
    t.ctl.gate = new Promise(() => undefined);
    await m.send(s.id, "ASK_SOMNIO midway");
    await waitFor(() => t.ran.length === 1, 20_000);
    m = await t.restart(m);
    t.ctl.gate = undefined;
    await (m as any).ensureStarted((m as any).sessions.get(s.id));
    const sent = await waitFor(() => t.results()[0], 20_000);
    expect(sent).toContain("Not answered: Somnio stopped");
    await waitFor(async () => (await m.open(s.id)).summary.cloud?.answering === undefined, 20_000);
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.ran).toHaveLength(1);
    expect(t.results()).toHaveLength(1);
  }, 60_000);

  it("answers a new request after a restart whose reads place items differently, and never answers old rounds again", async () => {
    // Results reach the cloud as turns of their own, so a read after the restart shows old rounds answered.
    const t = restartable({});
    let m = t.start();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO first", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 1, 30_000);
    await m.send(s.id, "ASK_SOMNIO second");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 2, 30_000);
    expect(t.results()).toHaveLength(2);
    m = await t.restart(m);
    await (m as any).ensureStarted((m as any).sessions.get(s.id));
    await waitFor(async () => (await m.open(s.id)).summary.cloud!.handled! > 7, 20_000);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 20_000);
    await new Promise((r) => setTimeout(r, 1000));
    // The old rounds, read back in new places with their answers, ran and were answered then.
    expect(t.ran).toHaveLength(2);
    expect(t.results()).toHaveLength(2);
    // Later reads place items as before the restart: cloud.handled now sits past where new replies land,
    // and a new request takes the position of an old one Somnio answered.
    t.shift(0);
    await m.send(s.id, 'SAY:Checking the agents.\n<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>');
    const answer = await waitFor(() => t.results()[2], 30_000);
    expect(answer).toMatch(/^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] list_agents\n/);
    expect(t.ran).toHaveLength(3);
    // And the next one too, once.
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 20_000);
    await m.send(s.id, 'SAY:Once more.\n<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>');
    await waitFor(() => t.results().length === 4, 30_000);
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.ran).toHaveLength(4);
    expect(t.results()).toHaveLength(4);
    expect(t.results().some((r) => r.includes("(failed)"))).toBe(false);
  }, 90_000);

  it("runs a new request a later turn came after, when its read places it at or below handled", async () => {
    const t = restartable({});
    let m = t.start();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO first", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 1, 30_000);
    await m.send(s.id, "ASK_SOMNIO second");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && answeredReplies((await m.open(s.id)).items) === 2, 30_000);
    m = await t.restart(m);
    await (m as any).ensureStarted((m as any).sessions.get(s.id));
    await waitFor(async () => (await m.open(s.id)).summary.cloud!.handled! > 7, 20_000);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 20_000);
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.ran).toHaveLength(2);
    t.shift(0);
    // A message reaches the cloud before Somnio takes up the request: a later turn comes after it, at a
    // position at or below cloud.handled, so the read settles it as not run.
    const run = (m as any).runCloudRequests;
    (m as any).runCloudRequests = () => Promise.resolve();
    await m.send(s.id, 'SAY:Listing the agents again.\n<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>');
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.filter((i) => i.type === "tool").length === 3, 20_000);
    await m.send(s.id, "SAY:Meanwhile.");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.filter((i) => i.type === "tool").at(-1)?.status === "error", 20_000);
    (m as any).runCloudRequests = run;
    await (m as any).runCloudRequests((m as any).sessions.get(s.id));
    const answer = await waitFor(() => t.results()[2], 30_000);
    expect(answer).toMatch(/^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] list_agents\n/);
    expect(answer).not.toContain("Not run");
    expect(t.ran).toHaveLength(3);
    // And only once.
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 20_000);
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.ran).toHaveLength(3);
    expect(t.results()).toHaveLength(3);
  }, 90_000);
});
