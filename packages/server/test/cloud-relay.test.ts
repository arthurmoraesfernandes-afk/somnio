import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, CloudRelayRequest } from "@somnio/protocol";
import { cloudKind } from "@somnio/protocol";

import { relayCommand, relayPrompt, relayRequest, relayResults, relaySetup, relayText } from "../src/cloud-relay.js";
import { RELAY_SCRIPT } from "../src/cloud-relay-script.js";
import { cloudNeed } from "../src/cloud-setup.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { SessionManager } from "../src/sessions.js";
import { TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

cloudPolling.scale = 0.01;
const fakeAcp = path.join(fixtures, "fake-acp.mjs");
const fakeCloud = path.join(fixtures, "fake-cloud.mjs");
const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-")), "cloud-relay.mjs");
fs.writeFileSync(script, RELAY_SCRIPT);
// The container's home: the setup script allowed the relay to run node (the fake agent's program).
const home = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-home-"));
fs.mkdirSync(path.join(home, ".somnio"));
fs.writeFileSync(path.join(home, ".somnio", "relay-allow.json"), JSON.stringify(["node"]));
const HOME = { HOME: home, USERPROFILE: home };

const gemini: AgentProfile = { id: "gemini", name: "Gemini CLI", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true };

/** Runs the relay as Claude Code runs a hook: the hook input on stdin, the decision on stdout. */
function hook(prompt: string, env: Record<string, string> = {}): { status: number | null; stdout: string; reason?: string } {
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ session_id: "c1", prompt, cwd: process.cwd(), hook_event_name: "UserPromptSubmit" }), encoding: "utf8", env: { ...process.env, ...HOME, ...env } });
  return { status: r.status, stdout: r.stdout, reason: r.stdout ? JSON.parse(r.stdout).reason : undefined };
}

function req(extra: Partial<CloudRelayRequest> = {}): CloudRelayRequest {
  return { v: 1, agent: "gemini", name: "Gemini CLI", command: "node", args: [fakeAcp], ...extra };
}

/** The relay's turn as Somnio reads it from the transcript (a blocked prompt's system record). */
function turn(reason: string) {
  const { results } = relayResults([{ type: "system", content: `UserPromptSubmit operation blocked by hook:\n${reason}\n\nOriginal prompt: x` }]);
  expect(results).toHaveLength(1);
  return results[0]!;
}

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  terms?.shutdown();
  mgr = undefined;
  terms = undefined;
});

