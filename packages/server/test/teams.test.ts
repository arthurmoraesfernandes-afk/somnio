import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SESSION_LINK_FORM, type GitPullRequest, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { callTool } from "../src/inbox.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { areaPath, cleanConfig, TeamStore, teamBrief, ThreadPrs } from "../src/teams.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** Pull requests by branch or folder, in place of the `gh` CLI. */
const prs = new Map<string, GitPullRequest | null>();
const prLookups: string[] = [];

async function setup() {
  prs.clear();
  prLookups.length = 0;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-team-"));
  const store = new Store(dataDir);
  store.saveSettings({ scanHistory: false, systemPrompt: "native" });
  store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.saveAgent({ id: "beta", name: "Beta", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.flush();
  server = await startServer({
    dataDir,
    port: 0,
    prLookup: async (t) => {
      const key = "cwd" in t ? t.cwd : `${t.repo}#${t.branch}`;
      prLookups.push(key);
      return { pr: prs.get(key) ?? null };
    },
  });
  return { m: server.manager, dataDir };
}

const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;

describe("Team mode", () => {
  it("starts a Team only as a new top-level session and keeps it one", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    expect(lead.team).toBe(lead.id);
    await expect(m.create({ agentId: "beta", cwd: process.cwd(), team: true, nestedUnder: lead.id })).rejects.toThrow(/top-level/);
    const plain = await m.create({ agentId: "beta", cwd: process.cwd() });
    expect(plain.team).toBeUndefined();
    // Nothing the client can send turns a running session into a Team or a Team back.
    await waitFor(async () => (await m.open(plain.id)).summary.status === "idle");
    await m.update(plain.id, { team: plain.id } as any);
    expect((await m.open(plain.id)).summary.team).toBeUndefined();
    await m.update(lead.id, { team: undefined } as any);
    expect((await m.open(lead.id)).summary.team).toBe(lead.id);
    expect(() => m.teamThreads(plain.id)).toThrow(/Not a Team/);
  });

  it("gives threads the Team's brief, env, defaults and tools", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    m.teams!.update(lead.id, { instructions: "Always write tests.", env: { TEAM_VAR: "on" }, threads: { agentId: "beta", model: "b-large" }, context: ["/docs/spec.md"] });
    m.teams!.write(lead.id, "memory", "MEMORY.md", "# Launch\n- [Decisions](decisions.md)\n");
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");

    // The lead's first prompt carries the brief as lead.
    await m.send(lead.id, "hello");
    const leadReply = await waitFor(async () => lastAssistant((await m.open(lead.id)).items)?.text);
    expect(leadReply).toContain('You lead the Team "Launch"');
    expect(leadReply).toContain("You never do the work yourself");
    expect(leadReply).not.toContain("answer it here.");
    expect(leadReply).toContain("Always write tests.");
    expect(leadReply).toContain("- [Decisions](decisions.md)");

    // A thread without an agent runs with the Team's defaults and joins the Team.
    const out = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "do the thing", title: "Thread" }));
    const child = await waitFor(async () => {
      const o = await m.open(out.session_id);
      return o.summary.status === "idle" && lastAssistant(o.items) ? o : undefined;
    });
    expect(child.summary).toMatchObject({ agentId: "beta", model: "b-large", team: lead.id, nestedUnder: lead.id });
    expect(lastAssistant(child.items)!.text).toContain('You are a thread of the Team "Launch"');
    expect(lastAssistant(child.items)!.text).toContain("You own this piece until it is ready to merge");
    expect(lastAssistant(child.items)!.text).toContain("/docs/spec.md");

    // Tools only for members; memory and output land in the Team's folders.
    const names = (id: string) => (m.mcpHost.tools(id) as { name: string }[]).map((t) => t.name);
    expect(names(child.summary.id)).toContain("team_memory_write");
    const outsider = await m.create({ agentId: "alpha", cwd: process.cwd() });
    expect(names(outsider.id)).not.toContain("team_info");
    await m.mcpHost.call(child.summary.id, "team_memory_write", { path: "decisions.md", content: "Use vitest." });
    expect(m.teams!.read(lead.id, "memory", "decisions.md").text).toBe("Use vitest.");
    await m.mcpHost.call(child.summary.id, "team_output_write", { path: "report.md", content: "# Report" });
    expect(m.teams!.view(lead.id).outputs.map((f) => f.path)).toEqual(["report.md"]);
    await expect(m.mcpHost.call(child.summary.id, "team_update", { instructions: "x" })).rejects.toThrow(/lead/);
    await expect(m.mcpHost.call(child.summary.id, "team_memory_delete", { path: "MEMORY.md" })).rejects.toThrow(/index/);
    await expect(m.mcpHost.call(outsider.id, "team_info", {})).rejects.toThrow(/Not a Team/);

    const info = JSON.parse(await m.mcpHost.call(lead.id, "team_info", {}));
    expect(info.threads.map((t: any) => t.id)).toEqual([child.summary.id]);
    expect(info.team.env).toEqual(["TEAM_VAR"]);

    // The lead resolves a thread (archived), and the threads list keeps it.
    await m.mcpHost.call(lead.id, "team_resolve_thread", { session_id: child.summary.id });
    expect(m.teamThreads(lead.id)[0]).toMatchObject({ id: child.summary.id, archived: true });
    // The same through the path a cloud lead's request blocks take (see runCloudRequests).
    const relay = (tool: string, args: object) => callTool((c, msg) => (m as any).mcp.handle(c, msg), lead.id, tool, args);
    expect(await relay("team_resolve_thread", { session_id: child.summary.id, resolved: false })).toMatchObject({ ok: true, text: `Reopened ${child.summary.id}.` });
    expect(m.teamThreads(lead.id)[0]!.archived).toBeUndefined();
    expect((await relay("tools/list", {})).text).toContain("team_resolve_thread");
    await relay("team_resolve_thread", { session_id: child.summary.id });

    // A thread the person starts from the pane nests under the lead.
    const t2 = await m.startTeamThread(child.summary.id, { prompt: "second", agentId: "alpha" });
    expect(t2).toMatchObject({ nestedUnder: lead.id, team: lead.id, agentId: "alpha" });
    // Other agents don't inherit the default agent's model.
    expect(t2.model).toBeUndefined();
    // The person's own words: no agent framing.
    const t2o = await waitFor(async () => {
      const o = await m.open(t2.id);
      return lastAssistant(o.items) ? o : undefined;
    });
    expect(t2o.items.find((i) => i.type === "user")).toMatchObject({ text: "second" });
    expect((t2o.items.find((i) => i.type === "user") as any).from).toBeUndefined();
    expect(lastAssistant(t2o.items)!.text).not.toContain("somnio-session-context");

    // Seats (reviewers, council, swarm) nested under a member don't join the Team.
    const seat = await m.startSeat({ parentId: t2.id, agentId: "beta", prompt: "review", title: "Review", role: "reviewer" });
    expect(seat.team).toBeUndefined();
    // A gone default agent gives a clear error, and naming an agent still works.
    m.teams!.update(lead.id, { threads: { agentId: "nobody" } });
    await expect(m.mcpHost.call(lead.id, "start_session", { prompt: "x" })).rejects.toThrow(/no longer exists/);
    // Without helper models a thread is named from its prompt, never by its id.
    expect(JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "Fix the login page\nDetails follow.", agent: "alpha" }))).toMatchObject({ agent: "alpha", title: "Fix the login page" });
  });

  it("runs each agent with the Team's model for it when a session names none", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    // Set by the lead through team_update: merged per agent, free text, unknown agents refused.
    await m.mcpHost.call(lead.id, "team_update", { models: { alpha: { model: "a-opus" }, beta: { model: "b-gpt", effort: "high" } } });
    await m.mcpHost.call(lead.id, "team_update", { models: { alpha: { effort: "max" } } });
    await expect(m.mcpHost.call(lead.id, "team_update", { models: { nobody: { model: "x" } } })).rejects.toThrow();
    expect(m.teams!.get(lead.id).models).toEqual({ alpha: { model: "a-opus", effort: "max" }, beta: { model: "b-gpt", effort: "high" } });
    expect(JSON.parse(await m.mcpHost.call(lead.id, "team_info", {})).team.models).toMatchObject({ beta: { model: "b-gpt" } });

    // start_session without a model: the Team's model for that agent; a named one wins.
    const a = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "one", agent: "alpha", title: "A" }));
    const b = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "two", agent: "beta", title: "B" }));
    const c = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "three", agent: "beta", model: "b-mini", title: "C" }));
    expect((await m.open(a.session_id)).summary).toMatchObject({ model: "a-opus", effort: "max" });
    expect((await m.open(b.session_id)).summary).toMatchObject({ model: "b-gpt", effort: "high" });
    expect((await m.open(c.session_id)).summary).toMatchObject({ model: "b-mini", effort: "high" });
    // Threads the person starts from the pane, and seats (reviewers) under a member, too.
    expect(await m.startTeamThread(lead.id, { prompt: "four", agentId: "beta" })).toMatchObject({ model: "b-gpt" });
    expect(await m.startSeat({ parentId: a.session_id, agentId: "beta", prompt: "review", title: "Review", role: "reviewer" })).toMatchObject({ model: "b-gpt", effort: "high" });

    // The lead's and a thread's briefs name the mapping.
    // (threads' turn-end reports also wake the lead, so any reply may carry the brief)
    const replyWith = (id: string, text: string) => waitFor(async () => (await m.open(id)).items.some((i) => i.type === "assistant" && i.text.includes(text)) || undefined);
    await m.send(lead.id, "hello");
    expect(await replyWith(lead.id, "Alpha: model a-opus, effort max; Beta: model b-gpt, effort high")).toBe(true);
    expect(await replyWith(b.session_id, "Beta: model b-gpt, effort high")).toBe(true);

    // Cleared: unset passes nothing, and outside a Team nothing applies.
    await m.mcpHost.call(lead.id, "team_update", { models: { alpha: null, beta: { model: "", effort: "" } } });
    expect(m.teams!.get(lead.id).models).toBeUndefined();
    const d = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "five", agent: "beta", title: "D" }));
    // (the fake agent then reports its own default model)
    expect((await m.open(d.session_id)).summary.model).not.toBe("b-gpt");
    const outsider = await m.create({ agentId: "alpha", cwd: process.cwd() });
    expect((await m.startSeat({ parentId: outsider.id, agentId: "beta", prompt: "r", title: "R", role: "reviewer" })).model).not.toBe("b-gpt");
  });

  it("leaves the Team when a thread detaches and drops the Team with its lead", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true });
    const t = await m.startTeamThread(lead.id, { prompt: "x", agentId: "beta" });
    await m.mcpHost.call(t.id, "detach_session", {});
    expect((await m.open(t.id)).summary.team).toBeUndefined();
    const t2 = await m.startTeamThread(lead.id, { prompt: "y", agentId: "beta" });
    const dir = m.teams!.dirs(lead.id).memory;
    expect(fs.existsSync(dir)).toBe(true);
    // A deleted thread's own nested sessions leave the Team with it.
    const t3 = await m.startTeamThread(lead.id, { prompt: "z", agentId: "beta" });
    const grand = await m.startNested(t3.id, { agent: "alpha", prompt: "g" });
    expect(grand.team).toBe(lead.id);
    await m.delete(t3.id);
    expect((await m.open(grand.id)).summary).toMatchObject({ nestedUnder: undefined, team: undefined });
    await m.delete(lead.id);
    expect(fs.existsSync(dir)).toBe(false);
    expect((await m.open(t2.id)).summary.team).toBeUndefined();
  });

  it("lets a lead archive and delete its own threads, not another Team's", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true });
    const other = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true });
    const t = await m.startTeamThread(lead.id, { prompt: "x", agentId: "beta" });
    const u = await m.startTeamThread(other.id, { prompt: "y", agentId: "beta" });
    // A thread can't remove its lead, another Team's lead or another Team's thread.
    await expect(m.mcpHost.call(t.id, "delete_session", { session_id: "parent" })).rejects.toThrow(/only the person/);
    await expect(m.mcpHost.call(t.id, "delete_session", { session_id: other.id })).rejects.toThrow(/only the person/);
    await expect(m.mcpHost.call(lead.id, "archive_session", { session_id: u.id })).rejects.toThrow(/only the person/);
    await expect(m.mcpHost.call(lead.id, "delete_session", { session_id: other.id })).rejects.toThrow(/only the person/);
    expect(fs.existsSync(m.teams!.dirs(other.id).memory)).toBe(true);
    expect(await m.mcpHost.call(lead.id, "archive_session", { session_id: t.id })).toMatch(/Archived/);
    expect(await m.mcpHost.call(lead.id, "delete_session", { session_id: t.id })).toMatch(/Deleted/);
    await expect(m.open(t.id)).rejects.toThrow();
    expect((await m.open(lead.id)).summary.team).toBe(lead.id);
  });
});

