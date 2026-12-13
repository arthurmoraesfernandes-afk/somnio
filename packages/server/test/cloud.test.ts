import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { TranscriptItem } from "@somnio/protocol";
import { afterEach, describe, expect, it } from "vitest";

import { claudeCloudApi, CloudEventsError, eventRecords, postCloudMessage } from "../src/cloud-events.js";
import { cloudImagesRepo, githubSlug, pushCloudImages, removeCloudImages, verifiedRemote } from "../src/cloud-images.js";
import { signIn, startFakeSessionsApi } from "./fixtures/fake-sessions-api.js";
import { claudeCloudItems, claudeCloudSession, COMMAND_LINE_TEXT_MAX, fitsCommandLine, MESSAGE_FOLLOWS_NOTE, imagesKey, relayEscape, relayRecorded, claudeTurnEnded, cloudArgs, cloudPolling, codexExecItem, screenConversationId, screenText } from "../src/drivers/cloud.js";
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
import { RELAY_SCRIPT } from "../src/cloud-relay-script.js";
import { Helpers, type Fetch } from "../src/helper-models.js";

const fake = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
let api: Awaited<ReturnType<typeof startFakeSessionsApi>> | undefined;
afterEach(async () => {
  await api?.close();
  api = undefined;
  claudeCloudApi.base = "http://127.0.0.1:9";
  visibility = "private";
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

// A 1x1 PNG and a few bytes that aren't one: what arrives must be the same bytes.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3, 0xff, 0xd9]).toString("base64");
const png = { mediaType: "image/png", data: PNG, name: "shot one.png" };
const jpg = { mediaType: "image/jpeg", data: JPG };

const git = (cwd: string, ...args: string[]) => String(execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })).trim();

// No test reaches the real API: the host is a closed local port unless a test serves it.
claudeCloudApi.base = "http://127.0.0.1:9";
// Nor GitHub: a repository's visibility is what the test says.
let visibility: "private" | "public" | undefined = "private";
cloudImagesRepo.visibility = async () => visibility;
// A bare repository on disk stands in for github.com/octo/repo (git rewrites that address to it).
const standIns = new Set<string>();
cloudImagesRepo.slug = (url) => githubSlug(url) ?? (standIns.has(url) ? "octo/repo" : undefined);
// Git in these sessions may only reach folders on disk (a remote's github.com address is rewritten to one).
const GIT_LOCAL = { GIT_ALLOW_PROTOCOL: "file" };

/** The cloud's events endpoint, standing in for api.anthropic.com, with conf's Claude home signed in. */
async function cloudApi(conf: string) {
  signIn(conf);
  api = await startFakeSessionsApi(conf);
  claudeCloudApi.base = api.url;
  return api;
}

const editState = (conf: string, fn: (s: any) => void) => {
  const file = path.join(conf, "fake-cloud-state.json");
  const s = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { prompts: [] };
  fn(s);
  fs.writeFileSync(file, JSON.stringify(s));
};

/**
 * A session folder cloned from octo/repo on GitHub: a bare repository on disk stands in for it. Git
 * rewrites the address to that folder, and the clone may reach nothing that isn't a folder.
 */
function clonedRepo(): { remote: string; clone: string; refs(): string[] } {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-remote-"));
  git(remote, "init", "--quiet", "--bare");
  standIns.add(pathToFileURL(remote).href);
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  git(clone, "clone", "--quiet", remote, ".");
  git(clone, "remote", "set-url", "origin", "https://github.com/octo/repo.git");
  git(clone, "config", `url.${pathToFileURL(remote).href}.insteadOf`, "https://github.com/octo/repo.git");
  git(clone, "config", "protocol.allow", "never");
  git(clone, "config", "protocol.file.allow", "always");
  return { remote, clone, refs: () => git(remote, "for-each-ref", "--format=%(refname)", "refs/somnio").split(/\r?\n/).filter(Boolean) };
}

const claudeAgent = (conf: string) => ({ id: "claude", name: "Claude Code", driver: "claude" as const, command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, ...GIT_LOCAL }, enabled: true });
const users = async (id: string) => ((await items(id)).filter((i) => i.type === "user") as { text: string; images?: unknown[] }[]).map((u) => [u.text, u.images?.length]);
const replied = async (id: string, text: string) => (await items(id)).some((i) => i.type === "assistant" && i.text === text);
const errorNotice = async (id: string) => (await items(id)).find((i) => i.type === "notice" && i.level === "error") as { text: string } | undefined;

/** Helper models on, answered by a fake network that labels every batch of calls; the asks are recorded. */
function withHelpers(m: SessionManager): { asks: string[] } {
  const asks: string[] = [];
  m["store"].saveSettings({ helpers: { enabled: true, free: false } });
  const fetch: Fetch = async (_url, init) => {
    const content = String(JSON.parse(init.body).messages?.[0]?.content ?? "");
    const label = /what these tool calls accomplished/.test(content);
    if (label) asks.push(content);
    const text = JSON.stringify({ choices: [{ message: { content: label ? "Ran the build." : "Title" } }] });
    return { ok: true, status: 200, text: async () => text, headers: { get: () => null } };
  };
  m.helpers = new Helpers(() => m["store"].settings().helpers, () => ({ PATH: "", OPENROUTER_API_KEY: "o" }), fetch);
  return { asks };
}

