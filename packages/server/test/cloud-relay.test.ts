import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, CloudRelayRequest } from "@somnio/protocol";
import { cloudKind } from "@somnio/protocol";

import { relayCommand, relayPrompt, relayRequest, relayResults, relaySetup, relayText } from "../src/cloud-relay.js";
import { RELAY_SCRIPT } from "../src/cloud-relay-script.js";
import { cloudNeed } from "../src/cloud-setup.js";
import { cloudImagesNote, cloudImagesRepo, githubSlug, pushCloudImages } from "../src/cloud-images.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { SessionManager } from "../src/sessions.js";
import { Helpers, type Fetch } from "../src/helper-models.js";
import { TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";
import { pathToFileURL } from "node:url";

cloudPolling.scale = 0.01;
const fakeAcp = path.join(fixtures, "fake-acp.mjs");
const fakeCloud = path.join(fixtures, "fake-cloud.mjs");
const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-")), "cloud-relay.mjs");
fs.writeFileSync(script, RELAY_SCRIPT);

const gemini: AgentProfile = { id: "gemini", name: "Gemini CLI", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true };

/** Runs the relay as Claude Code runs a hook: the hook input on stdin, the decision on stdout. */
function hook(prompt: string, env: Record<string, string> = {}, cwd = process.cwd()): { status: number | null; stdout: string; reason?: string } {
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ session_id: "c1", prompt, cwd, hook_event_name: "UserPromptSubmit" }), encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout, reason: r.stdout ? JSON.parse(r.stdout).reason : undefined };
}

function req(extra: Partial<CloudRelayRequest> = {}): CloudRelayRequest {
  return { v: 1, agent: "gemini", name: "Gemini CLI", command: process.execPath, args: [fakeAcp], ...extra };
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

  it("fetches a message's images from the repository and hands them to the agent, or fails the turn", async () => {
    // octo/repo on GitHub: a bare repository on disk stands in for it, and git may reach nothing else.
    const git = (cwd: string, ...a: string[]) => String(execFileSync("git", a, { cwd, stdio: ["ignore", "pipe", "pipe"] })).trim();
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-remote-"));
    git(remote, "init", "--quiet", "--bare");
    // Git resolves the GitHub address to that folder, which stands in for octo/repo.
    cloudImagesRepo.slug = (url) => githubSlug(url) ?? (url === pathToFileURL(remote).href ? "octo/repo" : undefined);
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    git(clone, "clone", "--quiet", remote, ".");
    git(clone, "remote", "set-url", "origin", "https://github.com/octo/repo.git");
    git(clone, "config", `url.${pathToFileURL(remote).href}.insteadOf`, "https://github.com/octo/repo.git");
    const env = { GIT_ALLOW_PROTOCOL: "file" };
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pushed = await pushCloudImages(clone, { ...(process.env as Record<string, string>), ...env }, [{ mediaType: "image/png", data: PNG }], { repo: "octo/repo", publicOk: true });
    // The container's own checkout of the repository (its remote has another name there).
    const box = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-box-"));
    git(box, "clone", "--quiet", "--origin", "upstream", remote, ".");
    git(box, "remote", "set-url", "upstream", "https://github.com/octo/repo.git");
    git(box, "config", `url.${pathToFileURL(remote).href}.insteadOf`, "https://github.com/octo/repo.git");
    const t = turn(hook(relayPrompt(req(), `look at this\n\n${cloudImagesNote(pushed)}`), env, box).reason!);
    expect(t.error).toBeUndefined();
    expect(t.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u: any) => u.content.text)).toEqual([`You said: look at this [image image/png ${PNG}]`]);
    // Images that can't be fetched fail the turn: the agent never gets only the note.
    git(clone, "push", "--quiet", "origin", `:${pushed.ref}`);
    const gone = turn(hook(relayPrompt(req(), `look at this\n\n${cloudImagesNote(pushed)}`), env, box).reason!);
    expect(gone.error).toMatch(/^Couldn't fetch the images attached to this message/);
    expect(gone.updates.some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(false);
    // A screenshot larger than execFileSync's default 1 MiB output arrives whole.
    const big = randomBytes(3 * 1024 * 1024).toString("base64");
    const large = await pushCloudImages(clone, { ...(process.env as Record<string, string>), ...env }, [{ mediaType: "image/png", data: big }], { repo: "octo/repo", publicOk: true });
    const got = turn(hook(relayPrompt(req(), `look at this\n\n${cloudImagesNote(large)}`), env, box).reason!);
    expect(got.error).toBeUndefined();
    // (The relay's report shortens a long update; the agent got the image's bytes.)
    expect((got.updates.find((u) => u.sessionUpdate === "agent_message_chunk") as any)?.content.text).toMatch(new RegExp(`^You said: look at this \\[image image/png ${big.slice(0, 200).replace(/[+/]/g, "\\$&")}`));
  }, 30_000);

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

  it("says when the CLI isn't installed or the agent fails", () => {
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
    const run = () => spawnSync(process.execPath, [script, "--install", work], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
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
  });

  it("writes a setup script with installers, hosts and secret names but no secrets", () => {
    const s = relaySetup([{ ...gemini, command: "gemini", env: { GEMINI_API_KEY: "sk-test-123" } }, { id: "openrouter", name: "OpenRouter", driver: "acp", command: "opencode", args: ["acp"], env: { OPENCODE_CONFIG_CONTENT: '{"enabled_providers":["openrouter"]}' }, enabled: true }]);
    expect(s.script).toContain("npm install -g @google/gemini-cli");
    expect(s.script).toContain("npm install -g opencode-ai");
    expect(s.script).toContain("cat > ~/.somnio/cloud-relay.mjs <<'SOMNIO_RELAY'");
    expect(s.script).toContain("node ~/.somnio/cloud-relay.mjs --install");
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
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf, FAKE_RELAY_SCRIPT: script }, enabled: true });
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

  it("labels a relayed agent's calls once, though every poll reads its turns again", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf, FAKE_RELAY_SCRIPT: script }, enabled: true });
    store.saveAgent(gemini);
    store.saveSettings({ helpers: { enabled: true, free: false } });
    mgr = new SessionManager(store);
    terms = new TerminalManager(() => undefined);
    mgr.terminals = terms;
    const asks: string[] = [];
    const fetch: Fetch = async (_url, init) => {
      const content = String(JSON.parse(init.body).messages?.[0]?.content ?? "");
      const label = /what these tool calls accomplished/.test(content);
      if (label) asks.push(content);
      const text = JSON.stringify({ choices: [{ message: { content: label ? "Wrote hello.txt." : "Title" } }] });
      return { ok: true, status: 200, text: async () => text, headers: { get: () => null } };
    };
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ PATH: "", OPENROUTER_API_KEY: "o" }), fetch);
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    mgr.cloudClone = async () => clone;
    const m = mgr;
    const s = await m.create({ agentId: "gemini", cwd: process.cwd(), prompt: "use a tool", mode: "yolo", cloud: { repo: "octo/repo" } });
    const labelled = async () => (await m.open(s.id)).items.find((i) => i.type === "tool" && !!i.summary);
    await waitFor(labelled);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    // The next turn's polls read the first turn again: its call keeps its label and isn't asked about again.
    await m.send(s.id, "hello again");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "assistant" && i.text === "You said: hello again"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 100));
    expect(await labelled()).toMatchObject({ type: "tool", summary: "Wrote hello.txt" });
    expect(asks).toHaveLength(1);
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
