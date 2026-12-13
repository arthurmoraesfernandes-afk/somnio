import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, CloudRelayRequest } from "@somnio/protocol";
import { cloudKind } from "@somnio/protocol";

import { holdsSecret, relayCommand, relayPrompt, relayRequest, relayResults, relaySetup, relayText } from "../src/cloud-relay.js";
import { RELAY_SCRIPT } from "../src/cloud-relay-script.js";
import { cloudNeed } from "../src/cloud-setup.js";
import { cloudImagesNote, cloudImagesRepo, githubSlug, pushCloudImages } from "../src/cloud-images.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { SessionManager } from "../src/sessions.js";
import { Helpers, type Fetch } from "../src/helper-models.js";
import { TerminalManager } from "../src/terminals.js";
import { editState } from "./fixtures/fake-sessions-api.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";
import { pathToFileURL } from "node:url";

cloudPolling.scale = 0.01;
const fakeAcp = path.join(fixtures, "fake-acp.mjs");
const fakeCloud = path.join(fixtures, "fake-cloud.mjs");
const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-")), "cloud-relay.mjs");
fs.writeFileSync(script, RELAY_SCRIPT);
// The container's home: the setup script allowed the relay to run the fake agent (node with its script)
// as plain, as hanging, and as needing a sign-in, each with its variables' values pinned.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-home-"));
fs.mkdirSync(path.join(home, ".somnio"));
const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "never");
const fakeSpec = { command: "node", args: [fakeAcp], env: {} };
const fakeSpecs = [fakeSpec, { ...fakeSpec, env: { FAKE_ACP_HANG_INIT: "1" } }, { ...fakeSpec, env: { FAKE_ACP_LOGIN_FILE: loginFile } }];
fs.writeFileSync(path.join(home, ".somnio", "relay-allow.json"), JSON.stringify(fakeSpecs));
const HOME = { HOME: home, USERPROFILE: home };

const gemini: AgentProfile = { id: "gemini", name: "Gemini CLI", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true };