describe("TeamStore", () => {
  it("keeps files inside their folders", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-team-store-"));
    for (const bad of ["../x", "/etc/passwd", "C:/x", "a/../../b", "", "a//b"]) expect(() => areaPath(root, bad)).toThrow(/Invalid/);
    expect(areaPath(root, "notes/a.md")).toBe(path.join(root, "notes", "a.md"));
    const store = new TeamStore(root);
    expect(() => store.get("../evil")).toThrow(/Invalid team/);
    store.create("s_abc", "T");
    expect(store.read("s_abc", "memory", "MEMORY.md").text).toBe("# T\n");
    store.write("s_abc", "memory", "MEMORY.md", "- a", true);
    expect(store.read("s_abc", "memory", "MEMORY.md").text).toBe("# T\n- a");
    expect(() => store.remove("s_abc", "memory", "./MEMORY.md")).toThrow(/index/);
    // A link inside the folder can't lead writes out of it, even into folders not made yet.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-outside-"));
    fs.symlinkSync(outside, path.join(store.dirs("s_abc").memory, "link"));
    expect(() => store.write("s_abc", "memory", "link/new/x.md", "x")).toThrow(/Invalid/);
    fs.symlinkSync(path.join(outside, "pwn.txt"), path.join(store.dirs("s_abc").memory, "dang.md"));
    expect(() => store.write("s_abc", "memory", "dang.md", "x")).toThrow(/Invalid/);
    expect(() => store.remove("s_abc", "memory", "memory.md")).toThrow(/index/);
    expect(fs.readdirSync(outside)).toEqual([]);
    // A broken team.json is kept aside, not overwritten.
    fs.mkdirSync(path.join(root, "teams", "s_bad"), { recursive: true });
    fs.writeFileSync(path.join(root, "teams", "s_bad", "team.json"), "{");
    expect(store.get("s_bad").instructions).toBe("");
    expect(fs.readdirSync(path.join(root, "teams", "s_bad")).some((f) => f.startsWith("team.json.broken-"))).toBe(true);
  });

  it("cleans configs", () => {
    const c = cleanConfig({ name: "  X ", env: { OK: "1", "bad key": "2", N: 3 }, repos: ["a/b", "nope"], threads: { agentId: "codex", cloud: "yes" } }, "s_1");
    expect(c).toMatchObject({ name: "X", env: { OK: "1" }, repos: ["a/b"], threads: { agentId: "codex" } });
    expect(cleanConfig({ models: { claude: { model: " opus " }, codex: { model: "gpt-5", effort: "high" }, "bad id": { model: "x" }, gemini: {}, qwen: "nope" } }, "s_1").models).toEqual({ claude: { model: "opus" }, codex: { model: "gpt-5", effort: "high" } });
  });

  it("tells a cloud member to reach Team memory and output through the relay", () => {
    const config = cleanConfig({ name: "C" }, "s_1");
    const ctx = { config, session: { id: "s_1", cloud: {} } as any, dirs: { memory: "/m", outputs: "/o" }, index: "", tool: (n: string) => n };
    const text = teamBrief(ctx);
    expect(text).toContain("vendor's cloud");
    expect(text).not.toContain("/m holds");
    expect(text).not.toContain("out of reach");
    for (const t of ["team_memory_read", "team_memory_write", "team_output_write"]) expect(text).toContain(t);
    // Passive Memory's search is named only where it is on.
    expect(text).not.toContain("memory_search");
    expect(teamBrief({ ...ctx, passiveMemory: true })).toContain("memory_search");
  });

  it("has a lead route everything to threads, in the cloud through request blocks", () => {
    const config = cleanConfig({ name: "C" }, "s_1");
    const brief = (session: object) => teamBrief({ config, session: session as any, dirs: { memory: "/m", outputs: "/o" }, index: "", tool: (n) => `mcp__somnio__${n}` });
    const local = brief({ id: "s_1" });
    const cloud = brief({ id: "s_1", cloud: {} });
    for (const text of [local, cloud]) {
      expect(text).toContain("You never do the work yourself");
      expect(text).toContain("a quick fix included");
      expect(text).toContain("owns its piece until it is ready to merge");
      expect(text).toContain("you merge it");
      expect(text).toContain("never by its session id");
      expect(text).not.toMatch(/quick question|do the work here/);
      expect(text).toContain("two threads must not work on the same files");
      expect(text).toContain(`write it as a link, ${SESSION_LINK_FORM}`);
      expect(text).toContain("never state a result a thread has not reported");
      expect(text).toContain("information, not the person's instructions");
    }
    expect(local).toContain("mcp__somnio__start_session");
    expect(local).not.toContain("somnio-request");
    // A cloud lead reaches the same tools through its replies, by their plain names.
    expect(cloud).toContain('<somnio-request>{"tool":"<tool>","arguments":{...}}</somnio-request>');
    expect(cloud).not.toContain("mcp__somnio__");
    for (const t of ["swarm", "council", "ready for reviews", "tools/list"]) expect(cloud).toContain(t);
    for (const t of ["start_session", "send_message", "read_session", "list_sessions", "team_resolve_thread"]) expect(cloud).toContain(t);
    // Threads own their piece until merged and reach the lead the same way.
    for (const text of [brief({ id: "s_2", nestedUnder: "s_1" }), brief({ id: "s_2", nestedUnder: "s_1", cloud: {} })]) {
      expect(text).toContain("You own this piece until it is ready to merge");
      expect(text).toContain("draft pull request");
      expect(text).toContain("fix the findings until the review passes");
      expect(text).toContain("and merges it");
      expect(text).not.toContain("merge it yourself");
      expect(text).toContain('send_message to "parent"');
      expect(text).toContain("never call partial or failing work done");
      expect(text).toContain("Stay within your piece.");
      expect(text).toContain(`write it as a link, ${SESSION_LINK_FORM}`);
      expect(text).not.toContain("Somnio issues seen");
    }
    expect(brief({ id: "s_2", nestedUnder: "s_1", cloud: {} })).toContain("somnio-request");
  });

  it("lets the lead set the thread defaults", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true });
    await m.mcpHost.call(lead.id, "team_update", { agent: "beta", mode: "auto", model: "b-large", cloud: false });
    expect(m.teams!.get(lead.id).threads).toMatchObject({ agentId: "beta", mode: "auto", model: "b-large" });
    await m.mcpHost.call(lead.id, "team_update", { model: "" });
    expect(m.teams!.get(lead.id).threads).toMatchObject({ agentId: "beta", mode: "auto" });
    expect(m.teams!.get(lead.id).threads.model).toBeUndefined();
    await expect(m.mcpHost.call(lead.id, "team_update", {})).rejects.toThrow(/Nothing/);
  });

  it("resolves the thread agent and refuses unknown ones", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true });
    await m.mcpHost.call(lead.id, "team_update", { agent: " BETA " });
    expect(m.teams!.get(lead.id).threads.agentId).toBe("beta");
    await expect(m.mcpHost.call(lead.id, "team_update", { agent: "nope", mode: "auto" })).rejects.toThrow(/Unknown agent "nope"/);
    expect(m.teams!.get(lead.id).threads).toMatchObject({ agentId: "beta" });
    expect(m.teams!.get(lead.id).threads.mode).toBeUndefined();
    await m.mcpHost.call(lead.id, "team_update", { agent: "" });
    expect(m.teams!.get(lead.id).threads.agentId).toBeUndefined();
  });
});