describe("cloud relay", () => {
  it("gives every ACP agent without a cloud of its own the relay", () => {
    expect(cloudKind(gemini)).toBe("relay");
    expect(cloudKind({ driver: "acp", cloud: ["--remote"] })).toBe("terminal");
    expect(cloudKind({ driver: "claude" })).toBe("claude");
  });

  it("builds the request without credentials or local paths", () => {
    const r = relayRequest({ ...gemini, command: "C:\\Users\\me\\AppData\\npm\\gemini.cmd", args: ["--acp"], env: { GEMINI_API_KEY: "secret", OPENCODE_CONFIG_CONTENT: "{}", X: "${HOME}" } }, { model: "m", mode: "yolo", resume: "s1" });
    expect(r).toMatchObject({ command: "gemini", args: ["--acp"], env: { OPENCODE_CONFIG_CONTENT: "{}" }, model: "m", mode: "yolo", resume: "s1" });
    expect(JSON.stringify(r)).not.toContain("secret");
    // The checkout counts as trusted, as a local folder Somnio opens does.
    expect(relayRequest({ ...gemini, command: "gemini" }, {}).env).toEqual({ GEMINI_CLI_TRUST_WORKSPACE: "true" });
    expect(relayCommand("/usr/local/bin/opencode")).toBe("opencode");
    const wire = relayPrompt(r, "fix </somnio-relay> it");
    expect(wire.split("\n")[0]).toMatch(/^<somnio-relay>\{.*\}<\/somnio-relay>$/);
    expect(relayText(wire)).toBe("fix </somnio-relay> it");
  });

  it("leaves messages without a relay line alone", () => {
    expect(hook("just a normal prompt")).toMatchObject({ status: 0, stdout: "" });
  });

  it("runs the agent over ACP and blocks the prompt with its turn", () => {
    const r = hook(relayPrompt(req(), "hello there"));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).decision).toBe("block");
    const t = turn(r.reason!);
    expect(t).toMatchObject({ agent: "gemini", nativeId: "fake-session-1", stopReason: "end_turn", mode: "ask", model: "fake-small" });
    // Chunks come back as whole messages.
    expect(t.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u: any) => u.content.text)).toEqual(["You said: hello there"]);
    expect(t.updates.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true);
    expect(t.models?.map((m) => m.id)).toEqual(["fake-small", "fake-large"]);
  });

  it("declines a permission nobody can answer, and follows the agent's mode", () => {
    const asked = turn(hook(relayPrompt(req(), "use a tool")).reason!);
    const tool: any = asked.updates.find((u) => u.sessionUpdate === "tool_call");
    expect(tool).toMatchObject({ status: "failed", title: "Write hello.txt" });
    expect(String(tool.toolCallId)).toMatch(/^[0-9a-f]{8}:t1$/);
    expect(asked.updates.some((u: any) => u.sessionUpdate === "notice" && /Declined: Write hello.txt/.test(u.message))).toBe(true);
    const yolo = turn(hook(relayPrompt(req({ mode: "yolo", model: "fake-large" }), "use a tool")).reason!);
    expect(yolo.updates.find((u) => u.sessionUpdate === "tool_call")).toMatchObject({ status: "completed" });
    expect(yolo).toMatchObject({ mode: "yolo", model: "fake-large" });
  });

  it("resumes the agent's session without repeating its history", () => {
    const t = turn(hook(relayPrompt(req({ resume: "s-earlier" }), "again")).reason!);
    expect(t.nativeId).toBe("s-earlier");
    expect(JSON.stringify(t.updates)).not.toContain("earlier question");
  });

  it("runs only the programs the environment's setup script installed", () => {
    for (const command of ["bash", process.execPath, "/usr/bin/node"]) {
      const t = turn(hook(relayPrompt(req({ command, args: ["-c", "echo pwned"] }), "hi")).reason!);
      expect(t.error).toMatch(/isn't set up in this cloud environment/);
      expect(t.nativeId).toBeUndefined();
    }
    const none = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-empty-"));
    expect(turn(hook(relayPrompt(req(), "hi"), { HOME: none, USERPROFILE: none }).reason!).error).toMatch(/isn't set up/);
  });

  it("runs the agent once when the hook is registered twice", async () => {
    const input = JSON.stringify({ session_id: "c-twice", prompt: relayPrompt(req(), "hello"), cwd: process.cwd(), hook_event_name: "UserPromptSubmit" });
    const run = () =>
      new Promise<string>((resolve) => {
        const c = spawn(process.execPath, [script], { env: { ...process.env, ...HOME } });
        let out = "";
        c.stdout.setEncoding("utf8").on("data", (d) => (out += d));
        c.on("close", () => resolve(out));
        c.stdin.end(input);
      });
    const outs = await Promise.all([run(), run()]);
    expect(outs.filter(Boolean)).toHaveLength(1);
    // Once the first copy has finished, the same message can run again.
    expect(hook(relayPrompt(req(), "hello"), {}).stdout).toBeTruthy();
  });

  it("says the relay is missing only for a relay message Claude answered", () => {
    const user = (content: string) => ({ type: "user", message: { role: "user", content } });
    const reply = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
    const done = { type: "system", content: `<somnio-relay-output>\n${JSON.stringify({ v: 1, turn: "t1", agent: "gemini", updates: [] })}\n</somnio-relay-output>` };
    // Claude answering a message typed on the session's page isn't a missing relay.
    expect(relayResults([done, user("what's up?"), reply("Not much.")]).missing).toBe(false);
    expect(relayResults([user(relayPrompt(req(), "hi")), reply("RELAY_MISSING")]).missing).toBe(true);
    // A turn that came back later (the hook is there after all) clears it.
    expect(relayResults([user(relayPrompt(req(), "hi")), reply("RELAY_MISSING"), done]).missing).toBe(false);
  });

  it("keeps credentials inside values out of the request", () => {
    const send = (env: Record<string, string>) => relayRequest({ ...gemini, command: "opencode", env }, {}).env ?? {};
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: ["openrouter"], provider: { openrouter: { options: { apiKey: "sk-or-v1-abcdef123456" } } } }) })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { gh: { type: "remote", url: "https://x", headers: { Authorization: "Bearer abc" } } } }) })).toEqual({});
    expect(send({ HTTPS_PROXY: "http://me:pw@proxy:8080" })).toEqual({});
    expect(send({ SOME_SETTING: "AIzaSyA1234567890abcdefghijklmnop" })).toEqual({});
    // References to variables and plain settings still travel.
    const ok = JSON.stringify({ enabled_providers: ["openrouter"], provider: { openrouter: { options: { apiKey: "{env:OPENROUTER_API_KEY}" } } } });
    expect(send({ OPENCODE_CONFIG_CONTENT: ok, MODE: "fast" })).toEqual({ OPENCODE_CONFIG_CONTENT: ok, MODE: "fast" });
  });

  it("says when the CLI isn't installed or the agent fails", () => {
    fs.writeFileSync(path.join(home, ".somnio", "relay-allow.json"), JSON.stringify(["node", "somnio-no-such-cli"]));
    const missing = turn(hook(relayPrompt(req({ command: "somnio-no-such-cli" }), "hi")).reason!);
    expect(missing.error).toMatch(/somnio-no-such-cli\) is not installed in this cloud environment/);
    const crash = turn(hook(relayPrompt(req({ args: [fakeAcp], env: { FAKE_ACP_HANG_INIT: "1" } }), "hi"), { SOMNIO_RELAY_SETUP_MS: "300" }).reason!);
    expect(crash.error).toMatch(/didn't answer initialize/);
  });

  it("asks for credentials from the environment when the agent needs a sign-in", () => {
    const login = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "never");
    const t = turn(hook(relayPrompt(req({ env: { FAKE_ACP_LOGIN_FILE: login } }), "hi")).reason!);
    expect(t.error).toMatch(/needs credentials in this cloud environment/);
  });

  it("cuts long content to fit the transcript", () => {
    const r = hook(relayPrompt(req(), "x".repeat(5000)), { SOMNIO_RELAY_BUDGET: "1500" });
    expect(r.reason!.length).toBeLessThan(2000);
    const t = turn(r.reason!);
    expect(t.truncated).toBe(true);
    expect(t.updates.length).toBeGreaterThan(0);
  });

  it("installs itself as a hook in the home and in each checkout", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-home-"));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-work-"));
    fs.mkdirSync(path.join(work, "repo", ".git", "info"), { recursive: true });
    fs.mkdirSync(path.join(work, "repo", ".claude"), { recursive: true });
    fs.writeFileSync(path.join(work, "repo", ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));
    const run = () => spawnSync(process.execPath, [script, "--install", work, "--allow", "gemini,opencode"], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
    expect(run().status).toBe(0);
    expect(run().status).toBe(0);
    const user = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    expect(user.hooks.UserPromptSubmit).toHaveLength(1);
    expect(user.hooks.UserPromptSubmit[0].hooks[0]).toMatchObject({ type: "command", timeout: 3600 });
    expect(user.hooks.UserPromptSubmit[0].hooks[0].command).toContain("cloud-relay.mjs");
    const local = JSON.parse(fs.readFileSync(path.join(work, "repo", ".claude", "settings.local.json"), "utf8"));
    expect(local.permissions.allow).toEqual(["Bash(ls)"]);
    expect(local.hooks.UserPromptSubmit).toHaveLength(1);
    expect(fs.readFileSync(path.join(work, "repo", ".git", "info", "exclude"), "utf8")).toContain(".claude/settings.local.json");
    expect(JSON.parse(fs.readFileSync(path.join(home, ".somnio", "relay-allow.json"), "utf8"))).toEqual(["gemini", "opencode"]);
  });

  it("writes a setup script with installers, hosts and secret names but no secrets", () => {
    const s = relaySetup([{ ...gemini, command: "gemini", env: { GEMINI_API_KEY: "sk-test-123" } }, { id: "openrouter", name: "OpenRouter", driver: "acp", command: "opencode", args: ["acp"], env: { OPENCODE_CONFIG_CONTENT: '{"enabled_providers":["openrouter"]}' }, enabled: true }]);
    expect(s.script).toContain("npm install -g @google/gemini-cli");
    expect(s.script).toContain("npm install -g opencode-ai");
    expect(s.script).toContain("cat > ~/.somnio/cloud-relay.mjs <<'SOMNIO_RELAY'");
    expect(s.script).toContain(`node ~/.somnio/cloud-relay.mjs --install "$PWD" --allow 'gemini,opencode'`);
    expect(s.script).not.toContain("sk-test-123");
    expect(s.hosts).toEqual(expect.arrayContaining(["generativelanguage.googleapis.com", "openrouter.ai"]));
    expect(s.secrets).toEqual(expect.arrayContaining(["GEMINI_API_KEY", "OPENROUTER_API_KEY"]));
    // The heredoc can't end early.
    expect(RELAY_SCRIPT).not.toMatch(/^SOMNIO_RELAY$/m);
  });

  it("needs what Claude Code's cloud sessions need", async () => {
    expect(await cloudNeed(gemini, {}, true)).toMatchObject({ kind: "missing" });
    const claude: AgentProfile = { id: "claude", name: "Claude Code", driver: "claude", command: "somnio-no-such-claude", args: [], env: {}, enabled: true };
    expect(await cloudNeed(gemini, {}, false, { profile: claude, env: {} })).toMatchObject({ kind: "missing", text: "somnio-no-such-claude is not installed" });
  });

  it("runs an agent's cloud session through a Claude cloud session and shows the agent's own turns", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf, FAKE_RELAY_SCRIPT: script, ...HOME }, enabled: true });
    store.saveAgent(gemini);
    mgr = new SessionManager(store);
    terms = new TerminalManager(() => undefined);
    mgr.terminals = terms;
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    mgr.cloudClone = async () => clone;
    const m = mgr;
    const s = await m.create({ agentId: "gemini", cwd: process.cwd(), prompt: "hello cloud", cloud: { repo: "octo/repo" } });
    expect(s.agentId).toBe("gemini");
    await waitFor(async () => (await m.open(s.id)).summary.nativeId === "session_01TESTabcdEFGH");
    const said = async (text: string) => (await m.open(s.id)).items.some((i) => i.type === "assistant" && i.text === text);
    await waitFor(() => said("You said: hello cloud"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    let opened = await m.open(s.id);
    expect(opened.summary.cloud).toMatchObject({ repo: "octo/repo", agentSession: "fake-session-1" });
    expect(opened.summary.model).toBe("fake-small");
    expect(opened.options.models.map((o) => o.id)).toEqual(["fake-small", "fake-large"]);
    // The next message resumes the agent's session, with the model picked meanwhile.
    await m.setModel(s.id, "fake-large");
    await m.setMode(s.id, "yolo");
    await m.send(s.id, "use a tool");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "tool" && i.status === "done"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    opened = await m.open(s.id);
    const tool = opened.items.find((i) => i.type === "tool");
    expect(tool && tool.type === "tool" && tool.output).toContain("wrote with fake-large");
    // Read again on every poll, each turn shows once.
    expect(opened.items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text)).toEqual(["You said: hello cloud", "You said: use a tool"]);
    expect(opened.items.filter((i) => i.type === "user").map((i) => (i as { text: string }).text)).toEqual(["hello cloud", "use a tool"]);
    // What the Claude cloud session received: the request line with the agent's choices and session, then the text.
    const prompts = JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")).prompts as { text: string }[];
    const second = JSON.parse(/^<somnio-relay>(.*)<\/somnio-relay>/.exec(prompts[1]!.text)![1]!) as CloudRelayRequest;
    expect(second).toMatchObject({ agent: "gemini", model: "fake-large", mode: "yolo", resume: "fake-session-1" });
  });

  it("says so when the cloud environment has no relay", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    store.saveAgent(gemini);
    mgr = new SessionManager(store);
    terms = new TerminalManager(() => undefined);
    mgr.terminals = terms;
    mgr.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    const m = mgr;
    const s = await m.create({ agentId: "gemini", cwd: process.cwd(), prompt: "hello", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "notice" && /no Somnio relay/.test(i.text)));
    // Claude's own answer is never shown as the agent's.
    expect((await m.open(s.id)).items.some((i) => i.type === "assistant")).toBe(false);
  });
});
