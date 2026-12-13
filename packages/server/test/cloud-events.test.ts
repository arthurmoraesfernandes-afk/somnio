import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudSessionId } from "@somnio/protocol";
import { afterEach, describe, expect, it } from "vitest";

import { claudeAccount, claudeCloudApi, eventRecords, eventsTurnEnded } from "../src/cloud-events.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { SessionManager } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
import { Store } from "../src/store.js";
import { TerminalManager } from "../src/terminals.js";
import { signIn, startFakeSessionsApi } from "./fixtures/fake-sessions-api.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fake = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
let api: Awaited<ReturnType<typeof startFakeSessionsApi>> | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  terms?.shutdown();
  await api?.close();
  mgr = undefined;
  terms = undefined;
  api = undefined;
});

/** A signed-in Claude Code agent whose cloud is fake-cloud.mjs, read back through the fake events endpoint. */
async function setup(opts: { store?: Store; conf?: string; signedIn?: boolean } = {}) {
  const conf = opts.conf ?? fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
  if (opts.signedIn !== false) signIn(conf);
  api ??= await startFakeSessionsApi(conf);
  claudeCloudApi.base = api.url;
  const store = opts.store ?? tempStore();
  store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
  const m = new SessionManager(store);
  mgr = m;
  terms ??= new TerminalManager(() => undefined);
  m.terminals = terms;
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  m.cloudClone = async () => clone;
  const state = path.join(conf, "fake-cloud-state.json");
  const edit = (fn: (s: any) => void) => {
    const s = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : { prompts: [] };
    fn(s);
    fs.writeFileSync(state, JSON.stringify(s));
  };
  const copies = () => (fs.existsSync(path.join(conf, "fake-cloud-copies")) ? Number(fs.readFileSync(path.join(conf, "fake-cloud-copies"), "utf8")) : 0);
  return { m, conf, store, edit, copies };
}

const texts = async (id: string, type: string) => (await mgr!.open(id)).items.filter((i) => i.type === type).map((i) => (i as { text: string }).text);