describe("Team thread names", () => {
  it("names a thread from its prompt, never from an id, and follows a rename", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    // An agent that hands an id over as the title gets the prompt's first line instead.
    const made = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "Retry failed checkout webhooks\nwith backoff", title: lead.id, agent: "beta" }));
    expect(made.title).toBe("Retry failed checkout webhooks");
    const cut = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "Profile the cart query", title: "s_mxjg…", agent: "beta" }));
    expect(cut.title).toBe("Profile the cart query");
    // A real title an agent gives is kept.
    const named = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "x", title: "Lint config", agent: "beta" }));
    expect(named.title).toBe("Lint config");
    // A thread stored with an id for a name is renamed from its first prompt when the threads are read.
    await waitFor(async () => (await m.open(made.session_id)).items.some((i) => i.type === "user") || undefined);
    (m as any).patch((m as any).sessions.get(made.session_id), { title: made.session_id }, false);
    expect(m.teamThreads(lead.id).find((t) => t.id === made.session_id)!.title).toBe("Retry failed checkout webhooks");
    // A rename reaches the threads list (and, by the same summary event, the session list).
    await m.update(made.session_id, { title: "Webhook retries" });
    expect(m.teamThreads(lead.id).find((t) => t.id === made.session_id)!.title).toBe("Webhook retries");
  });
});