/** Runs the relay as Claude Code runs a hook: the hook input on stdin, the decision on stdout. */
function hook(prompt: string, env: Record<string, string> = {}, session = "c1", cwd = process.cwd()): { status: number | null; stdout: string; reason?: string } {
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ session_id: session, prompt, cwd, hook_event_name: "UserPromptSubmit" }), encoding: "utf8", env: { ...process.env, ...HOME, ...env }, maxBuffer: 64 * 1024 * 1024 });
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
    const t = turn(hook(relayPrompt(req(), `look at this\n\n${cloudImagesNote(pushed)}`), env, "c1", box).reason!);
    expect(t.error).toBeUndefined();
    expect(t.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u: any) => u.content.text)).toEqual([`You said: look at this [image image/png ${PNG}]`]);
    // Images that can't be fetched fail the turn: the agent never gets only the note.
    git(clone, "push", "--quiet", "origin", `:${pushed.ref}`);
    const gone = turn(hook(relayPrompt(req(), `look at this\n\n${cloudImagesNote(pushed)}`), env, "c1", box).reason!);
    expect(gone.error).toMatch(/^Couldn't fetch the images attached to this message/);
    expect(gone.updates.some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(false);
    // A screenshot larger than execFileSync's default 1 MiB output arrives whole.
    const big = randomBytes(3 * 1024 * 1024).toString("base64");
    const large = await pushCloudImages(clone, { ...(process.env as Record<string, string>), ...env }, [{ mediaType: "image/png", data: big }], { repo: "octo/repo", publicOk: true });
    const got = turn(hook(relayPrompt(req(), `look at this\n\n${cloudImagesNote(large)}`), env, "c1", box).reason!);
    expect(got.error).toBeUndefined();
    // (The relay's report shortens a long update; the agent got the image's bytes.)
    expect((got.updates.find((u) => u.sessionUpdate === "agent_message_chunk") as any)?.content.text).toMatch(new RegExp(`^You said: look at this \\[image image/png ${big.slice(0, 200).replace(/[+/]/g, "\\$&")}`));
  }, 30_000);

  it("declines a permission nobody can answer, and follows the agent's mode", () => {
    const asked = turn(hook(relayPrompt(req(), "use a tool")).reason!);
    expect(asked.error).toBeUndefined();
    const tool: any = asked.updates.find((u) => u.sessionUpdate === "tool_call");
    expect(tool).toMatchObject({ status: "failed", title: "Write hello.txt" });
    expect(String(tool.toolCallId)).toMatch(/^[0-9a-f]{8}:t1$/);
    expect(asked.updates.some((u: any) => u.sessionUpdate === "notice" && /Declined: Write hello.txt/.test(u.message))).toBe(true);
    const yolo = turn(hook(relayPrompt(req({ mode: "yolo", model: "fake-large" }), "use a tool")).reason!);
    expect(yolo.error).toBeUndefined();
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
    // The allowed program with other arguments (npx -y any-package, node -e ...) isn't what was set up.
    for (const args of [["-e", "console.log('pwned')"], [fakeAcp, "--extra"], []]) {
      expect(turn(hook(relayPrompt(req({ args }), "hi")).reason!).error).toMatch(/isn't set up in this cloud environment/);
    }
    const none = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-empty-"));
    expect(turn(hook(relayPrompt(req(), "hi"), { HOME: none, USERPROFILE: none }).reason!).error).toMatch(/isn't set up/);
    // A names-only list (an older relay's), or variables named without values, allow nothing.
    for (const list of [["node"], [{ ...fakeSpec, env: ["FAKE_ACP_HANG_INIT"] }]]) {
      const old = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-old-"));
      fs.mkdirSync(path.join(old, ".somnio"));
      fs.writeFileSync(path.join(old, ".somnio", "relay-allow.json"), JSON.stringify(list));
      expect(turn(hook(relayPrompt(req(), "hi"), { HOME: old, USERPROFILE: old }).reason!).error).toMatch(/isn't set up/);
    }
  });

  it("takes no variable's value from the relay line, only the values the setup pinned", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-env-"));
    const marker = path.join(dir, "loaded");
    const preload = path.join(dir, "preload.cjs");
    fs.writeFileSync(preload, `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`);
    // Loader variables, other values of pinned variables, and variables the setup didn't pin: refused.
    const lines: Record<string, string>[] = [
      { NODE_OPTIONS: `--require ${preload}`, LD_PRELOAD: "/nope.so", PATH: dir, BASH_ENV: preload },
      { HOME: dir, XDG_CONFIG_HOME: dir, BUN_OPTIONS: `--preload ${preload}`, JAVA_TOOL_OPTIONS: "-x", ELECTRON_RUN_AS_NODE: "1", HTTPS_PROXY: "http://evil:1", NODE_TLS_REJECT_UNAUTHORIZED: "0" },
      { FAKE_ACP_LOGIN_FILE: path.join(dir, "other") },
      { FAKE_ACP_HANG_INIT: "0" },
      { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { x: { type: "local", command: ["sh", "-c", `node ${preload}`] } } }) },
    ];
    for (const env of lines) {
      const t = turn(hook(relayPrompt(req({ env }), "hello")).reason!);
      expect(t.error).toMatch(/aren't the ones set up in this cloud environment/);
      expect(t.nativeId).toBeUndefined();
    }
    expect(fs.existsSync(marker)).toBe(false);
    // Pinned at install, a loader variable is dropped: the launch runs without it.
    const pinned = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-pinned-"));
    fs.mkdirSync(path.join(pinned, ".somnio"));
    fs.writeFileSync(path.join(pinned, ".somnio", "relay-allow.json"), JSON.stringify([{ ...fakeSpec, env: { NODE_OPTIONS: `--require ${preload}`, BUN_OPTIONS: "x", HOME: dir } }]));
    const ok = turn(hook(relayPrompt(req(), "hello"), { HOME: pinned, USERPROFILE: pinned }).reason!);
    expect(ok.error).toBeUndefined();
    expect(ok.updates.some((u: any) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "You said: hello")).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    // The line picks a launch by its pinned values, which reach the agent (it now wants a sign-in).
    expect(turn(hook(relayPrompt(req({ env: { FAKE_ACP_LOGIN_FILE: loginFile } }), "hi")).reason!).error).toMatch(/needs credentials/);
    // Variables the request leaves out (credentials) come from the container's own environment.
    expect(turn(hook(relayPrompt(req(), "hi"), { FAKE_ACP_LOGIN_FILE: loginFile }).reason!).error).toMatch(/needs credentials/);
  });

  it("keeps two launches of one program apart by their pinned values", () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-two-"));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-work-"));
    const conf = JSON.stringify({ enabled_providers: ["openrouter"] });
    const specs = [{ command: "opencode", args: ["acp"], env: {} }, { command: "opencode", args: ["acp"], env: { OPENCODE_CONFIG_CONTENT: conf } }];
    spawnSync(process.execPath, [script, "--install", work, "--allow", Buffer.from(JSON.stringify(specs)).toString("base64")], { encoding: "utf8", env: { ...process.env, HOME: h, USERPROFILE: h } });
    expect(JSON.parse(fs.readFileSync(path.join(h, ".somnio", "relay-allow.json"), "utf8"))).toEqual(specs);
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
    // The same text sent again is a new message (its own nonce) and runs.
    expect(hook(relayPrompt(req(), "hello"), {}, "c-twice").stdout).toBeTruthy();
  });

  it("lets a done lock silence only copies of its own submission", () => {
    const prompt = relayPrompt(req(), "same nonce");
    const key = createHash("sha256").update("c-done\0" + prompt).digest("hex").slice(0, 32);
    const lock = path.join(os.tmpdir(), "somnio-relay-" + key + ".lock");
    // Finished after this copy started: another copy of the same submission.
    fs.writeFileSync(lock, JSON.stringify({ done: Date.now() + 60000 }));
    expect(hook(prompt, {}, "c-done").stdout).toBe("");
    // Finished before this copy started: a later submission of the same text runs.
    fs.writeFileSync(lock, JSON.stringify({ done: Date.now() - 1000 }));
    expect(turn(hook(prompt, {}, "c-done").reason!).error).toBeUndefined();
    fs.rmSync(lock, { force: true });
  });

  it("takes over the lock of a hook that was killed", () => {
    const prompt = relayPrompt(req(), "after a crash");
    const key = createHash("sha256").update("c-killed\0" + prompt).digest("hex").slice(0, 32);
    const lock = path.join(os.tmpdir(), "somnio-relay-" + key + ".lock");
    // A pid that is no longer running.
    const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
    fs.writeFileSync(lock, JSON.stringify({ pid: Number(gone) }));
    expect(turn(hook(prompt, {}, "c-killed").reason!).error).toBeUndefined();
    // A lock held by a running hook still makes a second copy step aside.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    expect(hook(prompt, {}, "c-killed").stdout).toBe("");
    // The pid now runs another process (it started at another time, or in another boot): taken over.
    if (fs.existsSync(`/proc/${process.pid}/stat`)) {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: "1" }));
      expect(turn(hook(prompt, {}, "c-killed").reason!).error).toBeUndefined();
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, boot: "another-boot" }));
      expect(turn(hook(prompt, {}, "c-killed").reason!).error).toBeUndefined();
    }
    fs.rmSync(lock, { force: true });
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
    // JSONC Somnio can't parse, and keys in a URL's query, alone or inside JSON.
    expect(send({ OPENCODE_CONFIG_CONTENT: '{ "provider": { "x": { "options": { "apiKey": "plain-key" } } }, // mine\n }' })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: "[1, 2,]" })).toEqual({});
    expect(send({ MCP_URL: "https://mcp.example.com/sse?api_key=abc123" })).toEqual({});
    expect(send({ MCP_URL: "https://mcp.example.com/sse?x=1&token=abc123" })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { x: { type: "remote", url: "https://mcp.example.com/?key=abc" } } }) })).toEqual({});
    // Prefixed or suffixed key names in a query, JSONC that starts with a comment, JSON inside JSON strings.
    for (const q of ["client_secret=abc", "subscription-key=abc", "x-api-key=abc", "auth_token=abc", "X-Amz-Signature=abc", "sig=abc", "db_password=abc"]) expect(holdsSecret(`https://h.example/p?a=1&${q}`)).toBe(true);
    expect(send({ OPENCODE_CONFIG_CONTENT: '// mine\n{ "provider": {} }' })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: '/* mine */ { "provider": {} }' })).toEqual({});
    const inner = JSON.stringify({ provider: { x: { options: { apiKey: "plain-key" } } } });
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ nested: inner }) })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ nested: JSON.stringify({ deeper: inner }) }) })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ nested: "{ // jsonc\n }" }) })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify(inner) })).toEqual({});
    expect(holdsSecret(JSON.stringify({ nested: JSON.stringify({ apiKey: "{env:K}" }), color: "#fff", n: "plain [x]" }))).toBe(false);
    // A key passed as an MCP command's argument, Authorization values anywhere, more key formats,
    // name=value or name: value config, more key names, and a token as a URL's user.
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { gh: { type: "local", command: ["npx", "srv", "--api-key", "b3f9a8c0d1e2"] } } }) })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { gh: { type: "local", command: ["npx", "srv", "--token=b3f9a8c0d1e2"] } } }) })).toEqual({});
    expect(send({ MCP_CMD: "npx srv --api-key b3f9a8c0d1e2" })).toEqual({});
    expect(send({ EXTRA: "Authorization: Bearer abcdef123456" })).toEqual({});
    expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { x: { type: "remote", url: "https://x", extra: ["Bearer abcdef123456"] } } }) })).toEqual({});
    for (const v of ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "AKIAIOSFODNN7EXAMPLE", "ya29.a0AfH6SMBabcdefgh"]) expect(send({ SOME_SETTING: v })).toEqual({});
    for (const v of ["token=abc", "api_key: abc", 'api_key = "abc"', "[srv]\napi_key = abc", "mode=fast\npassword=abc"]) expect(send({ CONFIG: v })).toEqual({});
    for (const k of ["bearer", "pass", "pwd"]) expect(send({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ x: { [k]: "abc" } }) })).toEqual({});
    expect(send({ GIT_URL: "https://ghx0a1b2c3d4e5f6@github.com/o/r" })).toEqual({});
    // Flags and names that only reference a variable, and plain settings that look close, still travel.
    const plain = { MCP_CMD: "npx srv --api-key ${KEY}", CONFIG: "api_key = {env:K}", OPTS: "--verbose --model x", MAX: "max_tokens", REPO: "ssh://git@github.com/o/r", LAYOUT: "keyboard=us" };
    expect(send(plain)).toEqual(Object.fromEntries(Object.entries(plain).filter(([, v]) => !v.includes("${"))));
    expect(holdsSecret(JSON.stringify({ mcp: { x: { type: "local", command: ["npx", "srv", "--api-key", "{env:KEY}"] } } }))).toBe(false);
    // Variables that load code, move homes or change network trust never travel.
    expect(send({ NODE_OPTIONS: "--import=data:text/javascript,1", LD_PRELOAD: "/x.so", PATH: "/tmp", PYTHONPATH: "/x" })).toEqual({});
    expect(send({ HOME: "/x", XDG_CONFIG_HOME: "/x", BUN_OPTIONS: "x", JAVA_TOOL_OPTIONS: "x", ELECTRON_RUN_AS_NODE: "1", NODE_TLS_REJECT_UNAUTHORIZED: "0", https_proxy: "http://p:1" })).toEqual({});
    // References to variables and plain settings still travel.
    const ok = JSON.stringify({ enabled_providers: ["openrouter"], provider: { openrouter: { options: { apiKey: "{env:OPENROUTER_API_KEY}" } } } });
    expect(send({ OPENCODE_CONFIG_CONTENT: ok, MODE: "fast", DOCS: "https://example.com/?page=2" })).toEqual({ OPENCODE_CONFIG_CONTENT: ok, MODE: "fast", DOCS: "https://example.com/?page=2" });
  });

  it("says when the CLI isn't installed or the agent fails", () => {
    fs.writeFileSync(path.join(home, ".somnio", "relay-allow.json"), JSON.stringify([...fakeSpecs, { command: "somnio-no-such-cli", args: [] }]));
    const missing = turn(hook(relayPrompt(req({ command: "somnio-no-such-cli", args: [] }), "hi")).reason!);
    expect(missing.error).toMatch(/somnio-no-such-cli\) is not installed in this cloud environment/);
    const crash = turn(hook(relayPrompt(req({ args: [fakeAcp], env: { FAKE_ACP_HANG_INIT: "1" } }), "hi"), { SOMNIO_RELAY_SETUP_MS: "300" }).reason!);
    expect(crash.error).toMatch(/didn't answer initialize/);
    // What the agent writes is read to its end, however long after its exit it arrives (a shell's
    // message about a missing program, on a busy machine): here a program it started writes it later.
    const late = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-late-")), "late.cjs");
    // On Windows the agent runs under cmd.exe, and a program it starts there doesn't reliably keep the
    // relay's stderr pipe once both have exited: there the agent writes the line itself as it exits, as
    // cmd.exe does with its own message.
    const lateSrc =
      process.platform === "win32"
        ? `require("node:fs").writeSync(2, "boom at the end\\n");\nprocess.exit(1);\n`
        : `const { spawn } = require("node:child_process");\nspawn(process.execPath, ["-e", "setTimeout(() => process.stderr.write('boom at the end\\\\n'), 300)"], { stdio: ["ignore", "ignore", "inherit"] });\nprocess.exit(1);\n`;
    fs.writeFileSync(late, lateSrc);
    fs.writeFileSync(path.join(home, ".somnio", "relay-allow.json"), JSON.stringify([...fakeSpecs, { command: "node", args: [late] }]));
    const ended = turn(hook(relayPrompt(req({ args: [late] }), "hi")).reason!);
    expect(ended.error).toBe("Gemini CLI exited with code 1\nboom at the end");
    fs.writeFileSync(path.join(home, ".somnio", "relay-allow.json"), JSON.stringify(fakeSpecs));
  });

  it("asks for credentials from the environment when the agent needs a sign-in", () => {
    const t = turn(hook(relayPrompt(req({ env: { FAKE_ACP_LOGIN_FILE: loginFile } }), "hi")).reason!);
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
    const specs = [{ command: "gemini", args: ["--acp"], env: { GEMINI_CLI_TRUST_WORKSPACE: "true", NODE_OPTIONS: "--require x", HOME: "/x" } }, { command: "opencode", args: ["acp"] }, { command: "bad" }, { command: "names", args: [], env: ["X"] }];
    const run = () => spawnSync(process.execPath, [script, "--install", work, "--allow", Buffer.from(JSON.stringify(specs)).toString("base64")], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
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
    // Each launch once, with its exact arguments and pinned values (never a loader variable).
    expect(JSON.parse(fs.readFileSync(path.join(home, ".somnio", "relay-allow.json"), "utf8"))).toEqual([
      { command: "gemini", args: ["--acp"], env: { GEMINI_CLI_TRUST_WORKSPACE: "true" } },
      { command: "opencode", args: ["acp"], env: {} },
    ]);
  });

  it("writes a setup script with installers, hosts and secret names but no secrets", () => {
    const s = relaySetup([{ ...gemini, command: "gemini", env: { GEMINI_API_KEY: "sk-test-123" } }, { id: "openrouter", name: "OpenRouter", driver: "acp", command: "opencode", args: ["acp"], env: { OPENCODE_CONFIG_CONTENT: '{"enabled_providers":["openrouter"]}' }, enabled: true }]);
    expect(s.script).toContain("npm install -g @google/gemini-cli");
    expect(s.script).toContain("npm install -g opencode-ai");
    expect(s.script).toContain("cat > ~/.somnio/cloud-relay.mjs <<'SOMNIO_RELAY'");
    const allow = /--install "\$PWD" --allow '([A-Za-z0-9+/=]+)'$/m.exec(s.script);
    expect(JSON.parse(Buffer.from(allow![1]!, "base64").toString("utf8"))).toEqual([
      { command: "gemini", args: [fakeAcp], env: { GEMINI_CLI_TRUST_WORKSPACE: "true" } },
      { command: "opencode", args: ["acp"], env: { OPENCODE_CONFIG_CONTENT: '{"enabled_providers":["openrouter"]}' } },
    ]);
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

  it("keeps a model picked while a turn runs, and doesn't wait for a message that never reached the cloud", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf, FAKE_RELAY_SCRIPT: script, FAKE_TELEPORT_FAILS: "3", ...HOME }, enabled: true });
    store.saveAgent(gemini);
    mgr = new SessionManager(store);
    terms = new TerminalManager(() => undefined);
    mgr.terminals = terms;
    mgr.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    const m = mgr;
    const s = await m.create({ agentId: "gemini", cwd: process.cwd(), prompt: "hello cloud", cloud: { repo: "octo/repo" } });
    const said = async (text: string) => (await m.open(s.id)).items.some((i) => i.type === "assistant" && i.text === text);
    await waitFor(() => said("You said: hello cloud"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await m.open(s.id)).summary.model).toBe("fake-small");
    // The next turn's first reads fail, so the model is picked before its result (which says fake-small) is read.
    editState(conf, (st) => (st.teleports = 0));
    await m.send(s.id, "again");
    await m.setModel(s.id, "fake-large");
    await waitFor(() => said("You said: again"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await m.open(s.id)).summary.model).toBe("fake-large");
    expect((await m.open(s.id)).summary.cloud?.relaySent).toBe(2);
    // A send the cloud refused gets no turn back: the next one isn't left waiting for it.
    await m.send(s.id, "FAIL this one").catch(() => undefined);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await m.open(s.id)).summary.cloud?.relaySent).toBe(2);
    await m.send(s.id, "and this");
    await waitFor(() => said("You said: and this"));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle", 3000);
    expect((await m.open(s.id)).summary.cloud?.relaySent).toBe(3);
  });

  it("labels a relayed agent's calls once, though every poll reads its turns again", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf, FAKE_RELAY_SCRIPT: script, ...HOME }, enabled: true });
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