describe("cloud sessions read from their events", () => {
  it("reads events in either shape, without a subagent's own, and knows a finished turn", () => {
    const recs = eventRecords([
      { type: "user", uuid: "u1", message: { role: "user", content: "hi" }, parent_tool_use_id: null },
      // The shape the session tools list: keyed by kind, the SDK message inside.
      { created_at: "2026-01-01T00:00:00Z", assistant: { uuid: "a1", internal_anthropic_catchall: { message: { role: "assistant", content: [{ type: "text", text: "yo" }] }, parent_tool_use_id: null } } },
      { assistant: { uuid: "s1", internal_anthropic_catchall: { message: { role: "assistant", content: [{ type: "text", text: "sub" }] }, parent_tool_use_id: "toolu_1" } } },
      { type: "stream_event", uuid: "x" },
      { result: { uuid: "r1", internal_anthropic_catchall: { subtype: "success" } } },
    ]);
    expect(recs.map((r) => [r.type, r.uuid])).toEqual([
      ["user", "u1"],
      ["assistant", "a1"],
      ["result", "r1"],
    ]);
    expect(recs[1].timestamp).toBe("2026-01-01T00:00:00Z");
    expect(eventsTurnEnded(recs)).toBe(true);
    expect(eventsTurnEnded(recs.slice(0, 2))).toBe(false);
  });

  it("knows a cloud session link however it was pasted, and nothing else", () => {
    for (const t of ["https://claude.ai/code/session_01AB3vW16ks8BzCxq2TzpLoQ", " claude.ai/code/session_01AB3vW16ks8BzCxq2TzpLoQ?from=x\r\n", "<https://www.claude.ai/code/session_01AB3vW16ks8BzCxq2TzpLoQ>", "session_01AB3vW16ks8BzCxq2TzpLoQ"])
      expect(cloudSessionId(t)).toBe("session_01AB3vW16ks8BzCxq2TzpLoQ");
    expect(cloudSessionId("look at https://claude.ai/code/session_01AB3vW16ks8BzCxq2TzpLoQ")).toBeUndefined();
    expect(cloudSessionId("https://example.com/code/session_01AB3vW16ks8BzCxq2TzpLoQ")).toBeUndefined();
  });

  it("reads only Somnio's own Claude home, and no expired sign-in", () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    expect(claudeAccount({})).toBeUndefined();
    expect(claudeAccount({ CLAUDE_CONFIG_DIR: conf })).toBeUndefined();
    fs.writeFileSync(path.join(conf, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: Date.now() - 1 } }));
    expect(claudeAccount({ CLAUDE_CONFIG_DIR: conf })).toBeUndefined();
    fs.writeFileSync(path.join(conf, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: Date.now() + 3600_000 } }));
    fs.writeFileSync(path.join(conf, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-1" } }));
    expect(claudeAccount({ CLAUDE_CONFIG_DIR: conf })).toEqual({ token: "t", org: "org-1" });
  });

  it("shows the whole conversation, thinking included, across pages, without taking copies", async () => {
    const { m, copies, edit } = await setup();
    // A session that runs with summaries from its start (its repository's settings can say so).
    edit((st) => (st.displays = [{ from: 0, display: "summarized" }]));
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "LONG fix it", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:LONG fix it"), 15_000);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const replies = await texts(s.id, "assistant");
    expect(replies).toHaveLength(251);
    expect(replies.slice(0, 2)).toEqual(["part:0", "part:1"]);
    expect(replies).not.toContain("subagent noise");
    expect(await texts(s.id, "thinking")).toEqual([expect.stringContaining("thought:LONG fix it")]);
    expect(await texts(s.id, "user")).toEqual(["LONG fix it"]);
    // Paged back from the newest, then only what came after.
    expect(api!.requests.some((q) => q.before_id)).toBe(true);
    expect(api!.requests.some((q) => q.after_id)).toBe(true);
    expect(copies()).toBe(0);
    // A follow-up: each reply once, in order.
    await m.send(s.id, "and a test");
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:and a test"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await texts(s.id, "assistant")).slice(-2)).toEqual(["reply:LONG fix it", "reply:and a test"]);
    expect(await texts(s.id, "user")).toEqual(["LONG fix it", "and a test"]);
    expect(copies()).toBe(0);
  }, 30_000);

  it("asks the cloud session for thinking summaries, so they show live and after a restart", async () => {
    const first = await setup();
    const s = await first.m.create({ agentId: "claude", cwd: process.cwd(), prompt: "think hard", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:think hard"), 15_000);
    await waitFor(() => api!.controls.length === 1);
    await waitFor(async () => (await first.m.open(s.id)).summary.status === "idle");
    // The SDK control request that sets the display alone (the budget stays the session's own), to this session, signed in.
    const nativeId = (await first.m.open(s.id)).summary.nativeId;
    expect(api!.controls[0]!.url).toBe(`/v1/sessions/${nativeId}/events`);
    expect(api!.controls[0]!.headers).toMatchObject({ authorization: "Bearer test-token" });
    expect(api!.controls[0]!.body.events[0]).toMatchObject({ type: "control_request", session_id: nativeId, request: { subtype: "set_max_thinking_tokens", thinking_display: "summarized" } });
    expect(api!.controls[0]!.body.events[0].request).not.toHaveProperty("max_thinking_tokens");
    expect(typeof api!.controls[0]!.body.events[0].request_id).toBe("string");
    // The first message was queued by --cloud before the session was known: its turn kept the cloud's own (empty) display.
    expect(await texts(s.id, "thinking")).toEqual([]);
    // Sent again before each later message (a session that slept may have dropped it), so that turn has its summary.
    await first.m.send(s.id, "and more");
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:and more"));
    expect(api!.controls).toHaveLength(2);
    expect(await texts(s.id, "thinking")).toEqual(["thought:and more"]);
    await waitFor(async () => (await first.m.open(s.id)).summary.status === "idle");
    await first.m.shutdown();
    // Reopened after a restart: the thinking is read back from the events.
    const again = await setup({ store: new Store(first.store.dataDir), conf: first.conf });
    again.m.resumeCloud(0);
    await waitFor(async () => (await again.m.open(s.id)).summary.live, 15_000);
    await waitFor(async () => (await texts(s.id, "thinking")).length === 1, 15_000);
    expect(await texts(s.id, "thinking")).toEqual(["thought:and more"]);
  }, 40_000);

  it("keeps the thinking display the agent's args pick, sends none with thinking off, and leaves a refusing cloud alone", async () => {
    const { m, store, conf, edit } = await setup();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake, "--thinking-display", "omitted"], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const a = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "quiet", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(a.id, "assistant")).includes("reply:quiet"), 15_000);
    await waitFor(() => api!.controls.length === 1);
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await m.send(a.id, "still quiet");
    await waitFor(async () => (await texts(a.id, "assistant")).includes("reply:still quiet"));
    expect(api!.controls.map((c) => c.body.events[0].request.thinking_display)).toEqual(["omitted", "omitted"]);
    expect(await texts(a.id, "thinking")).toEqual([]);
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    // Thinking off: nothing to display, nothing sent.
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake, "--thinking", "disabled"], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const b = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "no thinking", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(b.id, "assistant")).includes("reply:no thinking"), 15_000);
    await m.send(b.id, "none still");
    await waitFor(async () => (await texts(b.id, "assistant")).includes("reply:none still"));
    expect(api!.controls).toHaveLength(2);
    await waitFor(async () => (await m.open(b.id)).summary.status === "idle");
    // Refused: the messages still go, and the refusing cloud isn't asked again on every message.
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    edit((st) => (st.controlStatus = 403));
    const c = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "refused", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(c.id, "assistant")).includes("reply:refused"), 15_000);
    await waitFor(() => api!.controls.length === 3);
    await waitFor(async () => (await m.open(c.id)).summary.status === "idle");
    await m.send(c.id, "refused again");
    await waitFor(async () => (await texts(c.id, "assistant")).includes("reply:refused again"));
    expect(api!.controls).toHaveLength(3);
  }, 40_000);

  it("follows a turn until its result, however long it runs, and turns started elsewhere", async () => {
    const { m, edit } = await setup();
    edit((st) => (st.displays = [{ from: 0, display: "summarized" }]));
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "HOLD on", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(s.id, "thinking")).length === 1);
    // Many polls without a result: still running.
    const reads = api!.requests.length;
    await waitFor(() => api!.requests.length > reads + 10);
    expect((await m.open(s.id)).summary.status).toBe("running");
    edit((st) => (st.release = true));
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:HOLD on"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // Someone types into the session on its page: Somnio picks it up while idle.
    edit((st) => st.prompts.push("from the app"));
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:from the app"), 15_000);
    expect(await texts(s.id, "user")).toEqual(["HOLD on", "from the app"]);
  }, 30_000);

  it("falls back to a copy when the events endpoint refuses, or there is no sign-in", async () => {
    const { m, edit, copies } = await setup();
    edit((st) => (st.eventsStatus = 403));
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "fix the bug", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:fix the bug"));
    expect(copies()).toBeGreaterThan(0);
    expect(await texts(s.id, "thinking")).toEqual([]);
  }, 20_000);

  it("follows the cloud sessions it was following again after a restart, but not one the person closed", async () => {
    const first = await setup();
    const a = await first.m.create({ agentId: "claude", cwd: process.cwd(), prompt: "one", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(a.id, "assistant")).includes("reply:one"));
    await waitFor(async () => (await first.m.open(a.id)).summary.status === "idle");
    await first.m.shutdown();
    // The cloud went on meanwhile.
    first.edit((st) => st.prompts.push("while Somnio was closed"));
    const again = await setup({ store: new Store(first.store.dataDir), conf: first.conf });
    expect((await again.m.open(a.id)).summary.status).toBe("closed");
    again.m.resumeCloud(0);
    await waitFor(async () => (await texts(a.id, "assistant")).includes("reply:while Somnio was closed"), 15_000);
    await waitFor(async () => (await again.m.open(a.id)).summary.live);
    expect((await again.m.open(a.id)).summary.cloud?.reattach).toBeUndefined();
    // Closed by the person: stays closed through the next restart.
    await again.m.close(a.id);
    await again.m.shutdown();
    const third = await setup({ store: new Store(first.store.dataDir), conf: first.conf });
    third.m.resumeCloud(0);
    await new Promise((r) => setTimeout(r, 300));
    expect((await third.m.open(a.id)).summary).toMatchObject({ status: "closed", live: false });
  }, 40_000);

  it("waits out a busy events endpoint instead of taking copies", async () => {
    const { m, edit, copies } = await setup();
    edit((st) => (st.eventsStatus = 503));
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "busy", cloud: { repo: "octo/repo" } });
    await waitFor(() => api!.requests.length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(copies()).toBe(0);
    edit((st) => delete st.eventsStatus);
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:busy"), 15_000);
    expect(copies()).toBe(0);
  }, 30_000);

  it("keeps a session to follow again when Somnio stops before it was followed", async () => {
    const first = await setup();
    const a = await first.m.create({ agentId: "claude", cwd: process.cwd(), prompt: "one", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await first.m.open(a.id)).summary.status === "idle" && (await texts(a.id, "assistant")).includes("reply:one"));
    await first.m.shutdown();
    // Started and stopped again before the resume ran.
    const second = await setup({ store: new Store(first.store.dataDir), conf: first.conf });
    await second.m.shutdown();
    first.edit((st) => st.prompts.push("later"));
    const third = await setup({ store: new Store(first.store.dataDir), conf: first.conf });
    third.m.resumeCloud(0);
    await waitFor(async () => (await texts(a.id, "assistant")).includes("reply:later"), 15_000);
  }, 40_000);

  it("attaches a lone link whatever the composer's toggles, with the session's own title", async () => {
    const { m, edit, store } = await setup();
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: {}, enabled: true });
    edit((st) => {
      st.prompts.push("started on the web");
      st.title = "Somnio release automation";
    });
    // Cloud off, another agent picked, the link pasted with a line break.
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: "https://claude.ai/code/session_01AB3vVzftPSLaR4rps1sMmr\n" });
    expect(s).toMatchObject({ agentId: "claude", nativeId: "session_01AB3vVzftPSLaR4rps1sMmr" });
    await waitFor(async () => (await texts(s.id, "assistant")).includes("reply:started on the web"));
    await waitFor(async () => (await m.open(s.id)).summary.title === "Somnio release automation");
    // Nothing was sent to it: the link isn't a message.
    expect(await texts(s.id, "user")).toEqual(["started on the web"]);
  }, 30_000);

  it("names an attached session after its first message when its title can't be read", async () => {
    const { m, edit } = await setup({ signedIn: false });
    edit((st) => st.prompts.push("ship the release"));
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "session_01AB3vW1agtFoSuScg7bThyD", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.title === "ship the release");
  }, 30_000);

  it("attaches a link to a session Somnio started to that same session", async () => {
    const { m } = await setup();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "made here", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await texts(s.id, "assistant")).includes("reply:made here"));
    await m.close(s.id);
    const again = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "https://claude.ai/code/session_01TESTabcdEFGH" });
    expect(again.id).toBe(s.id);
    await waitFor(async () => (await m.open(s.id)).summary.live);
    expect(m.list().filter((x) => x.nativeId === "session_01TESTabcdEFGH")).toHaveLength(1);
    expect((await m.open(s.id)).summary.title).toBe("made here");
  }, 30_000);

  it("lets a session attach a cloud session by its link, without a repository, and only once", async () => {
    const { m, edit } = await setup();
    edit((st) => st.prompts.push("started on the web"));
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "lead", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    await expect(m.mcpHost.call(lead.id, "start_session", { session: "not a link" })).rejects.toThrow(/link/);
    const out = JSON.parse(String(await m.mcpHost.call(lead.id, "start_session", { session: "https://claude.ai/code/session_01WEBabcdEFGH" })));
    const s = await m.open(out.session_id);
    expect(s.summary).toMatchObject({ nativeId: "session_01WEBabcdEFGH", nestedUnder: lead.id, cloud: { url: "https://claude.ai/code/session_01WEBabcdEFGH" } });
    expect(s.summary.cloud?.repo).toBeUndefined();
    await waitFor(async () => (await texts(out.session_id, "assistant")).includes("reply:started on the web"));
    // The same link again: the session Somnio has, followed again, not a second one.
    await m.close(out.session_id);
    const again = JSON.parse(String(await m.mcpHost.call(lead.id, "start_session", { session: "session_01WEBabcdEFGH" })));
    expect(again.session_id).toBe(out.session_id);
    await waitFor(async () => (await m.open(out.session_id)).summary.live);
    expect(m.list().filter((x) => x.nativeId === "session_01WEBabcdEFGH")).toHaveLength(1);
  }, 30_000);

  it("nests cloud sessions that a Somnio cloud session started elsewhere under it, once, as cloud sessions", async () => {
    const { m, edit, store, conf } = await setup();
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "lead", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    expect((await m.open(lead.id)).summary.nativeId).toBe("session_01TESTabcdEFGH");
    edit((st) => {
      st.sessionsList = [
        { id: "session_01CHILDabcdEF", title: "Prompt research", parent_session_id: "session_01TESTabcdEFGH", session_status: "SESSION_STATUS_RUNNING", created_at: "2026-12-12T04:28:18Z" },
        { id: "session_01OTHERabcdEF", title: "Not ours", parent_session_id: "session_01SOMEONEELSE", session_status: "SESSION_STATUS_RUNNING" },
        { id: "session_01LONEabcdEFG", title: "Top level" },
        { id: "session_01GONEabcdEFG", title: "Archived child", parent_session_id: "session_01TESTabcdEFGH", session_status: "SESSION_STATUS_ARCHIVED" },
      ];
    });
    expect(await m.discoverCloudChildren(true)).toBe(1);
    const child = m.list().find((x) => x.nativeId === "session_01CHILDabcdEF")!;
    expect(child).toMatchObject({ nestedUnder: lead.id, origin: "cloud", title: "Prompt research", cloud: { url: "https://claude.ai/code/session_01CHILDabcdEF" } });
    expect(m.list().some((x) => ["session_01OTHERabcdEF", "session_01LONEabcdEFG", "session_01GONEabcdEFG"].includes(x.nativeId ?? ""))).toBe(false);
    // Bounded: within the interval nothing is listed again, and a forced pass attaches nothing twice.
    const lists = () => api!.requests.filter((r) => r.list).length;
    const n = lists();
    expect(await m.discoverCloudChildren()).toBe(0);
    expect(lists()).toBe(n);
    expect(await m.discoverCloudChildren(true)).toBe(0);
    expect(m.list().filter((x) => x.nativeId === "session_01CHILDabcdEF")).toHaveLength(1);
    // Deleted by the person: it stays deleted, also after a restart.
    await m.delete(child.id);
    await m.shutdown();
    const again = await setup({ store: new Store(store.dataDir), conf });
    expect(await again.m.discoverCloudChildren(true)).toBe(0);
    expect(again.m.list().some((x) => x.nativeId === "session_01CHILDabcdEF")).toBe(false);
  }, 30_000);

  it("runs the requests of a turn that started and ended elsewhere between two reads", async () => {
    const { m, edit, conf } = await setup();
    m.mcp = new McpServer(m.mcpHost, "1");
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "hello", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(s.id, "assistant")).some((t) => t.startsWith("reply:hello")));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // A turn the cloud ran on its own (its page, a background task) that asks Somnio for something.
    edit((st) => st.prompts.push("ASK_SOMNIO from the app"));
    // Run here: the call shows its result, and the answer goes to the cloud.
    const call = await waitFor(async () => (await m.open(s.id)).items.find((i) => i.type === "tool" && i.status === "done"), 15_000);
    expect(call).toMatchObject({ name: "mcp__somnio__list_agents" });
    const sent = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[];
    await waitFor(() => sent().some((p) => /^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] list_agents\n/.test(p)), 15_000);
  }, 30_000);

  it("runs and answers the requests of two turns that started elsewhere between two reads, one answer per round, in order", async () => {
    const { m, edit, conf } = await setup();
    m.mcp = new McpServer(m.mcpHost, "1");
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "hello", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await texts(s.id, "assistant")).some((t) => t.startsWith("reply:hello")));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await waitFor(async () => (await m.open(s.id)).summary.cloud?.handled !== undefined);
    edit((st) => st.prompts.push("ASK_SOMNIO first from the app", "ASK_SOMNIO second from the app"));
    const sent = () => (JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[]).filter((p) => p.startsWith("<somnio-result>"));
    await waitFor(() => sent().length === 2, 20_000);
    await waitFor(async () => (await m.open(s.id)).items.filter((i) => i.type === "tool" && i.status === "done").length === 2, 15_000);
    const calls = (await m.open(s.id)).items.filter((i) => i.type === "tool");
    expect(calls.map((c) => (c as { status: string }).status)).toEqual(["done", "done"]);
    expect(sent().every((p) => /^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] list_agents\n/.test(p) && !p.includes("[2]"))).toBe(true);
  }, 40_000);

  it("starts cloud sessions from an attached session on the repository its cloud record names", async () => {
    const { m, edit } = await setup();
    m.mcp = new McpServer(m.mcpHost, "1");
    edit((st) => {
      st.prompts.push("lead from the web");
      st.repo = "octo/lead";
    });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "https://claude.ai/code/session_01AB3vVzftPSLaR4rps1sMmr" });
    expect(lead.cloud?.repo).toBeUndefined();
    await waitFor(async () => (await m.open(lead.id)).summary.cloud?.sourceRepo === "octo/lead");
    const out = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { agent: "claude", prompt: "a thread", cloud: true }));
    expect(out.error).toBeUndefined();
    expect((await m.open(out.session_id)).summary.cloud?.repo).toBe("octo/lead");
  }, 30_000);
});
