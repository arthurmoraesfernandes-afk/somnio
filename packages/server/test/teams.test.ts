import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { callTool } from "../src/inbox.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { areaPath, cleanConfig, TeamStore, teamBrief } from "../src/teams.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-team-"));
  const store = new Store(dataDir);
  store.saveSettings({ scanHistory: false, systemPrompt: "native" });
  store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.saveAgent({ id: "beta", name: "Beta", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.flush();
  server = await startServer({ dataDir, port: 0 });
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
