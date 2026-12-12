import { execFileSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import type { TranscriptItem } from "@somnio/protocol";
import { afterEach, describe, expect, it } from "vitest";

import { claudeCloudApi } from "../src/cloud-claude-api.js";
import { claudeCloudItems, claudeCloudSession, claudeTurnEnded, cloudArgs, cloudPolling, codexExecItem, screenText } from "../src/drivers/cloud.js";
import { parseClaudeTranscript } from "../src/history/claude.js";
import { parseGhStatus } from "../src/github.js";
import fs from "node:fs";
import os from "node:os";
import { claudeAccountSignedIn, cloudEnv, cloudFix, removeCloudCheckout, validRepo } from "../src/cloud-setup.js";
import { SessionManager } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
import { cloudRequests } from "../src/inbox.js";
import { batchCommandLine, programOf, TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fake = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
let api: http.Server | undefined;
afterEach(async () => {
  api?.close();
  api = undefined;
  claudeCloudApi.base = "http://127.0.0.1:9";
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

/**
 * The cloud's events endpoint, standing in for api.anthropic.com: an accepted message joins the fake
 * cloud conversation (the state the fake CLI's --teleport copies), with the images it carried.
 */
async function cloudApi(conf: string, status = 200): Promise<{ requests: { url: string; headers: http.IncomingHttpHeaders; body: any }[] }> {
  const requests: { url: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
  api = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8").on("data", (d) => (raw += d));
    req.on("end", () => {
      // Reading the conversation from the events feed: not served here, so the session reads a teleported copy.
      if (req.method === "GET") return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "not here" } }));
      const body = JSON.parse(raw);
      requests.push({ url: req.url ?? "", headers: req.headers, body });
      if (status === 200) {
        const file = path.join(conf, "fake-cloud-state.json");
        const st = JSON.parse(fs.readFileSync(file, "utf8"));
        for (const ev of body.events) {
          const blocks: any[] = ev.message.content;
          st.prompts.push(blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
          (st.images ??= {})[st.prompts.length - 1] = blocks.filter((b) => b.type === "image").map((b) => `${b.source.media_type}=${b.source.data}`).join(",");
        }
        fs.writeFileSync(file, JSON.stringify(st));
      }
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 200 ? { events: body.events } : { error: { message: "no" } }));
    });
  });
  await new Promise<void>((r) => api!.listen(0, "127.0.0.1", r));
  claudeCloudApi.base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  return { requests };
}