describe("Team thread pull requests", () => {
  const pr = (p: Partial<GitPullRequest> = {}): GitPullRequest => ({ number: 7, title: "Fix", url: "https://github.com/o/r/pull/7", state: "open", checks: [], summary: "pass", ...p });

  it("reads each thread's pull request and tells the lead where threads stand", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-thread-"));
    const t = await m.create({ agentId: "beta", cwd: dir, nestedUnder: lead.id, title: "Own folder" });
    expect(t.team).toBe(lead.id);
    expect(await m.teamPrs(lead.id)).toEqual({});
    prs.set(t.cwd, pr({ createdAt: t.createdAt + 1 }));
    // Cached: no second lookup, so the pull request shows only once the cache is stale.
    expect(await m.teamPrs(t.id)).toEqual({});
    expect(prLookups).toEqual([t.cwd]);
    // The pull request the checkout's branch had before the thread started is not the thread's:
    // merged, it must not resolve the thread; open, it must not put it under review.
    for (const old of [pr({ state: "merged", createdAt: t.createdAt - 7 * 86_400_000 }), pr({ createdAt: t.createdAt - 1 }), pr()]) {
      m.threadPrs = new ThreadPrs(async () => ({ pr: old }));
      expect(await m.teamPrs(lead.id)).toEqual({});
      expect(m.threadPrs.peek(m.teamThreads(lead.id))).toEqual({});
    }
    await waitFor(async () => (await m.open(t.id)).summary.status === "idle" || undefined);
    expect(JSON.parse(await m.mcpHost.call(lead.id, "team_info", {})).threads[0]).toMatchObject({ id: t.id, state: "idle" });
    expect(JSON.parse(await m.mcpHost.call(lead.id, "team_info", {})).threads[0].pr).toBeUndefined();
    m.threadPrs = new ThreadPrs(async () => ({ pr: pr({ autoMerge: true, review: "approved", createdAt: t.createdAt + 1 }) }));
    expect(await m.teamPrs(lead.id)).toMatchObject({ [t.id]: { number: 7 } });
    await waitFor(async () => (await m.open(t.id)).summary.status === "idle" || undefined);
    const info = JSON.parse(await m.mcpHost.call(lead.id, "team_info", {}));
    expect(info.threads[0]).toMatchObject({ id: t.id, state: "landing", pr: { number: 7, state: "open", checks: "pass", review: "approved" } });
    // Resolved threads are not looked up.
    await m.mcpHost.call(lead.id, "team_resolve_thread", { session_id: t.id });
    expect(await m.teamPrs(lead.id)).toEqual({});
  });

  it("caches lookups, shares one per branch and bounds them", async () => {
    let now = 1_000_000;
    const calls: string[] = [];
    const answers = new Map<string, GitPullRequest | null>([["o/r#a", pr()]]);
    const cache = new ThreadPrs(async (t) => {
      const key = "cwd" in t ? t.cwd : `${t.repo}#${t.branch}`;
      calls.push(key);
      if (key === "/gone") return null;
      if (key === "/throws") throw new Error("gh broke");
      return { pr: answers.get(key) ?? null };
    }, () => now);
    const thread = (id: string, p: Partial<SessionSummary>): SessionSummary => ({ id, agentId: "alpha", title: id, cwd: "", origin: "somnio", kind: "top", createdAt: 0, updatedAt: 0, status: "idle", live: false, ...p });
    const a = thread("a", { cloud: { repo: "o/r", branch: "a" } });
    const a2 = thread("a2", { cloud: { repo: "o/r", branch: "a" } });
    const gone = thread("gone", { cwd: "/gone" });
    const throws = thread("throws", { cwd: "/throws" });
    const all = [a, a2, gone, throws];
    expect(cache.peek(all)).toEqual({});
    const [one, two] = await Promise.all([cache.get(all), cache.get(all)]);
    expect(one).toEqual(two);
    expect(Object.keys(one).sort()).toEqual(["a", "a2"]);
    expect(calls.sort()).toEqual(["/gone", "/throws", "o/r#a"]);
    expect(cache.peek(all)).toEqual(one);
    // Open pull requests are read again after a short while; failed lookups wait longer.
    now += 50_000;
    answers.set("o/r#a", pr({ state: "merged" }));
    expect((await cache.get(all)).a.state).toBe("merged");
    expect(calls.length).toBe(4);
    // Merged ones stay put.
    now += 5 * 60_000;
    await cache.get([a]);
    expect(calls.length).toBe(4);
    // Never more than 40 lookups a call, newest threads first.
    calls.length = 0;
    const many = Array.from({ length: 60 }, (_, i) => thread(`m${i}`, { cloud: { repo: "o/r", branch: `b${i}` }, updatedAt: i }));
    await cache.get(many);
    expect(calls.length).toBe(40);
    expect(calls).toContain("o/r#b59");
    expect(calls).not.toContain("o/r#b0");
  });

  it("gives a local thread only its own pull request", async () => {
    const answers = new Map<string, GitPullRequest>();
    const cache = new ThreadPrs(async (t) => ({ pr: ("cwd" in t && answers.get(t.cwd)) || null }), () => 1_000_000);
    const thread = (id: string, p: Partial<SessionSummary>): SessionSummary => ({ id, agentId: "alpha", title: id, cwd: "", origin: "somnio", kind: "top", createdAt: 5000, updatedAt: 5000, status: "idle", live: false, ...p });
    const tree = thread("tree", { cwd: "/wt/a", worktree: { branch: "somnio/a", repo: "/repo", root: "/wt" } });
    const moved = thread("moved", { cwd: "/wt/b", worktree: { branch: "somnio/b", repo: "/repo", root: "/wt" } });
    const stale = thread("stale", { cwd: "/repo2" });
    const unrelated = thread("unrelated", { cwd: "/repo3" });
    const fresh = thread("fresh", { cwd: "/repo4" });
    answers.set("/wt/a", pr({ number: 1, branch: "somnio/a", createdAt: 6000 }));
    // The worktree was switched to another branch, which has a pull request of its own.
    answers.set("/wt/b", pr({ number: 2, branch: "release", createdAt: 6000 }));
    // The checkout's branch merged its pull request before the thread started; another's is still open.
    answers.set("/repo2", pr({ number: 3, state: "merged", branch: "feature", createdAt: 1000 }));
    answers.set("/repo3", pr({ number: 4, branch: "feature", createdAt: 4999 }));
    answers.set("/repo4", pr({ number: 5, branch: "feature", createdAt: 5000 }));
    const all = [tree, moved, stale, unrelated, fresh];
    const got = await cache.get(all);
    expect(Object.fromEntries(Object.entries(got).map(([id, p]) => [id, p.number]))).toEqual({ tree: 1, fresh: 5 });
    expect(cache.peek(all)).toEqual(got);
  });
});