const firstTool = async (id: string) => (await items(id)).find((i) => i.type === "tool") as Extract<TranscriptItem, { type: "tool" }> | undefined;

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

  describe("a first message too long for a command line (Windows: 32,767 characters, cmd.exe: 8,191)", () => {
    // Somnio's review prompts run past 44,000 characters.
    const LONG = `${"Review the whole diff carefully. ".repeat(1400)}END-OF-TASK`;
    const launches = (log: string): { length: number; args: string[] }[] => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
    const lengths = (log: string) => launches(log).map((l) => l.length);

    it("weighs a message as a batch shim's quoting writes it", () => {
      expect(fitsCommandLine("a".repeat(COMMAND_LINE_TEXT_MAX))).toBe(true);
      expect(fitsCommandLine("a".repeat(COMMAND_LINE_TEXT_MAX + 1))).toBe(false);
      expect(fitsCommandLine("%".repeat(COMMAND_LINE_TEXT_MAX / 10))).toBe(true);
      expect(fitsCommandLine("%".repeat(COMMAND_LINE_TEXT_MAX / 10 + 1))).toBe(false);
      expect(fitsCommandLine('"'.repeat(COMMAND_LINE_TEXT_MAX / 2 + 1))).toBe(false);
    });

    it("Claude Code: hides only the cloud's answer to the note, also when the message arrived mid-turn as a queued command", async () => {
      const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
      const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
      const queued = (uuid: string, prompt: string) => ({ type: "attachment", uuid, attachment: { type: "queued_command", prompt } });
      const mine: TranscriptItem[] = [{ type: "user", id: "u_1", text: LONG, at: 0 }];
      const texts = (got: TranscriptItem[]) => got.map((i) => [i.type, (i as { text?: string }).text]);
      // As its own turn.
      const own = await claudeCloudItems([user("u1", MESSAGE_FOLLOWS_NOTE), reply("a1", "Waiting"), user("u2", LONG), reply("a2", "Reviewed.")], mine);
      expect(texts(own.items)).toEqual([["assistant", "Reviewed."]]);
      expect(own.unseen).toBe(0);
      // Queued while the cloud answered the note: it still counts as arrived, and the answer to it shows.
      const mid = await claudeCloudItems([user("u1", MESSAGE_FOLLOWS_NOTE), reply("a1", "Waiting"), queued("q1", LONG), reply("a2", "Reviewed.")], mine);
      expect(texts(mid.items)).toEqual([["assistant", "Reviewed."]]);
      expect(mid.unseen).toBe(0);
      // Not recorded as arriving at all: only the first answer goes, the rest shows.
      const lost = await claudeCloudItems([user("u1", MESSAGE_FOLLOWS_NOTE), reply("a1", "Waiting"), reply("a2", "Reviewed.")], mine);
      expect(texts(lost.items)).toEqual([["assistant", "Reviewed."]]);
      // Recorded again as a user turn once taken up: still one message.
      const twice = await claudeCloudItems([user("u1", MESSAGE_FOLLOWS_NOTE), reply("a1", "Waiting"), queued("q1", LONG), user("u2", LONG), reply("a2", "Reviewed.")], mine);
      expect(texts(twice.items)).toEqual([["assistant", "Reviewed."]]);
      expect(twice.unseen).toBe(0);
      // The same words sent again after that turn ended are a send of their own.
      const again: TranscriptItem[] = [{ type: "user", id: "u_1", text: "continue", at: 0 }, { type: "user", id: "u_2", text: "continue", at: 0 }];
      const repeat = await claudeCloudItems([user("u0", "start"), queued("q1", "continue"), reply("a1", "Continued."), user("u2", "continue"), reply("a2", "Continued again.")], again);
      expect(texts(repeat.items)).toEqual([["user", "start"], ["assistant", "Continued."], ["assistant", "Continued again."]]);
      expect(repeat.unseen).toBe(0);
      // The events' replies carry no stop reason: a result record ends the turn.
      const live = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: null } });
      const result = (uuid: string) => ({ type: "result", uuid, subtype: "success" });
      const viaLive = await claudeCloudItems(eventRecords([user("u0", "start"), queued("q1", "continue"), live("a1", "Continued."), result("r1"), user("u2", "continue"), live("a2", "Continued again."), result("r2")]), again);
      expect(texts(viaLive.items)).toEqual([["user", "start"], ["assistant", "Continued."], ["assistant", "Continued again."]]);
      expect(viaLive.unseen).toBe(0);
      // The events endpoint carries the queued command too.
      const events = eventRecords([{ type: "user", uuid: "u1", message: { role: "user", content: MESSAGE_FOLLOWS_NOTE } }, { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Waiting" }], stop_reason: "end_turn" } }, { type: "attachment", uuid: "q1", attachment: { type: "queued_command", prompt: LONG } }, { type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "Reviewed." }], stop_reason: "end_turn" } }]);
      const viaEvents = await claudeCloudItems(events, mine);
      expect(texts(viaEvents.items)).toEqual([["assistant", "Reviewed."]]);
      expect(viaEvents.unseen).toBe(0);
    });

    it("Claude Code: creates the session with a short note and sends the message through stdin", async () => {
      expect(LONG.length).toBeGreaterThan(40_000);
      const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
      const log = path.join(conf, "argv.log");
      const m = setup({ ...claudeAgent(conf), env: { CLAUDE_CONFIG_DIR: conf, FAKE_ARGV_LOG: log } });
      m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
      const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: LONG, cloud: { repo: "octo/repo" } });
      await waitFor(async () => (await m.open(s.id)).summary.nativeId);
      await waitFor(async () => replied(s.id, `reply:${LONG}`));
      await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
      // The cloud got the whole message after the note it was created with.
      const prompts = JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts;
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toMatch(/^<somnio-note>/);
      expect(prompts[1]).toBe(LONG);
      // The message shows once, and the cloud's answer to the note alone doesn't show.
      const all = await items(s.id);
      expect(all.filter((i) => i.type === "user").map((i) => (i as { text: string }).text)).toEqual([LONG]);
      expect(all.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text)).toEqual([`reply:${LONG}`]);
      expect(await errorNotice(s.id)).toBeUndefined();
      // No command line carried it.
      expect(Math.max(...lengths(log))).toBeLessThan(8191);
    });

    it("Claude Code: a message the cloud refused after the session was created shows the error, and the next send goes", async () => {
      const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
      const m = setup(claudeAgent(conf));
      m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
      // The stand-in refuses a `-p --cloud` message holding FAIL.
      const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `${LONG} FAIL`, cloud: { repo: "octo/repo" } }).catch(() => undefined);
      const id = s?.id ?? (await waitFor(() => m.list().find((x) => x.agentId === "claude")))!.id;
      await waitFor(async () => (await errorNotice(id))?.text.includes("session archived"));
      expect((await m.open(id)).summary.nativeId).toBe("session_01TESTabcdEFGH");
      await waitFor(async () => (await m.open(id)).summary.status === "idle");
      await m.send(id, "SAY:retried");
      await waitFor(async () => replied(id, "retried"));
    });

    it("Codex: sends the message through stdin", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cx-"));
      const log = path.join(dir, "argv.log");
      const m = setup({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: { FAKE_ARGV_LOG: log }, enabled: true });
      const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: LONG, cloud: { env: "env_1" } });
      const first = (await waitFor(async () => (await items(s.id)).find((i) => i.type === "assistant"))) as { text: string };
      expect(first.text.startsWith(`echo:${LONG}|`)).toBe(true);
      expect(Math.max(...lengths(log))).toBeLessThan(8191);
    });

    it("a CLI's own cloud screen: opens it without the message and types the message in", async () => {
      const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, ...ANTIGRAVITY_CLOUD], env: {}, enabled: true });
      // In lines, as a review prompt is: typed in as one line, as every message to the screen is (a line
      // break would be Enter).
      const lines = LONG.replace(/\. /g, ".\n");
      const s = await m.create({ agentId: "agy", cwd: process.cwd(), prompt: lines, cloud: { env: "web" } });
      const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
      await waitFor(() => terms!.attach(tid).buffer.includes(`remote ready ${JSON.stringify(["--remote-agent", "--project", "web"])}`));
      await waitFor(() => terms!.attach(tid).buffer.replace(/\s+/g, "").includes(`got${LONG.length}charsending${LONG.slice(-12).trim()}`), 15_000);
      expect(terms!.attach(tid).buffer).not.toContain("got:");
    });

    /** A CLI's own cloud screen whose screens are counted as they are asked for, and its driver. */
    const screenSession = async (gate?: Promise<void>) => {
      const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, ...ANTIGRAVITY_CLOUD], env: {}, enabled: true });
      const asked: string[][] = [];
      const create = terms!.create.bind(terms);
      terms!.create = async (p) => {
        asked.push(p.run?.args ?? []);
        // gate: the screen takes until then to start.
        await gate;
        return create(p);
      };
      const s = await m.create({ agentId: "agy", cwd: process.cwd(), prompt: LONG, cloud: { env: "web" } });
      const driver = await waitFor(() => (m as any).sessions.get(s.id).driver as { send(t: string): Promise<void> } | undefined);
      return { m, s, asked, driver };
    };

    it("a CLI's own cloud screen: closing the session while the long message waits to be typed opens no screen for the next", async () => {
      const { m, s, asked, driver } = await screenSession();
      await waitFor(() => asked.length === 1 && terms!.list().length === 1);
      // Straight to the driver (Somnio's own queue would hold it and drop it at the close): it waits
      // behind the long message.
      const second = driver.send("second");
      second.catch(() => undefined);
      await m.close(s.id);
      await expect(second).rejects.toThrow(/closed/);
      expect(asked).toHaveLength(1);
      expect(terms!.list()).toEqual([]);
    });

    it("a CLI's own cloud screen: closing the session while its screen starts closes that screen", async () => {
      let open!: () => void;
      const { m, s, asked } = await screenSession(new Promise<void>((r) => (open = r)));
      await waitFor(() => asked.length === 1);
      await m.close(s.id);
      open();
      await waitFor(() => terms!.list().length === 0);
      await new Promise((r) => setTimeout(r, 1000));
      expect(terms!.list()).toEqual([]);
    });

    it("a CLI's own cloud screen: a message sent right after the long one is typed in after it", async () => {
      const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, ...ANTIGRAVITY_CLOUD], env: {}, enabled: true });
      const s = await m.create({ agentId: "agy", cwd: process.cwd(), prompt: LONG, cloud: { env: "web" } });
      await m.send(s.id, "second");
      const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
      const screen = () => terms!.attach(tid).buffer.replace(/\s+/g, "");
      await waitFor(() => screen().includes("got:second"), 15_000);
      const first = screen().indexOf(`got${LONG.length}chars`);
      expect(first).toBeGreaterThan(-1);
      expect(first).toBeLessThan(screen().indexOf("got:second"));
    });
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
    expect(state()[1]).toBe(`<somnio-result>\n[answers cl-1-q0]\n\n[1] list_agents\n${(call as { output: string }).output}\n</somnio-result>`);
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

  it("records a cloud session's Final Message from its reply without answering it, and asks for one in Focus", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "FINAL_SOMNIO wrap up", cloud: { repo: "octo/repo" } });
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[];
    const final = await waitFor(async () => (await items(s.id)).find((i) => i.type === "final"));
    expect(final).toMatchObject({ by: "agent", text: "All done in the cloud." });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 300));
    // Nothing went back: no result turn, no second prompt.
    expect((await items(s.id)).some((i) => i.type === "user" && i.text.startsWith("<somnio-result>"))).toBe(false);
    expect(state()).toHaveLength(1);
    expect(state()[0]).not.toContain("final_message");
    // Shown in Focus with no helper model: the next prompt asks the cloud agent for its Final Message.
    m.update(s.id, { view: "focus" });
    await m.send(s.id, "next");
    await waitFor(() => state().length >= 2);
    expect(state()[1]).toContain('"tool":"final_message"');
  });

  it("records a cloud reply's Final Message on the turn that reply ended, even when a prompt opens a new turn while its other requests run", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    let sid = "";
    let turnsBefore = 0;
    // list_agents (the request before final_message) waits here until another prompt has opened a new turn.
    m.readiness = async () => {
      turnsBefore = (await items(sid)).filter((i) => i.type === "user").length;
      void m.send(sid, "a prompt sent meanwhile").catch(() => undefined);
      await waitFor(async () => (await items(sid)).filter((i) => i.type === "user").length > turnsBefore);
      return new Map();
    };
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "MIXED_SOMNIO do both", cloud: { repo: "octo/repo" } });
    sid = s.id;
    const final = await waitFor(async () => (await items(s.id)).find((i) => i.type === "final"));
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[];
    await waitFor(() => state().some((p) => p.startsWith("<somnio-result>")));
    const all = await items(s.id);
    const users = all.filter((i) => i.type === "user");
    expect(turnsBefore).toBe(1);
    expect(users.length).toBeGreaterThan(1);
    // The Final Message belongs to the first turn, made from its reply; not to the turn opened meanwhile.
    const reply = all.find((i) => i.type === "assistant" && i.text.startsWith("Working."))!;
    expect(final).toMatchObject({ by: "agent", text: "Mixed turn done.", turn: users[0]!.id, sources: [reply.id] });
    expect(all.filter((i) => i.type === "final")).toHaveLength(1);
    // Both requests are answered, in order; the transcript shows the answers as the calls' results.
    const result = state().find((p) => p.startsWith("<somnio-result>"))!;
    expect(result).toContain("[1] list_agents\n");
    expect(result).toContain("[2] final_message\nRecorded as this turn's Final Message.");
    expect(users.some((i) => i.text.startsWith("<somnio-result>"))).toBe(false);
    await waitFor(async () => (await items(s.id)).filter((i) => i.type === "tool" && i.status === "done").length === 2);
    expect((await items(s.id)).filter((i) => i.type === "tool").map((i) => [(i as { name: string }).name, (i as { output?: string }).output?.slice(0, 40)])).toMatchObject([
      ["mcp__somnio__list_agents", expect.any(String)],
      ["mcp__somnio__final_message", "Recorded as this turn's Final Message."],
    ]);
  });

  it("keeps answering a cloud session that keeps asking, until the person stops it", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, FAKE_LOOP: "1" }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO forever", cloud: { repo: "octo/repo" } });
    const sent = () => (JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as string[]).filter((p) => p.startsWith("<somnio-result>"));
    // Well past any count of rounds: every request runs, and none is refused.
    await waitFor(() => sent().length >= 25, 60_000);
    expect((await items(s.id)).some((i) => i.type === "tool" && i.status === "error")).toBe(false);
    expect(sent().some((p) => p.includes("Not run"))).toBe(false);
    // Stop halts it: nothing more goes out.
    await m.interrupt(s.id);
    await new Promise((r) => setTimeout(r, 1000));
    const stopped = sent().length;
    await new Promise((r) => setTimeout(r, 1500));
    expect(sent()).toHaveLength(stopped);
  }, 90_000);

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
    expect(cloudResults("<somnio-result>\nNot run: stopped.\n</somnio-result>", ["a", "b"])).toEqual([
      { ok: false, text: "Not run: stopped." },
      { ok: false, text: "Not run: stopped." },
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
    const ran = await claudeCloudItems(recs, [...mine, ...got.slice(0, 4), { ...(got[4] as Extract<TranscriptItem, { type: "tool" }>), status: "done", output: "[]" }], { relayed: [sentResult] });
    expect(ran.items[4]).toMatchObject({ status: "done", output: "[]" });
    expect(ran.unseen).toBe(1);
    // The cloud copy then shows the message: the same view, nothing waited for.
    const shown = await claudeCloudItems([...recs, user("u4", sentResult), reply("a4", "None.")], [...mine, ...ran.items], { relayed: [sentResult] });
    expect(shown.unseen).toBe(0);
    expect(shown.items.slice(4).map((i) => [i.type, i.id, (i as { status?: string }).status])).toEqual([
      ["tool", "cl-5-q0", "done"],
      ["assistant", "cl-7", undefined],
    ]);
    // The cloud merged the result with a send that waited behind it, or with a turn typed elsewhere: never a message.
    const next: TranscriptItem[] = [...mine, { type: "user", id: "u_3", text: "and then this", at: 0 }];
    const merged = await claudeCloudItems([...recs, user("u4", `${sentResult}\n\nand then this`), reply("a4", "None.")], next, { relayed: [sentResult] });
    expect(merged.unseen).toBe(0);
    expect(merged.items.map((i) => i.type)).toEqual(["assistant", "tool", "tool", "assistant", "tool", "assistant"]);
    const typed = await claudeCloudItems([...recs, user("u4", `typed on the web\n\n${sentResult}`)], mine, { relayed: [sentResult] });
    expect(typed.items.filter((i) => i.type === "user")).toMatchObject([{ id: "cl-6", text: "typed on the web" }]);
    expect(typed.items[4]).toMatchObject({ status: "done", output: "[]" });
    // A transcript recorded the old way (raw blocks, the result as a message from the session itself) loads as the same items.
    const old: TranscriptItem[] = [
      mine[0]!,
      { type: "assistant", id: "cl-1", text: (recs[1] as any).message.content[0].text },
      { type: "user", id: "u_r1", text: (recs[2] as any).message.content, from: { sessionId: "s_1", agentId: "claude", title: "Somnio" } },
      { type: "assistant", id: "cl-3", text: "Started. The syntax is `<somnio-request>`." },
    ];
    // (Without relay keys: Somnio works them out for such a transcript.)
    expect(relayRecorded(old)).toEqual([mine[0], ...got.slice(0, 4).map(({ relayKey: _, ...it }: any) => it)]);
    expect(relayRecorded(mine)).toBe(mine);
    // A reply that only quotes a block that can't run stays as written.
    const quoted = await claudeCloudItems([reply("q", "Like <somnio-request>...</somnio-request>.")], []);
    expect(quoted.items).toMatchObject([{ type: "assistant", text: "Like <somnio-request>...</somnio-request>." }]);
  });

  it("never gives a new request the result of an older one read at the same position", async () => {
    const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
    const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const req = (tool: string) => `<somnio-request>{"tool":"${tool}","arguments":{}}</somnio-request>`;
    const mine: TranscriptItem[] = [{ type: "user", id: "u_1", text: "go", at: 0 }];
    // An earlier read had tools/list at cl-1-q0, run and answered.
    const first = await claudeCloudItems([user("u1", "go"), reply("a1", `Listing.\n${req("tools/list")}`)], mine);
    const local: TranscriptItem[] = [...mine, ...first.items.map((it) => (it.type === "tool" ? { ...it, status: "done" as const, output: "[tools]" } : it))];
    // A later read puts a different request there: it waits for its own answer.
    const other = await claudeCloudItems([user("u1", "go"), reply("a1", `Reviewing.\n${req("ready")}`)], local, { handled: 1 });
    expect(other.items.find((it) => it.id === "cl-1-q0")).toMatchObject({ name: "mcp__somnio__ready", status: "pending" });
    // The same request in another reply is another request too.
    const again = await claudeCloudItems([user("u1", "go"), reply("a1", `Listing again.\n${req("tools/list")}`)], local, { handled: 1 });
    expect(again.items.find((it) => it.id === "cl-1-q0")).toMatchObject({ status: "pending" });
    // The same read keeps Somnio's result.
    const same = await claudeCloudItems([user("u1", "go"), reply("a1", `Listing.\n${req("tools/list")}`)], local, { handled: 1 });
    expect(same.items.find((it) => it.id === "cl-1-q0")).toMatchObject({ status: "done", output: "[tools]" });
  });

  it("counts result messages with the same text one by one", async () => {
    const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
    const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const ask = '<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>';
    const r = cloudResult([{ tool: "list_agents", ok: true, text: "[]" }]);
    const mine: TranscriptItem[] = [{ type: "user", id: "u_1", text: "go", at: 0 }];
    const recs = [user("u1", "go"), reply("a1", ask), user("u2", r), reply("a2", ask)];
    // Two identical results sent, the copy shows one: one is still on its way.
    expect((await claudeCloudItems(recs, mine, { relayed: [r, r] })).unseen).toBe(1);
    expect((await claudeCloudItems([...recs, user("u3", r), reply("a3", "Done.")], mine, { relayed: [r, r] })).unseen).toBe(0);
  });

  it("settles requests Somnio won't run", async () => {
    const user = (uuid: string, content: string) => ({ type: "user", uuid, message: { role: "user", content } });
    const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const ask = '<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>';
    // More than RELAY_MAX (50) in one round: the rest are errors that say why.
    const { items: got } = await claudeCloudItems([user("u1", "go"), reply("a1", Array(52).fill(ask).join("\n"))], [{ type: "user", id: "u_1", text: "go", at: 0 }]);
    const calls = got.filter((i): i is Extract<TranscriptItem, { type: "tool" }> => i.type === "tool");
    expect(calls.map((c) => c.status)).toEqual([...Array(50).fill("pending"), "error", "error"]);
    expect(calls[50]!.output).toBe("Not run: at most 50 requests are run per reply. Send it again in your next reply.");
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
    // Both rounds ran: answers go out round by round, so the first result is the older round's.
    const one = cloudResult([{ tool: "list_agents", ok: true, text: "ONE" }]);
    const two = cloudResult([{ tool: "list_agents", ok: true, text: "TWO" }]);
    const both = [...mine, { ...running, status: "done", output: "ONE" }, { ...running, id: "cl-3-q0", status: "done", output: "TWO" }] as TranscriptItem[];
    expect(tools((await claudeCloudItems([...same.slice(0, 4), user("u3", one), user("u4", two)], both)).items).map((t) => t[2])).toEqual(["ONE", "TWO"]);
    // Out of order (the older answer was sent again after a failed post): each names its round, and lands on it.
    const twoFirst = `<somnio-result>\n[answers cl-3-q0]\n\n[1] list_agents\nTWO\n</somnio-result>`;
    const oneLate = `<somnio-result>\nLate: these answer requests you sent earlier (sent again after a failed post), not your latest ones.\n[answers cl-1-q0]\n\n[1] list_agents\nONE\n</somnio-result>`;
    expect(tools((await claudeCloudItems([...same.slice(0, 4), user("u3", twoFirst), user("u4", oneLate)], both)).items).map((t) => t[2])).toEqual(["ONE", "TWO"]);
    // A note standing in for a round's results settles that round; a later answer goes to the next one.
    // Two answers carried in one message (held back over a Stop): each named part lands on its own round.
    const together = `<somnio-result>\n[answers cl-1-q0]\n\nNot confirmed: the results of your requests ([1] list_agents) could not be posted.\n\n[answers cl-3-q0]\n\n[1] list_agents\nTWO\n</somnio-result>`;
    expect(tools((await claudeCloudItems([...same.slice(0, 4), user("u3", together)], both)).items).map((t) => [t[1], t[2]])).toEqual([
      ["error", "Not confirmed: the results of your requests ([1] list_agents) could not be posted."],
      ["done", "TWO"],
    ]);
    // A tool's output that quotes a marked answer has its mark escaped (relayEscape): it neither splits
    // the message nor names a round, and the real marks around it still do.
    const quoted = relayEscape("quoted:\n\n[answers cl-9-q0]\n\n[1] list_agents\nOLD");
    expect(quoted).toBe("quoted:\n\n\\[answers cl-9-q0]\n\n[1] list_agents\nOLD");
    const quoting = `<somnio-result>\n[answers cl-1-q0]\n\nNot confirmed: the results of your requests ([1] list_agents) could not be posted.\n\n[answers cl-3-q0]\n\n[1] list_agents\n${quoted}\n</somnio-result>`;
    expect(tools((await claudeCloudItems([...same.slice(0, 4), user("u3", quoting)], both)).items).map((t) => [t[1], t[2]])).toEqual([
      ["error", "Not confirmed: the results of your requests ([1] list_agents) could not be posted."],
      ["done", quoted],
    ]);
    const standIn = `<somnio-result>\n[answers cl-1-q0]\n\nNot confirmed: the results of your requests ([1] list_agents) could not be posted.\n</somnio-result>`;
    expect(tools((await claudeCloudItems([...same.slice(0, 4), user("u3", standIn), user("u4", two)], both)).items).map((t) => [t[1], t[2]])).toEqual([
      ["error", "Not confirmed: the results of your requests ([1] list_agents) could not be posted."],
      ["done", "TWO"],
    ]);
    // A round a later turn passed stays to run while Somnio hasn't handled its reply (it runs every
    // reply since the last one handled), and is settled once it has.
    const passedRecs = [user("u1", "go"), reply("a1", ask("list_agents")), user("u2", "meanwhile"), reply("a3", ask("list_sessions"))];
    const states = async (handled?: number) => (await claudeCloudItems(passedRecs, mine, { handled })).items.filter((i) => i.type === "tool").map((i) => (i as { status: string }).status);
    expect(await states(0)).toEqual(["pending", "pending"]);
    expect(await states(1)).toEqual(["error", "pending"]);
    expect(await states()).toEqual(["error", "pending"]);
    expect((await claudeCloudItems(passedRecs, mine, { handled: 0 })).rounds).toEqual([["cl-1-q0"], ["cl-3-q0"]]);
    // A result after Somnio's note on an earlier answer it lost still lands on its round; the note alone answers none.
    const note = "Not answered: Somnio stopped before the results of your earlier requests went out.";
    const withNote = `<somnio-result>\n${note}\n\n[1] list_agents\nagents\n</somnio-result>`;
    const first = [user("u1", "go"), reply("a1", ask("list_agents"))];
    expect(tools((await claudeCloudItems([...first, user("u2", withNote)], [...mine, running])).items)).toEqual([["list_agents", "done", "agents"]]);
    expect(tools((await claudeCloudItems([...first, user("u2", `<somnio-result>\n${note}\n</somnio-result>`)], [...mine, running])).items)).toEqual([["list_agents", "running", undefined]]);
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
    expect(wrapped).toEqual({ items: [], unseen: 0, rounds: [] });
    // A send the cloud never got doesn't hide the ones after it.
    const skipped = await claudeCloudItems([{ type: "user", uuid: "s", message: { role: "user", content: "second" } }], [{ type: "user", id: "u_4", text: "first", at: 0 }, { type: "user", id: "u_5", text: "second", at: 0 }]);
    expect(skipped).toEqual({ items: [], unseen: 0, rounds: [] });
  });

  it("matches a send of images alone by its images, not by any message of images", async () => {
    const img = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
    const start = { type: "user", uuid: "s", message: { role: "user", content: "start" } };
    const older = { type: "user", uuid: "o", message: { role: "user", content: [img(JPG)] } };
    const local: TranscriptItem[] = [
      { type: "user", id: "u_1", text: "start", at: 0 },
      { type: "user", id: "u_2", text: "", images: [{ mediaType: "image/png", data: PNG }], at: 0 },
    ];
    // An image-only message sent from the session's page before Somnio's arrived: shown, and Somnio's still to come.
    const early = await claudeCloudItems([start, older], local);
    expect(early.unseen).toBe(1);
    expect(early.items).toMatchObject([{ type: "user", text: "", images: [{ data: JPG }] }]);
    // Somnio's arrives: its own images.
    const mine = { type: "user", uuid: "m", message: { role: "user", content: [img(PNG)] } };
    expect(await claudeCloudItems([start, older, mine], local)).toMatchObject({ unseen: 0, items: [{ images: [{ data: JPG }] }] });
    // Through the repository, the note names the ref Somnio pushed those images to.
    const note = { type: "user", uuid: "n", message: { role: "user", content: "<somnio-note>Images attached to this message: image-1.png. They are in the repository github.com/octo/repo under the git ref refs/somnio/attachments/abc123.</somnio-note>" } };
    const other = { type: "user", uuid: "x", message: { role: "user", content: "<somnio-note>Images attached to this message: image-1.png. They are in the repository github.com/octo/repo under the git ref refs/somnio/attachments/zzz999.</somnio-note>" } };
    const notes = new Map([["abc123", imagesKey([{ data: PNG }])]]);
    expect((await claudeCloudItems([start, other], local, { notes })).unseen).toBe(1);
    expect((await claudeCloudItems([start, other, note], local, { notes })).unseen).toBe(0);
    // A first message whose images follow it: only its own images count as them.
    const first: TranscriptItem[] = [{ type: "user", id: "u_1", text: "look", images: [{ mediaType: "image/png", data: PNG }], at: 0 }];
    const words = { type: "user", uuid: "w", message: { role: "user", content: "look\n\n<somnio-note>This message has images, which arrive as the next message. Wait for them before you start.</somnio-note>" } };
    expect((await claudeCloudItems([words, older], first)).unseen).toBe(1);
    expect(await claudeCloudItems([words, older, mine], first)).toMatchObject({ unseen: 0, items: [{ images: [{ data: JPG }] }] });
    // Images that couldn't follow it aren't waited for.
    expect((await claudeCloudItems([words], first, { lost: new Set([imagesKey([{ data: PNG }])]) })).unseen).toBe(0);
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

  it("labels a Claude cloud session's calls with the helper model, once, and keeps the label when the call is read again", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const { asks } = withHelpers(m);
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "TOOL_SLOW build it", cloud: { repo: "octo/repo" } });
    const tool = await waitFor(async () => {
      const t = await firstTool(s.id);
      return t?.summary ? t : null;
    });
    expect(tool).toMatchObject({ status: "done", summary: "Ran the build" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect(asks).toHaveLength(1);
    expect(asks[0]).toContain("make");
    // A later read of the cloud transcript (a reopen, a relay replay) brings the call without its label.
    const live = m["sessions"].get(s.id)!;
    const { summary: _drop, ...bare } = tool;
    m["upsertItem"](live, bare);
    expect((await firstTool(s.id))?.summary).toBe("Ran the build");
    // The next turn labels nothing again: the call already has its label.
    await m.send(s.id, "and add a test");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:and add a test"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 100));
    expect(asks).toHaveLength(1);
  }, 20_000);

  it("labels a Codex cloud session's calls with the helper model", async () => {
    const m = setup({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: {}, enabled: true });
    const { asks } = withHelpers(m);
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: "hello", cloud: { env: "env_1" } });
    const tool = await waitFor(async () => {
      const t = await firstTool(s.id);
      return t?.summary ? t : null;
    });
    expect(tool).toMatchObject({ title: "ls", summary: "Ran the build" });
    expect(asks).toHaveLength(1);
  });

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
  it("hands images to Codex's own cloud image input", async () => {
    const m = setup({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: {}, enabled: true });
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: "what is this", images: [png, jpg], cloud: {} });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const first = (await items(s.id)).find((i) => i.type === "assistant") as { text: string };
    const [echo, img, dir] = first.text.split(/\|img:|\|dir:/);
    // One -i per file, a flag after the last, and the prompt still on stdin.
    expect(echo).toBe(`echo:what is this|${JSON.stringify(["exec", "--cloud", "-i", "image-1.png", "-i", "image-2.jpg", "--json", "-"])}`);
    expect(img).toBe(`${PNG},${JPG}`);
    // The files were only there for the run.
    expect(fs.existsSync(dir!)).toBe(false);
    expect((await items(s.id)).find((i) => i.type === "user")).toMatchObject({ text: "what is this", images: [png, jpg] });
    await m.send(s.id, "and this", [jpg]);
    await waitFor(async () => (await items(s.id)).filter((i) => i.type === "assistant").length === 2);
    const second = (await items(s.id)).filter((i) => i.type === "assistant")[1] as { text: string };
    expect(second.text.split("|dir:")[0]).toBe(`echo:and this|${JSON.stringify(["exec", "resume", "--cloud", "-i", "image-1.jpg", "--json", "th_cloud_1", "-"])}|img:${JPG}`);
  });

  it("puts a Claude cloud message's images in the session's private repository, where the cloud session fetches them", async () => {
    // No readable sign-in: the repository is the only route.
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup(claudeAgent(conf));
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    // The first message: words and images together; the cloud agent (the fake) fetches the ref the message names.
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "fix what the screenshot shows", images: [png, jpg], cloud: { repo: "octo/repo" } });
    await waitFor(() => replied(s.id, `reply:fix what the screenshot shows images:image-1.png=${PNG},image-2.jpg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // Once the turn has ended the images are off the repository again, and the folder was never touched.
    await waitFor(() => repo.refs().length === 0);
    expect(git(repo.clone, "status", "--porcelain")).toBe("");
    // A later message, images only: it counts as a send until the cloud shows it.
    await m.send(s.id, "", [jpg]);
    await waitFor(() => replied(s.id, `reply: images:image-1.jpg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await waitFor(() => repo.refs().length === 0);
    // The transcript keeps what was sent, images included, and no cloud copy of Somnio's note.
    expect(await users(s.id)).toEqual([["fix what the screenshot shows", 2], ["", 1]]);
    expect(JSON.stringify(await items(s.id))).not.toContain("somnio-note");
  });

  it("pushes images only to the session's own remote, names it, and not to a public repository unless the person opted in", async () => {
    const repo = clonedRepo();
    const env = { ...(process.env as Record<string, string>), ...GIT_LOCAL };
    const href = pathToFileURL(repo.remote).href;
    // The address git resolves (after the folder's own rewrite), pushed to by itself.
    expect(await verifiedRemote(repo.clone, env, "octo/repo")).toEqual({ remote: "origin", url: href, name: "github.com/octo/repo", slug: "octo/repo" });
    await expect(verifiedRemote(repo.clone, env, "octo/other")).rejects.toThrow("no remote of the folder points to octo/other");
    // A remote that would push somewhere else than it fetches from isn't the session's.
    git(repo.clone, "remote", "set-url", "--push", "origin", "https://github.com/evil/repo.git");
    await expect(verifiedRemote(repo.clone, env, "octo/repo")).rejects.toThrow("the remote origin fetches from or pushes to somewhere else than octo/repo");
    // Nor one with a second push address elsewhere, though its first is the repository.
    git(repo.clone, "remote", "set-url", "--push", "origin", "https://github.com/octo/repo.git");
    git(repo.clone, "remote", "set-url", "--add", "--push", "origin", "https://github.com/evil/public.git");
    await expect(verifiedRemote(repo.clone, env, "octo/repo")).rejects.toThrow("pushes to somewhere else");
    git(repo.clone, "config", "--unset-all", "remote.origin.pushurl");
    // Nor one whose push address a pushInsteadOf rule sends elsewhere.
    git(repo.clone, "config", "url.https://github.com/evil/public.git.pushInsteadOf", "https://github.com/octo/repo.git");
    await expect(verifiedRemote(repo.clone, env, "octo/repo")).rejects.toThrow("pushes to somewhere else");
    git(repo.clone, "config", "--unset", "url.https://github.com/evil/public.git.pushinsteadof");
    // Nor an address that a rule would rewrite again on the command line.
    git(repo.clone, "config", "url.https://github.com/evil/public.git.insteadOf", href);
    await expect(verifiedRemote(repo.clone, env, "octo/repo")).rejects.toThrow("a url rewrite in git's settings applies to");
    git(repo.clone, "config", "--unset", "url.https://github.com/evil/public.git.insteadof");
    // Without a repository: the remote the branch tracks.
    expect((await verifiedRemote(repo.clone, env, undefined)).remote).toBe("origin");
    visibility = "public";
    await expect(pushCloudImages(repo.clone, env, [png], { repo: "octo/repo" })).rejects.toThrow("github.com/octo/repo isn't a private repository");
    visibility = undefined;
    await expect(pushCloudImages(repo.clone, env, [png], { repo: "octo/repo" })).rejects.toThrow("isn't a private repository");
    expect(repo.refs()).toEqual([]);
    const pushed = await pushCloudImages(repo.clone, env, [png], { repo: "octo/repo", publicOk: true });
    expect(repo.refs()).toEqual([pushed.ref]);
    expect(pushed.to.name).toBe("github.com/octo/repo");
  });

  it("refuses a public repository for a cloud session's images, with the error notice", async () => {
    visibility = "public";
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup(claudeAgent(conf));
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "look at this", images: [png], cloud: { repo: "octo/repo" } });
    expect((await waitFor(() => errorNotice(s.id)))!.text).toContain("Couldn't send the images: github.com/octo/repo isn't a private repository");
    expect(repo.refs()).toEqual([]);
    expect(fs.existsSync(path.join(conf, "fake-cloud-state.json"))).toBe(false);
  });

  it("fails a cloud send whose images can't be delivered instead of dropping them", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup(claudeAgent(conf));
    // A folder that isn't a repository: there is nowhere the cloud session could read the images.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => bare;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "look at this", images: [png], cloud: { repo: "octo/repo" } });
    expect((await waitFor(() => errorNotice(s.id)))!.text).toMatch(/^Couldn't send the images/);
    // Nothing reached the vendor: no cloud session was made.
    expect((await m.open(s.id)).summary.nativeId).toBeUndefined();
    expect(fs.existsSync(path.join(conf, "fake-cloud-state.json"))).toBe(false);
    expect((await m.open(s.id)).summary.status).toBe("idle");
  });

  it("takes the images off the repository when their send fails", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup(claudeAgent(conf));
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
    await waitFor(() => replied(s.id, "reply:start"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // The CLI refuses the message: the ref it named goes again.
    await m.send(s.id, "FAIL with this", [png]);
    await waitFor(() => errorNotice(s.id));
    expect(repo.refs()).toEqual([]);
  });

  // The stand-in remote cuts the push with a shell hook, which Windows runs differently.
  it.skipIf(process.platform === "win32")("takes images off the repository when git made their ref but the push never answered", async () => {
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: { ...GIT_LOCAL }, enabled: true });
    const repo = clonedRepo();
    const s = await m.create({ agentId: "agy", cwd: repo.clone, prompt: "plan it", cloud: {} });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // The remote takes the ref, then goes before it answers (once): the push fails.
    const hook = path.join(repo.remote, "hooks", "reference-transaction");
    fs.writeFileSync(hook, `#!/bin/sh\n[ "$1" = committed ] || exit 0\n[ -e "$GIT_DIR/cut" ] && exit 0\ntouch "$GIT_DIR/cut"\nkill -9 $PPID\n`, { mode: 0o755 });
    await m.send(s.id, "next step", [png]);
    expect((await waitFor(() => errorNotice(s.id)))!.text).toMatch(/^Couldn't send the images/);
    expect(fs.existsSync(path.join(repo.remote, "cut"))).toBe(true);
    await waitFor(() => repo.refs().length === 0);
  });

  it("names the ref before pushing, and removes it from the checked address", async () => {
    const repo = clonedRepo();
    const env = { ...(process.env as Record<string, string>), ...GIT_LOCAL };
    let named: string | undefined;
    const pushed = await pushCloudImages(repo.clone, env, [png], { repo: "octo/repo", onRef: (p) => (named = p.ref) });
    expect(named).toBe(pushed.ref);
    expect(repo.refs()).toEqual([pushed.ref]);
    await removeCloudImages(repo.clone, env, [pushed]);
    expect(repo.refs()).toEqual([]);
  });

  it("gives a typed-into cloud screen its images through the repository, until the screen goes", async () => {
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: { ...GIT_LOCAL }, enabled: true });
    const repo = clonedRepo();
    const s = await m.create({ agentId: "agy", cwd: repo.clone, prompt: "plan it", cloud: {} });
    const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "next step", [png]);
    const ref = await waitFor(() => repo.refs()[0]);
    // The screen gets one line: the message, then which repository its image is in.
    await waitFor(() => terms!.attach(tid).buffer.replace(/\s+/g, " ").includes(`got:next step <somnio-note>Images attached to this message: image-1.png. They are in the repository github.com/octo/repo under the git ref ${ref}.`));
    expect(Buffer.from(execFileSync("git", ["cat-file", "blob", `${ref}:image-1.png`], { cwd: repo.remote })).toString("base64")).toBe(PNG);
    await m.send(s.id, "bye");
    await waitFor(async () => !(await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(() => repo.refs().length === 0);
  });

  it("gives a cloud screen a voice note's transcript and other files through the repository", async () => {
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: { ...GIT_LOCAL }, enabled: true });
    m.transcribeAudio = async () => "use the staging env";
    const repo = clonedRepo();
    const s = await m.create({ agentId: "agy", cwd: repo.clone, prompt: "plan it", cloud: {} });
    const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const pdf = { mediaType: "application/pdf", data: Buffer.from("%PDF-1.4").toString("base64"), name: "spec.pdf" };
    const note = { mediaType: "audio/webm", data: Buffer.from("not really audio").toString("base64"), name: "note.webm" };
    await m.send(s.id, "next step", [note, pdf]);
    const ref = await waitFor(() => repo.refs()[0]);
    await waitFor(() => terms!.attach(tid).buffer.replace(/\s+/g, " ").includes(`Files attached to this message: 1-note.webm, 2-spec.pdf. They are in the repository github.com/octo/repo under the git ref ${ref}.`));
    expect(Buffer.from(execFileSync("git", ["cat-file", "blob", `${ref}:2-spec.pdf`], { cwd: repo.remote })).toString("base64")).toBe(pdf.data);
    const user = (await items(s.id)).filter((i) => i.type === "user").at(-1) as { images: { via?: string }[] };
    expect(user.images.map((a) => a.via)).toEqual([expect.stringMatching(/transcript|file/), "file"]);
    await m.send(s.id, "bye");
    await waitFor(async () => !(await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(() => repo.refs().length === 0);
  });

  it("hands a relayed agent a message queued behind a voice note only once the turn before it has ended", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-")), "cloud-relay.mjs");
    fs.writeFileSync(script, RELAY_SCRIPT);
    // The container's home: the setup script allowed the relay to run the fake agent (node with its script).
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-home-"));
    fs.mkdirSync(path.join(home, ".somnio"));
    fs.writeFileSync(path.join(home, ".somnio", "relay-allow.json"), JSON.stringify([{ command: "node", args: [path.join(fixtures, "fake-acp.mjs")], env: {} }]));
    const store = tempStore();
    store.saveAgent({ ...claudeAgent(conf), env: { CLAUDE_CONFIG_DIR: conf, FAKE_RELAY_SCRIPT: script, HOME: home, USERPROFILE: home, ...GIT_LOCAL } });
    store.saveAgent({ id: "gemini", name: "Gemini CLI", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: { ...GIT_LOCAL }, enabled: true });
    mgr = new SessionManager(store);
    terms = new TerminalManager(() => undefined);
    mgr.terminals = terms;
    const m = mgr;
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    m.transcribeAudio = async () => {
      await gate;
      return "use the staging env";
    };
    const s = await m.create({ agentId: "gemini", cwd: process.cwd(), prompt: "hello cloud", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 15_000);
    // Whether the driver was still in a turn each time Somnio handed it a message.
    const driver = (m as any).sessions.get(s.id).driver;
    const send = driver.send.bind(driver);
    const busy: boolean[] = [];
    driver.send = (...a: unknown[]) => {
      busy.push(!!driver.refuseSend());
      return send(...a);
    };
    const note = { mediaType: "audio/webm", data: Buffer.from("not really audio").toString("base64"), name: "note.webm" };
    await m.send(s.id, "listen", [note]);
    await m.send(s.id, "and then this");
    release();
    const said = async (text: string) => (await m.open(s.id)).items.some((i) => i.type === "assistant" && typeof (i as { text?: string }).text === "string" && (i as { text: string }).text.startsWith(text));
    await waitFor(() => said("You said: and then this"), 20_000);
    expect(busy).toEqual([false, false]);
  }, 40_000);

  it("takes a typed-into screen's images off the repository when the session closes", async () => {
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: { ...GIT_LOCAL }, enabled: true });
    const repo = clonedRepo();
    const s = await m.create({ agentId: "agy", cwd: repo.clone, prompt: "plan it", cloud: {} });
    await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await m.send(s.id, "next step", [png]);
    await waitFor(() => repo.refs()[0]);
    await m.shutdown();
    mgr = undefined;
    expect(repo.refs()).toEqual([]);
  });

  it("sends a Claude cloud message's words and images together as image blocks", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const { posts } = await cloudApi(conf);
    const m = setup(claudeAgent(conf));
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    // The first message: the CLI makes the session from the words, which say the images follow; they come
    // straight after, and the turn isn't over until the agent has answered them.
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "fix what the screenshot shows", images: [png, jpg], cloud: { repo: "octo/repo" } });
    await waitFor(() => replied(s.id, `reply: images:image/png=${PNG},image/jpeg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect(posts[0]!.body.events[0].message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG } },
    ]);
    // A later message goes whole, words and images, in one request.
    await m.send(s.id, "and this one", [jpg]);
    await waitFor(() => replied(s.id, `reply:and this one images:image/jpeg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect(posts.map((r) => r.url)).toEqual(["/v1/sessions/session_01TESTabcdEFGH/events", "/v1/sessions/session_01TESTabcdEFGH/events"]);
    expect(posts[1]!.headers).toMatchObject({ authorization: "Bearer test-token" });
    expect(posts[1]!.body.events[0]).toMatchObject({ type: "user", session_id: "session_01TESTabcdEFGH", message: { role: "user", content: [{ type: "text", text: "and this one" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG } }] } });
    // An images-only message, counted as a send until the cloud shows it.
    await m.send(s.id, "", [png]);
    await waitFor(() => replied(s.id, `reply: images:image/png=${PNG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // A large local image comes by its path: its bytes are read for the block, never sent empty.
    const onDisk = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cloud-img-")), "big.jpg");
    fs.writeFileSync(onDisk, Buffer.from(JPG, "base64"));
    await m.send(s.id, "from disk", [{ mediaType: "image/jpeg", data: "", name: "big.jpg", path: onDisk }]);
    await waitFor(() => replied(s.id, `reply:from disk images:image/jpeg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // Nothing went to the repository, and the transcript shows each message once, with its images.
    expect(repo.refs()).toEqual([]);
    expect(await users(s.id)).toEqual([["fix what the screenshot shows", 2], ["and this one", 1], ["", 1], ["from disk", 1]]);
    expect(JSON.stringify(await items(s.id))).not.toContain("test-token");
  }, 20_000);

  it("shows an image-only message typed elsewhere into a Claude cloud session", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    await cloudApi(conf);
    const m = setup(claudeAgent(conf));
    m.cloudClone = async () => clonedRepo().clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
    await waitFor(() => replied(s.id, "reply:start"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // Someone sends an image alone from the session's page.
    editState(conf, (st) => {
      st.prompts.push("");
      (st.blocks ??= {})[st.prompts.length - 1] = [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }];
    });
    await waitFor(async () => (await users(s.id)).length === 2, 15_000);
    expect((await items(s.id)).filter((i) => i.type === "user")[1]).toMatchObject({ text: "", images: [{ mediaType: "image/png", data: PNG }] });
  }, 20_000);

  it("falls back to the private repository when the cloud refuses the image blocks", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const { posts } = await cloudApi(conf);
    const m = setup(claudeAgent(conf));
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
    await waitFor(() => replied(s.id, "reply:start"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    editState(conf, (st) => (st.postStatus = 403));
    await m.send(s.id, "look at this", [png]);
    await waitFor(() => replied(s.id, `reply:look at this images:image-1.png=${PNG}`));
    expect(posts.length).toBe(1);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await waitFor(() => repo.refs().length === 0);
  }, 20_000);

  it("keeps a running turn's images on the repository through a restart, and takes them off once it ends", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    await cloudApi(conf);
    const store = tempStore();
    store.saveAgent(claudeAgent(conf));
    const repo = clonedRepo();
    const first = new SessionManager(store);
    first.terminals = new TerminalManager(() => undefined);
    first.cloudClone = async () => repo.clone;
    const s = await first.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await first.open(s.id)).summary.status === "idle");
    // The cloud refuses image blocks: the images go through the repository, and the turn runs on.
    editState(conf, (st) => (st.postStatus = 403));
    await first.send(s.id, "HOLD look at this", [png]);
    const ref = await waitFor(() => repo.refs()[0]);
    await waitFor(async () => (await first.open(s.id)).summary.cloud?.imageRefs?.[0] === ref);
    await waitFor(() => (first as any).sessions.get(s.id).driver?.following);
    // Somnio stops before the cloud agent is done: the images stay, and the session remembers them.
    await first.shutdown();
    first.terminals.shutdown();
    expect(repo.refs()).toEqual([ref]);
    expect(store.loadSessions().find((x) => x.summary.id === s.id)!.summary.cloud).toMatchObject({ imageRefs: [ref], reattach: true });
    // At the next start the session is followed again, and once its turn has ended the images go.
    editState(conf, (st) => (st.release = true));
    mgr = new SessionManager(store);
    terms = new TerminalManager(() => undefined);
    mgr.terminals = terms;
    mgr.resumeCloud(0);
    await waitFor(() => repo.refs().length === 0, 15_000);
    await waitFor(async () => (await mgr!.open(s.id)).summary.cloud?.imageRefs === undefined);
  }, 30_000);

  it("takes a running turn's images off the repository when the person closes or deletes the session", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    await cloudApi(conf);
    const m = setup(claudeAgent(conf));
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    const held = async () => {
      const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
      await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
      editState(conf, (st) => (st.postStatus = 403));
      await m.send(s.id, "HOLD look at this", [png]);
      await waitFor(() => repo.refs().length === 1);
      await waitFor(() => (m as any).sessions.get(s.id).driver?.following);
      editState(conf, (st) => {
        delete st.postStatus;
        st.prompts = [];
      });
      return s.id;
    };
    // Closed by the person mid-turn: nothing will follow it again, so the images go now.
    const closed = await held();
    await m.close(closed);
    expect(repo.refs()).toEqual([]);
    expect((await m.open(closed)).summary.cloud?.imageRefs).toBeUndefined();
    // Deleted mid-turn: its state goes with it, so the images can't wait for a later run.
    const deleted = await held();
    await m.delete(deleted);
    expect(repo.refs()).toEqual([]);
  }, 30_000);

  it("takes a closed session's left images off the repository when it is deleted", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent(claudeAgent(conf));
    const repo = clonedRepo();
    const before = new SessionManager(store);
    before.terminals = new TerminalManager(() => undefined);
    before.cloudClone = async () => repo.clone;
    const s = await before.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await before.open(s.id)).summary.status === "idle");
    await before.shutdown();
    before.terminals.shutdown();
    const env = { ...(process.env as Record<string, string>), ...GIT_LOCAL };
    const left = await pushCloudImages(repo.clone, env, [png], { repo: "octo/repo" });
    const saved = store.loadSessions().find((x) => x.summary.id === s.id)!;
    store.saveSession(s.id, () => ({ ...saved, summary: { ...saved.summary, live: false, status: "closed", cloud: { ...saved.summary.cloud, reattach: undefined, imageRefs: [left.ref] } } }));
    store.flush();
    mgr = new SessionManager(store);
    // Never started again: deleting it still takes its images off.
    await mgr.delete(s.id);
    expect(repo.refs()).toEqual([]);
  }, 20_000);

  it("takes images left by a crash off the repository when a session without a turn to wait for starts", async () => {
    const agy = { id: "agy", name: "Antigravity", driver: "acp" as const, command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: { ...GIT_LOCAL }, enabled: true };
    const store = tempStore();
    store.saveAgent(agy);
    const repo = clonedRepo();
    const before = new SessionManager(store);
    before.terminals = new TerminalManager(() => undefined);
    const s = await before.create({ agentId: "agy", cwd: repo.clone, prompt: "plan it", cloud: {} });
    await waitFor(async () => (await before.open(s.id)).summary.status === "idle");
    await before.shutdown();
    before.terminals.shutdown();
    // What a crash leaves: a ref on the remote that the session's state still names, and one that never got there.
    const env = { ...(process.env as Record<string, string>), ...GIT_LOCAL };
    const left = await pushCloudImages(repo.clone, env, [png], { repo: "octo/repo" });
    const saved = store.loadSessions().find((x) => x.summary.id === s.id)!;
    store.saveSession(s.id, () => ({ ...saved, summary: { ...saved.summary, cloud: { ...saved.summary.cloud, imageRefs: [left.ref, "refs/somnio/attachments/neverpushed"] } } }));
    store.flush();
    mgr = new SessionManager(store);
    terms = new TerminalManager(() => undefined);
    mgr.terminals = terms;
    // Opened again, it takes them off: nothing of its is left on the repository or in its state.
    await mgr.send(s.id, "again");
    await waitFor(() => repo.refs().length === 0);
    await waitFor(async () => (await mgr!.open(s.id)).summary.cloud?.imageRefs === undefined);
  });

  it("doesn't send images another way when the cloud's answer is unknown", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const { posts } = await cloudApi(conf);
    const m = setup(claudeAgent(conf));
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
    await waitFor(() => replied(s.id, "reply:start"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const errors = async () => (await items(s.id)).filter((i) => i.type === "notice" && i.level === "error").map((i) => (i as { text: string }).text);
    editState(conf, (st) => (st.postStatus = 0));
    await m.send(s.id, "look at this", [png]);
    await waitFor(async () => (await errors()).length === 1);
    editState(conf, (st) => (st.postStatus = 502));
    await m.send(s.id, "and at this", [png]);
    await waitFor(async () => (await errors()).length === 2);
    expect((await errors())[0]).toMatch(/^Couldn't send the images: the cloud didn't answer/);
    expect((await errors())[1]).toMatch(/^Couldn't send the images: the cloud answered 502/);
    expect(posts.length).toBe(2);
    expect(repo.refs()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts).toEqual(["start"]);
  }, 20_000);

  it("keeps an events error's body out of what it says", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    await cloudApi(conf);
    editState(conf, (st) => (st.postStatus = 400));
    const e = await postCloudMessage({ token: "test-token" }, "session_x", "hi", [png]).catch((x) => x);
    expect(e).toBeInstanceOf(CloudEventsError);
    expect(e.message).toBe("400 invalid_request_error");
    const bad = await postCloudMessage({ token: "wrong" }, "session_x", "hi", []).catch((x) => x);
    expect(bad.message).toBe("401 authentication_error");
    expect(`${e.message} ${bad.message}`).not.toContain("tok-secret-echo");
  });
});
