import path from "node:path";
import type { TranscriptItem } from "@somnio/protocol";
import { afterEach, describe, expect, it } from "vitest";

import { claudeCloudItems, claudeCloudSession, relayRecorded, claudeTurnEnded, cloudArgs, cloudPolling, codexExecItem, screenConversationId, screenText } from "../src/drivers/cloud.js";
import { parseClaudeTranscript } from "../src/history/claude.js";
import { parseGhStatus } from "../src/github.js";
import fs from "node:fs";
import os from "node:os";
import { claudeAccountSignedIn, cloudEnv, cloudFix, removeCloudCheckout, validRepo } from "../src/cloud-setup.js";
import { PassiveMemory } from "../src/memory.js";
import { SessionManager } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
import { cloudReply, cloudRequests, cloudResult, cloudResults } from "../src/inbox.js";
import { batchCommandLine, programOf, TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";
import { ANTIGRAVITY_CLOUD, ANTIGRAVITY_CLOUD_V1, BUILTIN_AGENTS } from "../src/defaults.js";
import { Store } from "../src/store.js";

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

function setup(agent: Parameters<ReturnType<typeof tempStore>["saveAgent"]>[0]) {
  const store = tempStore();
  store.saveAgent(agent);
  mgr = new SessionManager(store);
  terms = new TerminalManager(() => undefined);
  mgr.terminals = terms;
  return mgr;
}

const items = async (id: string) => (await mgr!.open(id)).items;

describe("cloud sessions", () => {
  it("reads the session a Claude Code screen names", () => {
    const screen = screenText("\u001b[1mSent\u001b[0m\r\nSession ID: session_01ABCdefGHIjk\r\nView: \u001b]8;;x\u0007https://claude.ai/code/session_01ABCdefGHIjk?from=cli&m=0\r\n");
    expect(claudeCloudSession(screen)).toEqual({ id: "session_01ABCdefGHIjk", url: "https://claude.ai/code/session_01ABCdefGHIjk?from=cli&m=0" });
    expect(claudeCloudSession("Session ID: cse_0123456789ab\r\n")).toEqual({ id: "cse_0123456789ab" });
    // A chunk that ends inside the id waits for the rest.
    expect(claudeCloudSession("View: https://claude.ai/code/session_01ABCdef")).toBeUndefined();
    expect(claudeCloudSession("Session ID: session_01ABCdef")).toBeUndefined();
    expect(claudeCloudSession("nothing yet")).toBeUndefined();
  });

  it("fills a profile's cloud arguments, dropping flags left without a value", () => {
    const t = ["--remote-agent", "--project", "{env}", "-i", "{prompt}"];
    expect(cloudArgs(t, "fix it", "web")).toEqual(["--remote-agent", "--project", "web", "-i", "fix it"]);
    expect(cloudArgs(t, "fix it", undefined)).toEqual(["--remote-agent", "-i", "fix it"]);
    expect(cloudArgs(t, "", undefined)).toEqual(["--remote-agent"]);
    // Reopening a conversation by id leaves the project out.
    const r = ["--remote-agent", "--project", "{env}", "--conversation", "{id}", "-i", "{prompt}"];
    expect(cloudArgs(r, "fix it", "web")).toEqual(["--remote-agent", "--project", "web", "-i", "fix it"]);
    expect(cloudArgs(r, "more", "web", "abc12345")).toEqual(["--remote-agent", "--conversation", "abc12345", "-i", "more"]);
  });

  it("moves Antigravity's saved cloud arguments to ones that reopen a conversation, unless the user changed them", () => {
    const agy = BUILTIN_AGENTS.find((a) => a.id === "antigravity")!;
    expect(agy.cloud).toEqual(ANTIGRAVITY_CLOUD);
    for (const [saved, want] of [[ANTIGRAVITY_CLOUD_V1, ANTIGRAVITY_CLOUD], [["--remote-agent", "-i", "{prompt}"], ["--remote-agent", "-i", "{prompt}"]]]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-agy-"));
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ version: 1, agents: [{ ...agy, cloud: saved }] }));
      expect(new Store(dir).agent("antigravity")?.cloud).toEqual(want);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the conversation id off a cloud screen's resume hint", () => {
    expect(screenConversationId(screenText("Resume with: \u001b[1magy --remote-agent --conversation=4fae3a70-409d-42a4-86ea-9de206a49ff4\u001b[0m\r\n"))).toBe("4fae3a70-409d-42a4-86ea-9de206a49ff4");
    expect(screenConversationId("agy --remote-agent --conversation=first-1234\nagy --remote-agent --conversation second-1234")).toBe("second-1234");
  });

  it("takes no conversation id from agent output or an echoed prompt", () => {
    const hint = "Resume with: agy --remote-agent --conversation=4fae3a70-409d";
    expect(screenConversationId(`${hint}\n> run claude --resume 055a398f-db14 and codex --conversation=other-12345`)).toBe("4fae3a70-409d");
    expect(screenConversationId("agy -r abc agy --resume 055a398f-db14 then --conversation=second-1234")).toBeUndefined();
    expect(screenConversationId("myagy --remote-agent --conversation=other-12345")).toBeUndefined();
    expect(screenConversationId("agy --remote-agent --project web --resume other-12345")).toBeUndefined();
    expect(screenConversationId("--conversation=")).toBeUndefined();
    expect(screenConversationId("nothing here")).toBeUndefined();
  });

  it("keeps free text one literal argument when a Windows shim runs through cmd.exe", () => {
    expect(batchCommandLine("C:\\npm\\claude.cmd", ["--cloud=fix the \"Save & Close\" button", "100%PATH%", "a\nb"])).toBe(
      '/d /e:on /v:off /s /c ""C:\\npm\\claude.cmd" "--cloud=fix the ""Save & Close"" button" "100%%cd:~,%PATH%%cd:~,%" "a b""',
    );
    expect(programOf(process.execPath, ["x"], process.env, "linux")).toEqual({ file: process.execPath, args: ["x"] });
  });

  it("maps Codex exec items", () => {
    expect(codexExecItem({ type: "command_execution", command: "ls", aggregated_output: "x", exit_code: 2, status: "completed" }, "i", true)).toMatchObject({ type: "tool", kind: "execute", status: "error", output: "x" });
    expect(codexExecItem({ type: "file_change", changes: [{ path: "a.ts", kind: "update" }], status: "completed" }, "i", true)).toMatchObject({ type: "tool", kind: "edit", locations: ["a.ts"], status: "done" });
    expect(codexExecItem({ type: "todo_list", items: [{ text: "a", completed: true }, { text: "b", completed: false }] }, "i", false)).toMatchObject({ type: "plan", entries: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }] });
    expect(codexExecItem({ type: "something_new" }, "i", true)).toBeUndefined();
  });

  it("reads gh's signed-in account", () => {
    const json = JSON.stringify({ hosts: { "github.com": [{ state: "success", active: true, host: "github.com", login: "octo" }], "ghe.io": [{ state: "error", active: true, login: "x" }] } });
    expect(parseGhStatus(json)).toEqual({ login: "octo", host: "github.com" });
    expect(parseGhStatus(JSON.stringify({ hosts: { "github.com": [{ state: "error", active: true, login: "" }] } }))).toEqual({});
    expect(parseGhStatus("not json")).toEqual({});
  });

  it("runs Codex turns on the cloud and resumes the cloud thread", async () => {
    const m = setup({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: {}, enabled: true });
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: "hello", model: "gpt-x", cloud: { env: "env_1" } });
    expect(s.cloud).toEqual({ env: "env_1" });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const first = (await items(s.id)).find((i) => i.type === "assistant") as { text: string };
    expect(first.text).toBe(`echo:hello|${JSON.stringify(["exec", "--cloud", "--json", "--env", "env_1", "-m", "gpt-x", "-"])}`);
    expect((await items(s.id)).find((i) => i.type === "tool")).toMatchObject({ title: "ls", status: "done", output: "a\n" });
    expect((await m.open(s.id)).summary.nativeId).toBe("th_cloud_1");
    // Somnio's own prompt layers stay out of what the cloud receives (the echo is exactly what was typed).
    await m.send(s.id, "again");
    await waitFor(async () => (await items(s.id)).filter((i) => i.type === "assistant").length === 2);
    const second = (await items(s.id)).filter((i) => i.type === "assistant")[1] as { text: string };
    expect(second.text).toBe(`echo:again|${JSON.stringify(["exec", "resume", "--cloud", "--json", "th_cloud_1", "-"])}`);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "FAIL");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "notice" && i.level === "error" && i.text.includes("cloud said no")));
  });

  it("starts a Claude Code cloud session, queues messages into it and reads its replies back", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    await expect(m.create({ agentId: "claude", cwd: process.cwd(), prompt: "fix the bug", cloud: {} })).rejects.toThrow(/repository/);
    // Reached through a link, as macOS's /var is /private/var: the CLI may name either form.
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    const clone = `${real}-link`;
    fs.symlinkSync(real, clone, "junction");
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "fix the bug", cloud: { repo: "octo/repo" } });
    const opened = await waitFor(async () => (await m.open(s.id)).summary.nativeId);
    expect(opened).toBe("session_01TESTabcdEFGH");
    const sum = (await m.open(s.id)).summary;
    expect(sum.cloud?.url).toBe("https://claude.ai/code/session_01TESTabcdEFGH");
    // The CLI's screen stays hidden; only the cloud's modes are offered, Auto when none was picked.
    expect(sum.cloud?.terminal).toBeUndefined();
    expect(sum.mode).toBe("auto");
    expect((await m.open(s.id)).options.modes.map((o) => o.id)).toEqual(["acceptEdits", "plan", "auto"]);
    // The folder was trusted up front in Claude Code's config.
    expect(JSON.parse(fs.readFileSync(path.join(conf, ".claude.json"), "utf8")).projects[path.resolve(clone).replace(/\\/g, "/")].hasTrustDialogAccepted).toBe(true);
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:fix the bug"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "and add a test");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:and add a test"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const all = await items(s.id);
    // Somnio's own records of what it sent stay; the cloud copies of them don't repeat.
    expect(all.filter((i) => i.type === "user").map((i) => (i as { text: string }).text)).toEqual(["fix the bug", "and add a test"]);
    expect(all.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text)).toEqual(["reply:fix the bug", "reply:and add a test"]);
    // Each copy is deleted once read.
    for (const form of new Set([path.resolve(clone), fs.realpathSync(clone)])) {
      const dir = path.join(conf, "projects", form.replace(/[^a-zA-Z0-9]/g, "-"));
      if (fs.existsSync(dir)) expect(fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
    }
    await m.send(s.id, "FAIL");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "notice" && i.level === "error" && i.text.includes("session archived")));
  });

  it("adds Passive Memory's notes to a cloud session's first prompt", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const store = (m as unknown as { store: ReturnType<typeof tempStore> }).store;
    store.saveSettings({ memory: { enabled: true } });
    const mem = new PassiveMemory(store.dataDir, { settings: () => store.settings().memory, env: () => ({}), fetch: (async () => new Response("{}")) as typeof fetch });
    mem.store.put({ id: "f1", project: clone, level: "fact", kind: "procedure", title: "Run npm run check before pushing", claim: "CI runs the same.", confidence: 0.9, status: "active", createdAt: Date.now(), updatedAt: Date.now() });
    m.memory = mem;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "how do I push?", cloud: { repo: "octo/repo" } });
    const replies = async () => (await items(s.id)).filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text);
    await waitFor(async () => (await replies()).length === 1 && (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "again");
    await waitFor(async () => (await replies()).length === 2);
    const [r1, r2] = await replies();
    expect(r1).toContain("reply:how do I push?");
    expect(r1).toContain("<passive-memory>");
    expect(r1).toContain("Run npm run check before pushing");
    expect(r2).toBe("reply:again");
    // What the person typed is shown as typed.
    expect((await items(s.id)).filter((i) => i.type === "user").map((i) => (i as { text: string }).text)).toEqual(["how do I push?", "again"]);
    mem.stop();
  });

  it("imports an existing Claude cloud session from its link", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    fs.writeFileSync(path.join(conf, "fake-cloud-state.json"), JSON.stringify({ prompts: ["started on the web"] }));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    await expect(m.create({ agentId: "claude", cwd: process.cwd(), prompt: "x", cloud: { repo: "octo/repo", session: "not a link" } })).rejects.toThrow(/link/);
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "https://claude.ai/code/session_01WEBabcdEFGH?from=x", cloud: { repo: "octo/repo", session: "https://claude.ai/code/session_01WEBabcdEFGH?from=x" } });
    expect(s.nativeId).toBe("session_01WEBabcdEFGH");
    expect(s.cloud?.url).toBe("https://claude.ai/code/session_01WEBabcdEFGH");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:started on the web"));
    expect((await items(s.id)).map((i) => [i.type, (i as { text?: string }).text])).toEqual([
      ["user", "started on the web"],
      ["assistant", "reply:started on the web"],
    ]);
  });

  it("doesn't run an imported cloud session's requests, and says so on them", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    fs.writeFileSync(path.join(conf, "fake-cloud-state.json"), JSON.stringify({ prompts: ["ASK_SOMNIO started on the web"] }));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const link = "https://claude.ai/code/session_01WEBabcdEFGH";
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: link, cloud: { repo: "octo/repo", session: link } });
    const call = await waitFor(async () => (await items(s.id)).find((i) => i.type === "tool" && i.status !== "pending"));
    expect(call).toMatchObject({ id: "cl-1-q0", status: "error", output: expect.stringMatching(/^Not run: this conversation was imported/) });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 300));
    // Nothing went to the cloud, and re-reading keeps the call settled.
    expect(JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts).toHaveLength(1);
    expect((await items(s.id)).find((i) => i.type === "tool")).toMatchObject({ status: "error" });
  });

  it("settles an imported cloud session's requests a later turn came after", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    fs.writeFileSync(path.join(conf, "fake-cloud-state.json"), JSON.stringify({ prompts: ["ASK_SOMNIO started on the web", "typed on the web"] }));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const link = "https://claude.ai/code/session_01WEBabcdEFGH";
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: link, cloud: { repo: "octo/repo", session: link } });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:typed on the web"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 300));
    expect((await items(s.id)).filter((i) => i.type === "tool")).toMatchObject([{ id: "cl-1-q0", status: "error", output: "Not run: no result came back for this request." }]);
    expect(JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts).toHaveLength(2);
  });

  it("settles a cloud request that was running when Somnio stopped", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    let m = (mgr = new SessionManager(store));
    m.terminals = terms = new TerminalManager(() => undefined);
    const mcp = new McpServer(m.mcpHost, "1");
    m.mcp = mcp;
    // The request never finishes before Somnio quits.
    const handle = mcp.handle.bind(mcp);
    mcp.handle = (caller, msg) => ((msg as { method?: string }).method === "tools/call" ? new Promise(() => undefined) : handle(caller, msg));
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO which agents are there?", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "tool" && i.status === "running"));
    await m.shutdown();
    m = mgr = new SessionManager(store);
    const call = (await m.open(s.id)).items.find((i) => i.type === "tool");
    expect(call).toMatchObject({ id: "cl-1-q0", status: "error", output: "Not run: no result came back for this request." });
  });

  it("runs a cloud session's Somnio requests on this computer and sends the results back once", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO which agents are there?", cloud: { repo: "octo/repo" } });
    // The first prompt tells the cloud how to ask.
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[];
    await waitFor(() => state().length >= 1);
    expect(state()[0]).toContain("<somnio-note>");
    // The request shows as a call of Somnio's tool with its result, not as text or a message.
    const call = await waitFor(async () => (await items(s.id)).find((i) => i.type === "tool" && i.status === "done"));
    expect(call).toMatchObject({ id: "cl-1-q0", name: "mcp__somnio__list_agents", title: "somnio · list_agents", input: {} });
    expect((call as { output: string }).output).toContain("claude");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text.startsWith("reply:<somnio-result>")));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 300));
    // The cloud got the same message as before; here it is the call's result (the same after re-reading the conversation).
    expect(state()[1]).toBe(`<somnio-result>\n[1] list_agents\n${(call as { output: string }).output}\n</somnio-result>`);
    const all = await items(s.id);
    expect(all.map((i) => i.type)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(all[1]).toMatchObject({ text: "On it." });
    expect(all[2]).toEqual({ ...call, at: all[2]!.at });
    // Ran once: re-reading the conversation doesn't repeat it.
    expect(state()).toHaveLength(2);
  });

  it("sends a cloud session's results after a turn that started meanwhile, still without a message", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const mcp = new McpServer(m.mcpHost, "1");
    m.mcp = mcp;
    // The person sends something while the request runs: the result waits for that turn.
    const handle = mcp.handle.bind(mcp);
    let id = "";
    mcp.handle = async (caller, msg) => {
      await m.send(id, "meanwhile");
      return handle(caller, msg);
    };
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[];
    id = (await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO which agents are there?", cloud: { repo: "octo/repo" } })).id;
    await waitFor(async () => (await items(id)).some((i) => i.type === "assistant" && i.text.startsWith("reply:<somnio-result>")), 30_000);
    await waitFor(async () => (await m.open(id)).summary.status === "idle");
    expect(state().map((p) => p.split("\n")[0])).toEqual(["ASK_SOMNIO which agents are there?", "meanwhile", "<somnio-result>"]);
    const all = await items(id);
    expect(all.filter((i) => i.type === "user").map((i) => (i as { text: string; from?: unknown }).from ?? (i as { text: string }).text)).toEqual(["ASK_SOMNIO which agents are there?", "meanwhile"]);
    expect(all.filter((i) => i.type === "tool")).toMatchObject([{ id: "cl-1-q0", status: "done" }]);
    expect(all.some((i) => "text" in i && typeof i.text === "string" && i.type !== "assistant" && i.text.includes("<somnio-result>"))).toBe(false);
  }, 40_000);

  it("stops answering a cloud session that keeps asking", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, FAKE_LOOP: "1" }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO forever", cloud: { repo: "octo/repo" } });
    const results = async () => (await items(s.id)).filter((i): i is Extract<TranscriptItem, { type: "tool" }> => i.type === "tool" && i.status !== "pending");
    await waitFor(async () => (await results()).some((i) => i.status === "error" && i.output!.includes("Not run")), 30_000);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 500));
    // 20 answered rounds, one notice, then nothing more: the last request says it didn't run, sending nothing.
    expect(await results()).toHaveLength(22);
    const last = (await results()).at(-1)!;
    expect(last).toMatchObject({ status: "error", output: "Not run: 20 rounds of requests in a row. Ask the user to continue." });
    expect((await items(s.id)).filter((i) => i.type === "tool" && i.status === "pending")).toHaveLength(0);
    expect((await items(s.id)).some((i) => i.type === "user" && i.text.includes("<somnio-result>"))).toBe(false);
  }, 40_000);

  it("reads requests whose JSON mentions the tag", () => {
    const ask = (prompt: string) => `<somnio-request>${JSON.stringify({ tool: "start_session", arguments: { agent: "claude", prompt } })}</somnio-request>`;
    // The opening tag alone, a whole example block, a closing tag, and braces and quotes inside the string.
    for (const prompt of [
      "Reach Somnio by ending a reply with <somnio-request> blocks.",
      'End with <somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request> and stop.',
      "the closing tag is </somnio-request>, then } and \" and \\",
    ]) {
      expect(cloudRequests(`Starting it.\n${ask(prompt)}`)).toEqual([{ tool: "start_session", arguments: { agent: "claude", prompt } }]);
      expect(cloudReply(`Starting it.\n\n${ask(prompt)}\n`)).toEqual({ text: "Starting it.", requests: [{ tool: "start_session", arguments: { agent: "claude", prompt } }] });
    }
    // Two such requests in a row, the second fenced.
    expect(cloudRequests(`${ask("say <somnio-request>")}\n<somnio-request>\n\`\`\`json\n{"tool":"list_agents"}\n\`\`\`\n</somnio-request>`).map((r) => r.tool)).toEqual(["start_session", "list_agents"]);
    // Prose that names the tag is no request, with or without a closing tag after it.
    expect(cloudRequests("I would end with <somnio-request> and then </somnio-request>, per the note: <somnio-request>")).toEqual([{ tool: "", arguments: { error: "not valid JSON" } }]);
    expect(cloudRequests("The <somnio-request> tag starts a block.")).toEqual([]);
    expect(cloudReply("The <somnio-request> tag starts a block.")).toEqual({ text: "The <somnio-request> tag starts a block.", requests: [] });
    // JSON that never closes can't run.
    expect(cloudRequests('<somnio-request>{"tool":"x","arguments":{"a":"</somnio-request>')).toEqual([{ tool: "", arguments: { error: "not valid JSON" } }]);
  });

  it("reads a result message back into its sections", () => {
    const text = cloudResult([
      { tool: "list_agents", ok: true, text: "[]\n\n[2] other\nnot a section" },
      { tool: "send_message", ok: false, text: "No session s_1" },
      { tool: "", ok: false, text: "not valid JSON" },
      { tool: "list_sessions", ok: true, text: "" },
    ]);
    expect(text).toBe("<somnio-result>\n[1] list_agents\n[]\n\n[2] other\nnot a section\n\n[2] send_message (failed)\nNo session s_1\n\n[3] ? (failed)\nnot valid JSON\n\n[4] list_sessions\n\n</somnio-result>");
    const back = cloudResults(text, ["list_agents", "send_message", "", "list_sessions"])!;
    expect(back).toEqual([
      { ok: true, text: "[]\n\n[2] other\nnot a section" },
      { ok: false, text: "No session s_1" },
      { ok: false, text: "not valid JSON" },
      { ok: true, text: "" },
    ]);
    expect(cloudResults("<somnio-result>\nNot run: 20 rounds.\n</somnio-result>", ["a", "b"])).toEqual([
      { ok: false, text: "Not run: 20 rounds." },
      { ok: false, text: "Not run: 20 rounds." },
    ]);
    expect(cloudResults("please read <somnio-result>", ["a"])).toBeUndefined();
  });

  it("shows a cloud conversation's requests and results as tool calls", async () => {
    const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
    const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const start = { tool: "start_session", arguments: { agent: "codex", prompt: 'End with <somnio-request>{"tool":"x"}</somnio-request>.' } };
    const started = JSON.stringify({ session_id: "s_new", agent: "codex", title: "t" }, null, 1);
    const recs = [
      user("u1", "go"),
      reply("a1", `Two things.\n\n<somnio-request>${JSON.stringify(start)}</somnio-request>\n<somnio-request>{"tool":"send_message","arguments":{"session_id":"s_0","message":"hi"}}</somnio-request>`),
      user("u2", cloudResult([{ tool: "start_session", ok: true, text: started }, { tool: "send_message", ok: false, text: "No session s_0" }])),
      reply("a2", "Started. The syntax is `<somnio-request>`."),
      user("u3", "more"),
      reply("a3", '<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>'),
    ];
    const mine: TranscriptItem[] = [{ type: "user", id: "u_1", text: "go", at: 0 }, { type: "user", id: "u_2", text: "more", at: 0 }];
    const { items: got, unseen } = await claudeCloudItems(recs, mine);
    expect(unseen).toBe(0);
    expect(got.map((i) => [i.type, i.id])).toEqual([
      ["assistant", "cl-1"],
      ["tool", "cl-1-q0"],
      ["tool", "cl-1-q1"],
      ["assistant", "cl-3"],
      ["tool", "cl-5-q0"],
    ]);
    expect(got[0]).toMatchObject({ text: "Two things." });
    expect(got[1]).toMatchObject({ name: "mcp__somnio__start_session", title: "somnio · start_session", kind: "other", input: start.arguments, status: "done", output: started });
    expect(got[2]).toMatchObject({ name: "mcp__somnio__send_message", input: { session_id: "s_0", message: "hi" }, status: "error", output: "No session s_0" });
    expect(got[3]).toMatchObject({ text: "Started. The syntax is `<somnio-request>`." });
    // Not answered yet: it waits. Once Somnio ran it, its result stands and the result message counts as on its way.
    expect(got[4]).toMatchObject({ name: "mcp__somnio__list_agents", status: "pending" });
    const sentResult = cloudResult([{ tool: "list_agents", ok: true, text: "[]" }]);
    const ran = await claudeCloudItems(recs, [...mine, ...got.slice(0, 4), { ...(got[4] as Extract<TranscriptItem, { type: "tool" }>), status: "done", output: "[]" }], [sentResult]);
    expect(ran.items[4]).toMatchObject({ status: "done", output: "[]" });
    expect(ran.unseen).toBe(1);
    // The cloud copy then shows the message: the same view, nothing waited for.
    const shown = await claudeCloudItems([...recs, user("u4", sentResult), reply("a4", "None.")], [...mine, ...ran.items], [sentResult]);
    expect(shown.unseen).toBe(0);
    expect(shown.items.slice(4).map((i) => [i.type, i.id, (i as { status?: string }).status])).toEqual([
      ["tool", "cl-5-q0", "done"],
      ["assistant", "cl-7", undefined],
    ]);
    // The cloud merged the result with a send that waited behind it, or with a turn typed elsewhere: never a message.
    const next: TranscriptItem[] = [...mine, { type: "user", id: "u_3", text: "and then this", at: 0 }];
    const merged = await claudeCloudItems([...recs, user("u4", `${sentResult}\n\nand then this`), reply("a4", "None.")], next, [sentResult]);
    expect(merged.unseen).toBe(0);
    expect(merged.items.map((i) => i.type)).toEqual(["assistant", "tool", "tool", "assistant", "tool", "assistant"]);
    const typed = await claudeCloudItems([...recs, user("u4", `typed on the web\n\n${sentResult}`)], mine, [sentResult]);
    expect(typed.items.filter((i) => i.type === "user")).toMatchObject([{ id: "cl-6", text: "typed on the web" }]);
    expect(typed.items[4]).toMatchObject({ status: "done", output: "[]" });
    // A transcript recorded the old way (raw blocks, the result as a message from the session itself) loads as the same items.
    const old: TranscriptItem[] = [
      mine[0]!,
      { type: "assistant", id: "cl-1", text: (recs[1] as any).message.content[0].text },
      { type: "user", id: "u_r1", text: (recs[2] as any).message.content, from: { sessionId: "s_1", agentId: "claude", title: "Somnio" } },
      { type: "assistant", id: "cl-3", text: "Started. The syntax is `<somnio-request>`." },
    ];
    expect(relayRecorded(old)).toEqual([mine[0], ...got.slice(0, 4)]);
    expect(relayRecorded(mine)).toBe(mine);
    // A reply that only quotes a block that can't run stays as written.
    const quoted = await claudeCloudItems([reply("q", "Like <somnio-request>...</somnio-request>.")], []);
    expect(quoted.items).toMatchObject([{ type: "assistant", text: "Like <somnio-request>...</somnio-request>." }]);
  });

  it("counts result messages with the same text one by one", async () => {
    const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
    const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const ask = '<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>';
    const r = cloudResult([{ tool: "list_agents", ok: true, text: "[]" }]);
    const mine: TranscriptItem[] = [{ type: "user", id: "u_1", text: "go", at: 0 }];
    const recs = [user("u1", "go"), reply("a1", ask), user("u2", r), reply("a2", ask)];
    // Two identical results sent, the copy shows one: one is still on its way.
    expect((await claudeCloudItems(recs, mine, [r, r])).unseen).toBe(1);
    expect((await claudeCloudItems([...recs, user("u3", r), reply("a3", "Done.")], mine, [r, r])).unseen).toBe(0);
  });

  it("settles requests Somnio won't run", async () => {
    const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
    const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const ask = '<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>';
    // More than RELAY_MAX (8) in one round: the rest are errors that say why.
    const { items: got } = await claudeCloudItems([user("u1", "go"), reply("a1", Array(10).fill(ask).join("\n"))], [{ type: "user", id: "u_1", text: "go", at: 0 }]);
    const calls = got.filter((i): i is Extract<TranscriptItem, { type: "tool" }> => i.type === "tool");
    expect(calls.map((c) => c.status)).toEqual([...Array(8).fill("pending"), "error", "error"]);
    expect(calls[8]!.output).toBe("Not run: more than 8 requests in one round.");
    // An old transcript: a round no result was recorded for, once handled, didn't run; one not handled yet waits.
    const from = { sessionId: "s_1", agentId: "claude", title: "Somnio" };
    const old: TranscriptItem[] = [
      { type: "user", id: "u_1", text: "go", at: 0 },
      { type: "assistant", id: "cl-1", text: ask, at: 0 },
      { type: "user", id: "u_r1", text: cloudResult([{ tool: "list_agents", ok: true, text: "[]" }]), from, at: 0 },
      { type: "assistant", id: "cl-3", text: ask, at: 0 },
    ];
    const tools = (items: TranscriptItem[]) => items.filter((i) => i.type === "tool").map((i) => [(i as { status: string }).status, (i as { output?: string }).output]);
    expect(tools(relayRecorded(old, 3))).toEqual([["done", "[]"], ["error", "Not run: no result came back for this request."]]);
    expect(tools(relayRecorded(old, 1))).toEqual([["done", "[]"], ["pending", undefined]]);
    // A round answered after a later one started (its result lost) didn't run either.
    const lost: TranscriptItem[] = [...old.slice(0, 2), { type: "user", id: "u_2", text: "more", at: 0 }, { type: "assistant", id: "cl-3", text: ask, at: 0 }, { ...old[2]!, id: "u_r2" }];
    expect(tools(relayRecorded(lost, 3))).toEqual([["error", "Not run: no result came back for this request."], ["done", "[]"]]);
    // A round a later turn came after (typed on the web, or another round): only the newest turn's
    // requests run, so it didn't unless Somnio has it (ran it, or runs it now); a result that comes later still counts.
    const mine: TranscriptItem[] = [{ type: "user", id: "u_1", text: "go", at: 0 }];
    const typed = [user("u1", "go"), reply("a1", ask), user("u2", "typed on the web"), reply("a2", "ok")];
    const live = async (recs: object[], local: TranscriptItem[] = mine) => tools((await claudeCloudItems(recs, local)).items);
    expect(await live(typed)).toEqual([["error", "Not run: no result came back for this request."]]);
    expect(await live([user("u1", "go"), reply("a1", ask), user("u2", "more"), reply("a3", ask)])).toEqual([["error", "Not run: no result came back for this request."], ["pending", undefined]]);
    const running = { type: "tool", id: "cl-1-q0", name: "mcp__somnio__list_agents", title: "somnio · list_agents", kind: "other", input: {}, status: "running", at: 0 } as const;
    expect(await live(typed, [...mine, running])).toEqual([["running", undefined]]);
    expect(await live([...typed, user("u3", cloudResult([{ tool: "list_agents", ok: true, text: "[]" }]))], [...mine, running])).toEqual([["done", "[]"]]);
    // Saved items in today's shape: a call whose reply Somnio handled with no result (it quit midway),
    // one running when it stopped, or one a later turn came after, are settled on load; one not handled yet waits.
    const saved: TranscriptItem[] = [...mine, { type: "assistant", id: "cl-1", text: "On it.", at: 0 }, { ...running, status: "pending" }];
    expect(relayRecorded(saved, -1)).toBe(saved);
    expect(tools(relayRecorded(saved, 1))).toEqual([["error", "Not run: no result came back for this request."]]);
    expect(saved[2]).toMatchObject({ status: "pending" });
    expect(tools(relayRecorded([...saved.slice(0, 2), running], -1))).toEqual([["error", "Not run: no result came back for this request."]]);
    expect(tools(relayRecorded([...saved, { type: "user", id: "u_2", text: "more", at: 0 }], -1))).toEqual([["error", "Not run: no result came back for this request."]]);
    const answered: TranscriptItem[] = [...saved.slice(0, 2), { ...running, status: "done", output: "[]" }];
    expect(relayRecorded(answered, 1)).toBe(answered);
  });

  it("gives a late result to its own round, not a later one", async () => {
    const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
    const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const ask = (tool: string) => `<somnio-request>{"tool":"${tool}","arguments":{}}</somnio-request>`;
    const tools = (items: TranscriptItem[]) => items.filter((i): i is Extract<TranscriptItem, { type: "tool" }> => i.type === "tool").map((i) => [i.name.replace(/^mcp__somnio__/, ""), i.status, i.output]);
    const mine: TranscriptItem[] = [{ type: "user", id: "u_1", text: "go", at: 0 }];
    const running = { type: "tool", id: "cl-1-q0", name: "mcp__somnio__list_agents", title: "somnio · list_agents", kind: "other", input: {}, status: "running", at: 0 } as const;
    // Round R (list_agents) runs; the person sends more meanwhile and the reply asks for list_sessions
    // (R2); R's result reaches the cloud only after that.
    const late = cloudResult([{ tool: "list_agents", ok: true, text: "agents" }]);
    const recs = [user("u1", "go"), reply("a1", ask("list_agents")), user("u2", "meanwhile"), reply("a3", ask("list_sessions")), user("u3", late)];
    expect(tools((await claudeCloudItems(recs, [...mine, running])).items)).toEqual([
      ["list_agents", "done", "agents"],
      ["list_sessions", "pending", undefined],
    ]);
    // Then R2's own result lands on R2.
    const next = cloudResult([{ tool: "list_sessions", ok: true, text: "sessions" }]);
    expect(tools((await claudeCloudItems([...recs, user("u4", next)], [...mine, running])).items)).toEqual([
      ["list_agents", "done", "agents"],
      ["list_sessions", "done", "sessions"],
    ]);
    // Same tools in both rounds: the one Somnio is running gets it, else the newest.
    const same = [user("u1", "go"), reply("a1", ask("list_agents")), user("u2", "meanwhile"), reply("a3", ask("list_agents")), user("u3", late)];
    expect(tools((await claudeCloudItems(same, [...mine, running])).items).map((t) => t[1])).toEqual(["done", "pending"]);
    expect(tools((await claudeCloudItems(same, [...mine, { ...running, id: "cl-3-q0" }])).items).map((t) => t[1])).toEqual(["error", "done"]);
    // Reloaded after Somnio settled the first round as not run and ran the second: the result stays on the second.
    const notRunYet = { ...running, status: "error", output: "Not run: no result came back for this request." } as const;
    expect(tools((await claudeCloudItems(same, [...mine, notRunYet, { ...running, id: "cl-3-q0", status: "done", output: "agents" }])).items).map((t) => [t[1], t[2]])).toEqual([
      ["error", "Not run: no result came back for this request."],
      ["done", "agents"],
    ]);
    // A saved transcript (results recorded as messages) loads the same way.
    const from = { sessionId: "s_1", agentId: "claude", title: "Somnio" };
    const saved: TranscriptItem[] = [
      ...mine,
      { type: "assistant", id: "cl-1", text: ask("list_agents"), at: 0 },
      { type: "user", id: "u_2", text: "meanwhile", at: 0 },
      { type: "assistant", id: "cl-3", text: ask("list_sessions"), at: 0 },
      { type: "user", id: "u_r", text: late, from, at: 0 },
    ];
    expect(tools(relayRecorded(saved, -1))).toEqual([
      ["list_agents", "done", "agents"],
      ["list_sessions", "pending", undefined],
    ]);
  });

  it("reads Somnio requests out of a reply", () => {
    expect(cloudRequests('a <somnio-request>{"tool":"x","arguments":{"a":1}}</somnio-request> b <somnio-request>\n```json\n{"tool":"y"}\n```\n</somnio-request>')).toEqual([
      { tool: "x", arguments: { a: 1 } },
      { tool: "y", arguments: {} },
    ]);
    expect(cloudRequests("<somnio-request>nope</somnio-request>")).toEqual([{ tool: "", arguments: { error: "not valid JSON" } }]);
    // A reply that names the tag in prose keeps the real request after it.
    expect(cloudRequests('ending a reply with `<somnio-request>` blocks.\n\n<somnio-request>{"tool":"tools/list","arguments":{}}</somnio-request>')).toEqual([
      { tool: "tools/list", arguments: {} },
    ]);
  });

  it("waits out a cloud session that is slow to start instead of failing", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, FAKE_TELEPORT_FAILS: "8" }, enabled: true });
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "slow start", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:slow start"), 15_000);
    expect((await items(s.id)).some((i) => i.type === "notice")).toBe(false);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
  }, 20_000);

  it("reads a teleported copy of a cloud conversation into stable items", async () => {
    const recs = [
      { type: "session-owner", sessionId: "x" },
      { type: "user", uuid: "a", timestamp: "2026-12-11T07:00:00Z", message: { role: "user", content: "one\ntwo" } },
      { type: "assistant", uuid: "b", timestamp: "2026-12-11T07:00:05Z", message: { content: [{ type: "thinking", thinking: "hm" }], stop_reason: null } },
      { type: "assistant", uuid: "c", timestamp: "2026-12-11T07:00:06Z", message: { content: [{ type: "text", text: "PONG" }], stop_reason: "end_turn" } },
      { type: "user", uuid: "d", timestamp: "2026-12-11T07:01:00Z", message: { role: "user", content: "typed on the web" } },
      { type: "user", uuid: "e", isMeta: true, timestamp: "2026-12-11T07:02:00Z", message: { role: "user", content: "This session is being continued from another machine." } },
      { type: "assistant", uuid: "f", timestamp: "2026-12-11T07:02:01Z", message: { content: [{ type: "text", text: "local turn" }], stop_reason: "end_turn" } },
    ];
    const local = [
      { type: "user" as const, id: "u_1", text: "one", at: 0 },
      { type: "user" as const, id: "u_2", text: "two", at: 0 },
    ];
    const { items: got, unseen } = await claudeCloudItems(recs, local);
    expect(unseen).toBe(0);
    // Two sends the cloud merged into one turn are already shown; a turn typed elsewhere is new; nothing after the hand-off note.
    expect(got.map((i) => [i.id, i.type, (i as { text?: string }).text])).toEqual([
      // Thinking is numbered apart, so a read with it and one without give the rest the same ids.
      ["cl-th-0", "thinking", "hm"],
      ["cl-1", "assistant", "PONG"],
      ["cl-2", "user", "typed on the web"],
    ]);
    expect(claudeTurnEnded(recs.slice(0, 4), 0)).toBe(true);
    // A filler Claude Code adds to a copy that ends on a user turn is not an answer.
    const filler = [recs[1], { type: "assistant", uuid: "z", message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }], stop_reason: "stop_sequence" } }];
    expect(claudeTurnEnded(filler, 0)).toBe(false);
    expect((await claudeCloudItems(filler, [])).items.map((i) => i.type)).toEqual(["user"]);
    // A real API error from the cloud ends the turn and shows.
    const apiError = [recs[1], { type: "assistant", uuid: "y", isApiErrorMessage: true, message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: overloaded" }], stop_reason: "stop_sequence" } }];
    expect(claudeTurnEnded(apiError, 0)).toBe(true);
    // A send not in the cloud yet, a turn still thinking, or a user turn last: not ended.
    expect(claudeTurnEnded(recs.slice(0, 4), 1)).toBe(false);
    expect(claudeTurnEnded(recs.slice(0, 3), 0)).toBe(false);
    expect(claudeTurnEnded(recs, 0)).toBe(false);
    // No stop reason: ended once a copy comes back unchanged.
    const noStop = [recs[1], { ...recs[3], message: { content: [{ type: "text", text: "PONG" }] } }];
    expect(claudeTurnEnded(noStop, 0)).toBe(false);
    expect(claudeTurnEnded(noStop, 0, 1)).toBe(false);
    expect(claudeTurnEnded(noStop, 0, 2)).toBe(true);
    // A send that never shows up ends the wait only after a longer quiet spell.
    expect(claudeTurnEnded(recs.slice(0, 4), 1, 5)).toBe(false);
    expect(claudeTurnEnded(recs.slice(0, 4), 1, 6)).toBe(true);
    // A short send doesn't swallow a longer turn typed elsewhere.
    const short = await claudeCloudItems([{ type: "user", uuid: "o", message: { role: "user", content: "is it ok to ship" } }], [{ type: "user", id: "u_6", text: "ok", at: 0 }]);
    expect(short.unseen).toBe(1);
    expect(short.items).toHaveLength(1);
    // Wrapped sends (a nested session's framing, a peer's message) count as Somnio's own.
    const wrapped = await claudeCloudItems([{ type: "user", uuid: "w", message: { role: "user", content: "<somnio-message from=x>do it</somnio-message>" } }], [{ type: "user", id: "u_3", text: "do it", at: 0 }]);
    expect(wrapped).toEqual({ items: [], unseen: 0 });
    // A send the cloud never got doesn't hide the ones after it.
    const skipped = await claudeCloudItems([{ type: "user", uuid: "s", message: { role: "user", content: "second" } }], [{ type: "user", id: "u_4", text: "first", at: 0 }, { type: "user", id: "u_5", text: "second", at: 0 }]);
    expect(skipped).toEqual({ items: [], unseen: 0 });
  });

  const PLACEHOLDER = "[Tool call result not in this copy: this session was copied from another session before that session recorded this call's result. The call may have finished there, may still be running there, or may never have run. Check whether it took effect before relying on it or running it again.]";

  it("keeps a call running while a copy only has Claude Code's placeholder for its result", async () => {
    const use = (id: string) => ({ type: "assistant", uuid: `a-${id}`, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "make" } }], stop_reason: "tool_use" } });
    const result = (id: string, block: object) => ({ type: "user", uuid: `r-${id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, ...block }] } });
    const filler = result("t1", { is_error: true, content: PLACEHOLDER });
    const end = { type: "assistant", uuid: "z", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } };
    const tool = async (recs: object[], local: TranscriptItem[] = []) => (await claudeCloudItems(recs, local)).items.find((i) => i.type === "tool") as Extract<TranscriptItem, { type: "tool" }> | undefined;

    // Not an error and no output: the result hasn't arrived. The same goes for a text-block form of it.
    for (const f of [filler, result("t1", { is_error: true, content: [{ type: "text", text: PLACEHOLDER }] })]) {
      const t = await tool([use("t1"), f]);
      expect([t?.status, t?.output]).toEqual(["running", undefined]);
    }
    expect(claudeTurnEnded([use("t1"), filler], 0, 9)).toBe(false);
    // The real result replaces it, in a later copy or later in the same one, and is never replaced by it.
    const real = result("t1", { content: "built" });
    expect(await tool([use("t1"), real])).toMatchObject({ status: "done", output: "built" });
    expect(await tool([use("t1"), filler, real])).toMatchObject({ status: "done", output: "built" });
    expect(await tool([use("t1"), real, filler])).toMatchObject({ status: "done", output: "built" });
    expect(claudeTurnEnded([use("t1"), filler, real, end], 0)).toBe(true);
    // A result Somnio already has isn't taken back by an older copy.
    expect(await tool([use("t1"), filler], [{ type: "tool", id: "t1", name: "Bash", title: "make", status: "done", output: "built" }])).toBeUndefined();
    // A real failure still is one.
    expect(await tool([use("t1"), result("t1", { is_error: true, content: "exit 2" })])).toMatchObject({ status: "error", output: "exit 2" });
    // A turn that went on past a call with no result isn't over until the copy stops changing; the call then
    // stays unfinished (shown as stopped once the session is idle), with no error.
    expect(claudeTurnEnded([use("t1"), filler, end], 0)).toBe(false);
    expect(claudeTurnEnded([use("t1"), filler, end], 0, 1)).toBe(false);
    expect(claudeTurnEnded([use("t1"), filler, end], 0, 2)).toBe(true);
    expect([(await tool([use("t1"), filler, end]))?.status, (await tool([use("t1"), filler, end]))?.output]).toEqual(["running", undefined]);

    // History (a copy someone resumed or imported): the call never finished there; others are done.
    const hist = await parseClaudeTranscript([use("t1"), filler, use("t2"), end]);
    expect(hist.filter((i) => i.type === "tool").map((i) => [i.id, (i as { status: string }).status, (i as { output?: string }).output])).toEqual([
      ["t1", "running", undefined],
      ["t2", "done", undefined],
    ]);
  });

  it("shows a cloud call's real result once it arrives, never the placeholder", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const seen: string[] = [];
    const tool = async (id: string) => {
      const t = (await items(id)).find((i) => i.type === "tool") as Extract<TranscriptItem, { type: "tool" }> | undefined;
      if (t) seen.push(`${t.status}:${t.output ?? ""}`);
      return t;
    };
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "TOOL_SLOW build it", cloud: { repo: "octo/repo" } });
    // While the call runs in the cloud, the copies hold the placeholder: the call shows as running.
    await waitFor(async () => (await tool(s.id))?.status === "running");
    expect((await m.open(s.id)).summary.status).toBe("running");
    await waitFor(async () => (await tool(s.id))?.status === "done");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect(await tool(s.id)).toMatchObject({ status: "done", output: "built" });
    expect(new Set(seen)).toEqual(new Set(["running:", "done:built"]));
    expect((await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:TOOL_SLOW build it")).toBe(true);

    // A call whose result never arrives: the turn ends once the copies stop changing, the call unfinished.
    await m.send(s.id, "TOOL_LOST again");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:TOOL_LOST again"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const tools = (await items(s.id)).filter((i) => i.type === "tool") as Extract<TranscriptItem, { type: "tool" }>[];
    expect(tools.map((t) => [t.status, t.output])).toEqual([
      ["done", "built"],
      ["running", undefined],
    ]);
  }, 20_000);

  it("types messages into a CLI's own cloud screen", async () => {
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "--project", "{env}", "--conversation", "{id}", "-i", "{prompt}"], env: {}, enabled: true });
    const s = await m.create({ agentId: "agy", cwd: process.cwd(), prompt: "plan it", cloud: { env: "web" } });
    const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(() => terms!.attach(tid).buffer.includes(`remote ready ${JSON.stringify(["--remote-agent", "--project", "web", "-i", "plan it"])}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "next step");
    await waitFor(() => terms!.attach(tid).buffer.includes("got:next step"));
    await m.send(s.id, "bye");
    await waitFor(async () => !(await m.open(s.id)).summary.cloud?.terminal);
    // The screen named its conversation as it closed: the next message reopens that one.
    expect((await m.open(s.id)).summary.nativeId).toBe("4fae3a70-409d-42a4-86ea-9de206a49ff4");
    expect((await m.open(s.id)).summary.cloud).toBeTruthy();
    await m.send(s.id, "and then");
    const again = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(() => terms!.attach(again).buffer.includes(`remote ready ${JSON.stringify(["--remote-agent", "--conversation", "4fae3a70-409d-42a4-86ea-9de206a49ff4", "-i", "and then"])}`));
  });

  it("tells an account sign-in from a token, and keeps tokens out of Claude's cloud runs", () => {
    expect(claudeAccountSignedIn(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }))).toBe(true);
    expect(claudeAccountSignedIn(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }))).toBe(false);
    expect(claudeAccountSignedIn(JSON.stringify({ loggedIn: false, authMethod: "none" }))).toBe(false);
    expect(claudeAccountSignedIn("nope")).toBe(false);
    const claude = { driver: "claude" as const, cloud: undefined };
    expect(cloudEnv(claude, { CLAUDE_CODE_OAUTH_TOKEN: "x", ANTHROPIC_API_KEY: "y", PATH: "p" })).toEqual({ PATH: "p" });
    expect(cloudEnv({ driver: "codex" as const }, { OPENAI_API_KEY: "k" })).toEqual({ OPENAI_API_KEY: "k" });
    const profile = { id: "claude", name: "Claude Code", driver: "claude" as const, command: "claude", args: [], env: {}, enabled: true };
    expect(cloudFix(profile, "signin", { CLAUDE_CODE_OAUTH_TOKEN: "x" })).toEqual({ command: "claude", args: ["auth", "login", "--claudeai"], env: {} });
    expect(cloudFix({ ...profile, id: "codex", driver: "codex", command: "codex" }, "update", {})?.args).toEqual(["update"]);
    expect(cloudFix(profile, "github", {})?.command).toBe("gh");
  });

  it("accepts only plain owner/name repositories", () => {
    expect(validRepo("octo/hello-world.js")).toBe(true);
    expect(validRepo("../etc")).toBe(false);
    expect(validRepo("octo/..")).toBe(false);
    expect(validRepo("a/b/c")).toBe(false);
    expect(validRepo("octo/x;rm")).toBe(false);
    expect(validRepo("-x/y")).toBe(false);
  });

  it("removes only a session's own cloud checkout", async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cloud-"));
    const mine = path.join(data, "cloud", "octo", "hello", "abc");
    const owner = path.join(data, "cloud", "octo");
    fs.mkdirSync(mine, { recursive: true });
    removeCloudCheckout(data, owner);
    removeCloudCheckout(data, data);
    removeCloudCheckout(data, mine);
    await waitFor(() => !fs.existsSync(mine));
    expect(fs.existsSync(owner)).toBe(true);
  });

  it("checks what a cloud session needs before making one", async () => {
    const m = setup({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: {}, enabled: true });
    m.cloudPreflight = async () => ({ kind: "signin", text: "Sign in to Codex with ChatGPT" });
    await expect(m.create({ agentId: "codex", cwd: process.cwd(), prompt: "x", cloud: {} })).rejects.toThrow(/Sign in to Codex/);
    expect(m.list()).toEqual([]);
  });

  it("runs an agent without a cloud of its own in a Claude cloud session, which needs a repository", async () => {
    const m = setup({ id: "kimi", name: "Kimi Code", driver: "acp", command: process.execPath, args: [], env: {}, enabled: true });
    await expect(m.create({ agentId: "kimi", cwd: process.cwd(), prompt: "x", cloud: {} })).rejects.toThrow(/repository/);
  });
});