/** A Claude home that holds an account sign-in, as the CLI keeps it on Windows and Linux. */
function signedInHome(): string {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
  fs.writeFileSync(path.join(conf, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-test", expiresAt: Date.now() + 3_600_000 } }));
  fs.writeFileSync(path.join(conf, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-1" } }));
  return conf;
}

/** A session folder cloned from a repository (a bare one on disk stands in for GitHub). */
function clonedRepo(): { remote: string; clone: string; refs(): string[] } {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-remote-"));
  git(remote, "init", "--quiet", "--bare");
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  git(clone, "clone", "--quiet", remote, ".");
  return { remote, clone, refs: () => git(remote, "for-each-ref", "--format=%(refname)", "refs/somnio").split(/\r?\n/).filter(Boolean) };
}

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
    const result = await waitFor(async () => (await items(s.id)).find((i) => i.type === "user" && i.text.startsWith("<somnio-result>")));
    expect((result as { text: string }).text).toContain("[1] list_agents\n");
    expect((result as { text: string }).text).toContain("claude");
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text.startsWith("reply:<somnio-result>")));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 300));
    // Ran once: re-reading the conversation doesn't repeat it.
    expect((await items(s.id)).filter((i) => i.type === "user" && i.text.startsWith("<somnio-result>"))).toHaveLength(1);
    expect(state()).toHaveLength(2);
  });

  it("stops answering a cloud session that keeps asking", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf, FAKE_LOOP: "1" }, enabled: true });
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "ASK_SOMNIO forever", cloud: { repo: "octo/repo" } });
    const results = async () => (await items(s.id)).filter((i) => i.type === "user" && i.text.startsWith("<somnio-result>"));
    await waitFor(async () => (await results()).some((i) => (i as { text: string }).text.includes("Not run")), 30_000);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 500));
    // 20 answered rounds, one notice, then nothing more.
    expect(await results()).toHaveLength(21);
  }, 40_000);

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
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: {}, enabled: true });
    const s = await m.create({ agentId: "agy", cwd: process.cwd(), prompt: "plan it", cloud: {} });
    const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(() => terms!.attach(tid).buffer.includes(`remote ready ${JSON.stringify(["--remote-agent", "-i", "plan it"])}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "next step");
    await waitFor(() => terms!.attach(tid).buffer.includes("got:next step"));
    await m.send(s.id, "bye");
    await waitFor(async () => !(await m.open(s.id)).summary.cloud?.terminal);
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

  it("puts a Claude cloud message's images in the repository, where the cloud session fetches them", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    // The first message: the cloud agent (the fake) fetches the ref the message names and reads the files.
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "fix what the screenshot shows", images: [png, jpg], cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === `reply:fix what the screenshot shows images:image-1.png=${PNG},image-2.jpg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // Once the turn has ended the images are off the repository again, and the folder was never touched.
    await waitFor(() => repo.refs().length === 0);
    expect(git(repo.clone, "status", "--porcelain")).toBe("");
    // A later message, images only.
    await m.send(s.id, "", [jpg]);
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === `reply: images:image-1.jpg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await waitFor(() => repo.refs().length === 0);
    // The transcript keeps what was sent, images included, and no cloud copy of Somnio's note.
    const users = (await items(s.id)).filter((i) => i.type === "user") as { text: string; images?: unknown[] }[];
    expect(users.map((u) => [u.text, u.images?.length])).toEqual([["fix what the screenshot shows", 2], ["", 1]]);
    expect(JSON.stringify(await items(s.id))).not.toContain("somnio-note");
  });

  it("fails a cloud send whose images can't be delivered instead of dropping them", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    // A folder that isn't a repository: there is nowhere the cloud session could read the images.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => bare;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "look at this", images: [png], cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "notice" && i.level === "error" && i.text.startsWith("Couldn't send the images")));
    // Nothing reached the vendor: no cloud session was made.
    expect((await m.open(s.id)).summary.nativeId).toBeUndefined();
    expect(fs.existsSync(path.join(conf, "fake-cloud-state.json"))).toBe(false);
    expect((await m.open(s.id)).summary.status).toBe("idle");
  });

  it("gives a typed-into cloud screen its images through the repository", async () => {
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: {}, enabled: true });
    const repo = clonedRepo();
    const s = await m.create({ agentId: "agy", cwd: repo.clone, prompt: "plan it", cloud: {} });
    const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "next step", [png]);
    const ref = await waitFor(() => repo.refs()[0]);
    // The screen gets one line: the message, then where its image is.
    await waitFor(() => terms!.attach(tid).buffer.replace(/\s+/g, " ").includes(`got:next step <somnio-note>Images attached to this message: image-1.png. They are in this repository under the git ref ${ref}.`));
    expect(Buffer.from(execFileSync("git", ["cat-file", "blob", `${ref}:image-1.png`], { cwd: repo.remote })).toString("base64")).toBe(PNG);
    await m.send(s.id, "bye");
    await waitFor(async () => !(await m.open(s.id)).summary.cloud?.terminal);
  });
  it("gives a cloud screen a voice note's transcript and other files through the repository", async () => {
    const m = setup({ id: "agy", name: "Antigravity", driver: "acp", command: process.execPath, args: ["acp"], cloud: [fake, "--remote-agent", "-i", "{prompt}"], env: {}, enabled: true });
    m.transcribeAudio = async () => "use the staging env";
    const repo = clonedRepo();
    const s = await m.create({ agentId: "agy", cwd: repo.clone, prompt: "plan it", cloud: {} });
    const tid = await waitFor(async () => (await m.open(s.id)).summary.cloud?.terminal);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const pdf = { mediaType: "application/pdf", data: Buffer.from("%PDF-1.4").toString("base64"), name: "spec.pdf" };
    const note = { mediaType: "audio/webm", data: Buffer.from("not really audio").toString("base64"), name: "note.webm" };
    await m.send(s.id, "next step", [note, pdf]);
    const ref = await waitFor(() => repo.refs()[0]);
    await waitFor(() => terms!.attach(tid).buffer.replace(/\s+/g, " ").includes(`Files attached to this message: 1-note.webm, 2-spec.pdf. They are in this repository under the git ref ${ref}.`));
    expect(Buffer.from(execFileSync("git", ["cat-file", "blob", `${ref}:2-spec.pdf`], { cwd: repo.remote })).toString("base64")).toBe(pdf.data);
    const user = (await items(s.id)).filter((i) => i.type === "user").at(-1) as { images: { via?: string }[] };
    expect(user.images.map((a) => a.via)).toEqual([expect.stringMatching(/transcript|file/), "file"]);
    await m.send(s.id, "bye");
    await waitFor(async () => !(await m.open(s.id)).summary.cloud?.terminal);
  });
  it("sends a Claude cloud message's images as image blocks the cloud agent sees", async () => {
    const conf = signedInHome();
    const { requests } = await cloudApi(conf);
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    // The first message: the CLI makes the session from the words, the images follow at once as a message of their own.
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "fix what the screenshot shows", images: [png, jpg], cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === `reply: images:image/png=${PNG},image/jpeg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:fix what the screenshot shows")).toBe(true);
    // A later message goes whole, words and images, in one request.
    await m.send(s.id, "and this one", [jpg]);
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === `reply:and this one images:image/jpeg=${JPG}`));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect(requests.map((r) => r.url)).toEqual(["/v1/sessions/session_01TESTabcdEFGH/events", "/v1/sessions/session_01TESTabcdEFGH/events"]);
    expect(requests[1]!.headers).toMatchObject({ authorization: "Bearer tok-test", "x-organization-uuid": "org-1" });
    expect(requests[1]!.body.events[0]).toMatchObject({ type: "user", session_id: "session_01TESTabcdEFGH", message: { role: "user", content: [{ type: "text", text: "and this one" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG } }] } });
    // Nothing went to the repository, and the transcript shows each message once, with its images.
    expect(repo.refs()).toEqual([]);
    const users = (await items(s.id)).filter((i) => i.type === "user") as { text: string; images?: unknown[] }[];
    expect(users.map((u) => [u.text, u.images?.length])).toEqual([["fix what the screenshot shows", 2], ["and this one", 1]]);
    // A large local image comes by its path: its bytes are read for the block, never sent empty.
    const onDisk = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cloud-img-")), "big.jpg");
    fs.writeFileSync(onDisk, Buffer.from(JPG, "base64"));
    await m.send(s.id, "from disk", [{ mediaType: "image/jpeg", data: "", name: "big.jpg", path: onDisk }]);
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === `reply:from disk images:image/jpeg=${JPG}`));
    expect(repo.refs()).toEqual([]);
    expect(JSON.stringify(await items(s.id))).not.toContain("tok-test");
  });

  it("falls back to the repository when the cloud doesn't take the image blocks", async () => {
    const conf = signedInHome();
    const { requests } = await cloudApi(conf, 500);
    const m = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const repo = clonedRepo();
    m.cloudClone = async () => repo.clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "start", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === "reply:start"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "look at this", [png]);
    await waitFor(async () => (await items(s.id)).some((i) => i.type === "assistant" && i.text === `reply:look at this images:image-1.png=${PNG}`));
    expect(requests.length).toBe(1);
  });
});
