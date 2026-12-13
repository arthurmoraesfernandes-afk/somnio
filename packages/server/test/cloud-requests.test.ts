import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { cloudPolling } from "../src/drivers/cloud.js";
import { cloudSessionInfo } from "../src/cloud-events.js";
import { CLOUD_REQUESTS, SessionManager } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
import { cloudRequests } from "../src/inbox.js";
import { acceptedNames, toolArgs } from "../src/tool-args.js";
import { TEAM_TOOLS } from "../src/teams.js";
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

/** A manager with a fake Claude Code that has a cloud, and Somnio's tools. */
function cloudManager(env: Record<string, string> = {}) {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
  const store = tempStore();
  store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, ...env }, enabled: true });
  const m = (mgr = new SessionManager(store));
  m.terminals = terms = new TerminalManager(() => undefined);
  m.mcp = new McpServer(m.mcpHost, "1");
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  m.cloudClone = async () => clone;
  return Object.assign(m, { sentToCloud: () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[] });
}

const block = (tool: string, args: Record<string, unknown> = {}) => `<somnio-request>${JSON.stringify({ tool, arguments: args })}</somnio-request>`;

describe("cloud session requests", () => {
  it("reads every request of a reply, not only the first eight", () => {
    const text = Array.from({ length: 16 }, (_, i) => block("archive_session", { session_id: `s${i}` })).join("\n");
    const reqs = cloudRequests(text);
    expect(reqs).toHaveLength(16);
    expect(reqs.map((r) => r.arguments.session_id)).toEqual(Array.from({ length: 16 }, (_, i) => `s${i}`));
  });

  it("answers every request of a reply in order, and names the ones past the cap as not run", async () => {
    const m = cloudManager();
    // 16 archive calls (both spellings of the session), then list_agents up to two past the cap.
    const blocks = [
      ...Array.from({ length: 16 }, (_, i) => (i % 2 ? block("archive_session", { session: "self", archived: false }) : block("archive_session", { session_id: "self", archived: false }))),
      ...Array.from({ length: CLOUD_REQUESTS - 16 + 2 }, () => block("list_agents")),
    ];
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Archiving.\n${blocks.join("\n")}`, cloud: { repo: "octo/repo" } });
    // The answers go to the cloud as one message; here they are the calls' results.
    const result = { text: await waitFor(() => m.sentToCloud().find((p) => p.startsWith("<somnio-result>")), 20_000) };
    const heads = [...result.text.matchAll(/^\[(\d+)\] (\S+)( \(failed\))?$/gm)].map((x) => [Number(x[1]), x[2], !!x[3]]);
    expect(heads).toHaveLength(CLOUD_REQUESTS + 2);
    expect(heads.map((h) => h[0])).toEqual(Array.from({ length: CLOUD_REQUESTS + 2 }, (_, i) => i + 1));
    expect(heads.slice(0, 16).every((h) => h[1] === "archive_session" && !h[2])).toBe(true);
    expect(heads.slice(16, CLOUD_REQUESTS).every((h) => h[1] === "list_agents" && !h[2])).toBe(true);
    expect(heads.slice(CLOUD_REQUESTS).every((h) => h[1] === "list_agents" && h[2])).toBe(true);
    expect(result.text.match(/Restored /g)).toHaveLength(16);
    expect(result.text.match(/Not run: at most 50 requests/g)).toHaveLength(2);
    const calls = (await m.open(s.id)).items.filter((i) => i.type === "tool") as { status: string; output?: string }[];
    expect(calls).toHaveLength(CLOUD_REQUESTS + 2);
    expect(calls.slice(0, CLOUD_REQUESTS).every((c) => c.status === "done")).toBe(true);
    expect(calls.slice(CLOUD_REQUESTS).every((c) => c.status === "error" && c.output?.startsWith("Not run: at most 50 requests"))).toBe(true);
    expect((await m.open(s.id)).items.some((i) => i.type === "user" && i.text.startsWith("<somnio-result>"))).toBe(false);
  }, 30_000);

  it("accepts session and session_id for a session, and names both when neither is given", async () => {
    const m = cloudManager();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "assistant"));
    await expect(m.mcpHost.call(s.id, "archive_session", { session: s.id })).resolves.toContain(`Archived ${s.id}`);
    await expect(m.mcpHost.call(s.id, "archive_session", { session_id: s.id, archived: false })).resolves.toContain(`Restored ${s.id}`);
    await expect(m.mcpHost.call(s.id, "read_session", { session: s.id })).resolves.toContain(s.id);
    await expect(m.mcpHost.call(s.id, "archive_session", {})).rejects.toThrow('accepted names: "session_id", "session"');
    await expect(m.mcpHost.call(s.id, "send_message", { message: "x" })).rejects.toThrow('"session_id", "session"');
  }, 20_000);

  it("starts a cloud session from a cloud session on that session's repository", async () => {
    const m = cloudManager();
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(lead.id)).items.some((i) => i.type === "assistant"));
    const out = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { agent: "claude", prompt: "SAY:thread", cloud: true }));
    expect(out.error).toBeUndefined();
    expect((await m.open(out.session_id)).summary.cloud?.repo).toBe("octo/repo");
    // A repository named in the request wins.
    const named = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { agent: "claude", prompt: "SAY:other", cloud: true, repo: "octo/other" }));
    expect((await m.open(named.session_id)).summary.cloud?.repo).toBe("octo/other");
  }, 20_000);

  it("reads a cloud session's repository from its record", () => {
    expect(cloudSessionInfo({ title: "T", session_context: { sources: [{ git_repository: { url: "https://github.com/octo/repo", revision: "main" } }] } })).toEqual({ title: "T", repo: "octo/repo" });
    expect(cloudSessionInfo({ session: { session_context: { sources: [{ git_repository: { url: "https://github.com/octo/repo.git" } }] } } })).toEqual({ repo: "octo/repo" });
    expect(cloudSessionInfo({ title: " " })).toEqual({});
  });

  it("takes common names for a tool's arguments and lists them when one is missing", () => {
    const write = TEAM_TOOLS.find((t) => t.name === "team_memory_write")!;
    expect(toolArgs(write, { name: "a.md", text: "x" })).toMatchObject({ path: "a.md", content: "x" });
    expect(toolArgs(write, { file: "a.md", content: "x" })).toMatchObject({ path: "a.md", content: "x" });
    expect(() => toolArgs(write, { content: "x" })).toThrow('"path" (accepted names: "path", "name", "file", "filename", "file_path", "filePath") is required');
    // A name a tool uses for something else stays its own: team_update's name is the Team's name.
    const update = TEAM_TOOLS.find((t) => t.name === "team_update")!;
    expect(toolArgs(update, { name: "T" })).toEqual({ name: "T" });
    expect(acceptedNames(update, "name")).toEqual(["name"]);
  });

  it("takes session and text for send_message", async () => {
    const m = cloudManager();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "assistant"));
    // The call gets past its arguments and says why it can't run.
    await expect(m.mcpHost.call(s.id, "send_message", { session: s.id, text: "x" })).rejects.toThrow("cannot message itself");
  }, 20_000);

  it("says so when the answer to earlier requests was lost", async () => {
    const m = cloudManager();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.some((i) => i.type === "assistant"));
    // As after a restart between running a round and sending its answer.
    const live = (m as any).sessions.get(s.id);
    (m as any).patch(live, { cloud: { ...live.summary.cloud, answering: live.summary.cloud.handled ?? 0 } }, false);
    await (m as any).runCloudRequests(live);
    const result = await waitFor(() => m.sentToCloud().find((p) => p.startsWith("<somnio-result>")));
    expect(result).toContain("Not answered: Somnio stopped");
    await waitFor(async () => (await m.open(s.id)).summary.cloud?.answering === undefined);
  }, 20_000);

  it("holds the answers of a round that finishes after Stop for the person's next message", async () => {
    const m = cloudManager({ FAKE_LOOP: "1" });
    // The third request waits until released.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const mcp = m.mcp!;
    const handle = mcp.handle.bind(mcp);
    mcp.handle = async (caller, msg) => {
      if ((msg as { method?: string }).method === "tools/call" && ++calls === 3) await gate;
      return handle(caller, msg);
    };
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO forever", cloud: { repo: "octo/repo" } });
    const results = () => m.sentToCloud().filter((p) => p.startsWith("<somnio-result>"));
    await waitFor(() => calls === 3, 30_000);
    // The person stops it while the request runs: its answer would start another turn, so it waits.
    await m.interrupt(s.id);
    release();
    await waitFor(() => ((m as any).sessions.get(s.id).cloudHeld?.length ?? 0) > 0, 10_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(results()).toHaveLength(2);
    expect((await m.open(s.id)).summary.cloud?.answering).toBeDefined();
    // The person's next message carries it, and requests run again.
    await m.send(s.id, "SAY:go on");
    await waitFor(() => m.sentToCloud().some((p) => p.startsWith("<somnio-result>") && p.includes("SAY:go on")), 10_000);
    expect((m as any).sessions.get(s.id).cloudHeld).toBeUndefined();
    await waitFor(async () => (await m.open(s.id)).summary.cloud?.answering === undefined, 10_000);
  }, 60_000);

  it("runs requests again once the person sends a message after Stop", async () => {
    const m = cloudManager();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:ready", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.some((i) => i.type === "assistant"), 20_000);
    await m.interrupt(s.id);
    await m.send(s.id, "ASK_SOMNIO after stop");
    const answer = await waitFor(() => m.sentToCloud().find((p) => p.startsWith("<somnio-result>")), 20_000);
    expect(answer).toMatch(/^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] list_agents\n/);
    expect(answer).not.toContain("Not run");
  }, 30_000);

  it("nests a session a cloud session starts with a request under that cloud session", async () => {
    const m = cloudManager();
    (m as any).store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Starting.\n${block("start_session", { agent: "alpha", prompt: "hello thread", cwd: process.cwd() })}`, cloud: { repo: "octo/repo" } });
    const answer = await waitFor(() => m.sentToCloud().find((p) => p.startsWith("<somnio-result>")), 30_000);
    expect(answer).toMatch(/^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] start_session\n/);
    const id = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)).session_id as string;
    expect((await m.open(id)).summary.nestedUnder).toBe(lead.id);
    expect(m.list().find((x) => x.id === id)?.nestedUnder).toBe(lead.id);
  }, 40_000);

  it("keeps two cloud sessions messaging each other going until the person stops one", async () => {
    const m = cloudManager({ FAKE_PING: "1" });
    // A second Claude Code with a cloud of its own (the fake keeps one conversation per config folder).
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    (m as any).store.saveAgent({ id: "claude2", name: "Claude Code 2", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, FAKE_PING: "1" }, enabled: true });
    const a = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:ready", cloud: { repo: "octo/repo" } });
    const b = await m.create({ agentId: "claude2", cwd: process.cwd(), prompt: "SAY:ready", cloud: { repo: "octo/repo" } });
    for (const id of [a.id, b.id]) await waitFor(async () => (await m.open(id)).summary.status === "idle" && (await m.open(id)).items.some((i) => i.type === "assistant"));
    await m.mcpHost.call(a.id, "send_message", { session_id: b.id, message: "ping" });
    // What each cloud got from Somnio as answers (each fake keeps its conversation in its config folder).
    const confs = { [a.id]: (m as any).store.agents().find((p: { id: string }) => p.id === "claude").env.CLAUDE_CONFIG_DIR, [b.id]: conf };
    const results = async (id: string) => (JSON.parse(fs.readFileSync(path.join(confs[id]!, "fake-cloud-state.json"), "utf8")).prompts as string[]).filter((p) => p.startsWith("<somnio-result>"));
    const total = async () => (await results(a.id)).length + (await results(b.id)).length;
    // Past where the old cap stopped them: no count of rounds stands in their way.
    await waitFor(async () => (await total()) > 24, 60_000);
    expect([...(await results(a.id)), ...(await results(b.id))].some((t) => t.includes("Not run"))).toBe(false);
    // Stop on one of them ends the exchange: its requests no longer run, so the other hears nothing more.
    await m.interrupt(a.id);
    await new Promise((r) => setTimeout(r, 2500));
    const settled = await total();
    await new Promise((r) => setTimeout(r, 2000));
    expect(await total()).toBe(settled);
  }, 90_000);

  it("keeps held answers, and what they owe, when the send carrying them is refused", async () => {
    const m = cloudManager();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.some((i) => i.type === "assistant"));
    const live = (m as any).sessions.get(s.id);
    (m as any).patch(live, { cloud: { ...live.summary.cloud, answering: 0 } }, false);
    live.cloudHeld = ["[1] list_agents\nagents"];
    live.driver.send = () => Promise.reject(new Error("refused"));
    await m.send(s.id, "SAY:go on").catch(() => undefined);
    await waitFor(() => live.cloudHeld?.length === 1);
    expect(live.summary.cloud.answering).toBe(0);
  }, 20_000);
});