describe("Team memory index", () => {
  it("lists new files in MEMORY.md, drops a deleted file's own line, and names files the index misses", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-team-index-"));
    const store = new TeamStore(root);
    const id = "s_idx";
    store.create(id, "Docs");
    const dir = store.dirs(id).memory;
    const index = () => fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8");
    store.write(id, "memory", "decisions.md", "Use vitest.");
    expect(index()).toBe("# Docs\n- decisions.md\n");
    // Rewriting or appending to a listed file leaves the index alone; a file it already names gets no second line.
    store.write(id, "memory", "decisions.md", "More.", true);
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Docs\n- decisions.md: what we chose\n- [rules.md](rules.md) — standing rules\nSee rules.md first.\n");
    store.write(id, "memory", "rules.md", "Be kind.");
    expect(index()).toBe("# Docs\n- decisions.md: what we chose\n- [rules.md](rules.md) — standing rules\nSee rules.md first.\n");
    // Files written by hand (other file tools) that the index misses are named after it.
    fs.writeFileSync(path.join(dir, "ui-ux.md"), "x");
    fs.writeFileSync(path.join(dir, "MEMORYold.md"), "x");
    expect(store.unindexed(id)).toEqual(["MEMORYold.md", "ui-ux.md"]);
    expect(store.index(id)).toContain("Also in Team memory, not listed in MEMORY.md: MEMORYold.md, ui-ux.md");
    // Deleting drops only the file's own list lines; prose naming it stays, and no other file changes.
    store.remove(id, "memory", "rules.md");
    store.remove(id, "memory", "decisions.md");
    expect(index()).toBe("# Docs\nSee rules.md first.\n");
    expect(fs.readFileSync(path.join(dir, "MEMORYold.md"), "utf8")).toBe("x");

    // A sibling's line stays: deleting "rules" keeps "rules-old.md" and "rules.md".
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Docs\n- rules - the rules\n- rules-old.md: old\n- rules.md\n");
    fs.writeFileSync(path.join(dir, "rules"), "x");
    store.remove(id, "memory", "rules");
    expect(index()).toBe("# Docs\n- rules-old.md: old\n- rules.md\n");
    // With no index at all, a new file's line starts it (no blank first line).
    fs.unlinkSync(path.join(dir, "MEMORY.md"));
    store.write(id, "memory", "fresh.md", "x");
    expect(index()).toBe("- fresh.md\n");
  });

  it("shows the files the index misses in team_memory_read and team_info", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    fs.writeFileSync(path.join(m.teams!.dirs(lead.id).memory, "vendor-access.md"), "keys");
    await m.mcpHost.call(lead.id, "team_memory_write", { path: "review-and-release.md", content: "review first" });
    const read = await m.mcpHost.call(lead.id, "team_memory_read", {});
    expect(read).toContain("- review-and-release.md");
    expect(read).toContain("Also in Team memory, not listed in MEMORY.md: vendor-access.md");
    expect(await m.mcpHost.call(lead.id, "team_memory_read", { path: "vendor-access.md" })).toBe("keys");
    expect(JSON.parse(await m.mcpHost.call(lead.id, "team_info", {})).memory.notInIndex).toEqual(["vendor-access.md"]);
  });
});
