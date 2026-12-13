/**
 * The relay that runs agents without a cloud of their own inside a Claude Code cloud container (see
 * CloudRelayRequest in the protocol). The environment's setup script writes it to
 * ~/.somnio/cloud-relay.mjs and runs it once with --install, which adds it as a UserPromptSubmit hook.
 *
 * As a hook it reads Claude Code's hook input on stdin. A message that doesn't start with a
 * <somnio-relay> line is left alone (no output). Otherwise it runs the agent named there over ACP in
 * the session's folder with the rest of the message, collects the turn's session updates, and prints a
 * "block" decision whose reason carries the CloudRelayResult: Claude Code records the reason in the
 * transcript and runs no model turn.
 *
 * Plain Node (18+), no dependencies, no template literals (it lives in a TS string).
 */

/**
 * Variables that load code, pick programs, move the agent's home or config, or change how it trusts the
 * network: never relayed, and dropped from what an install pins. Shared by Somnio and the relay.
 */
export const LOADER_ENV_SOURCE =
  "^(NODE_.*|PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_.*|TMPDIR|TEMP|TMP|SHELL|COMSPEC|BASH_ENV|BASH_FUNC_.*|ENV|ZDOTDIR|SHELLOPTS|PROMPT_COMMAND|PS4|IFS|" +
  "PERL5?LIB|PERL5OPT|RUBYOPT|RUBYLIB|GEM_.*|BUNDLE_.*|LD_.*|DYLD_.*|PYTHON.*|NPM_CONFIG_.*|YARN_.*|BUN_.*|DENO_.*|GIT_.*|SSH_.*|.*_ASKPASS|EDITOR|VISUAL|PAGER|BROWSER|" +
  "JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|JAVA_OPTIONS|CLASSPATH|ELECTRON_.*|(HTTPS?|ALL|NO|FTP)_PROXY|SSL_CERT_.*|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|" +
  "GCONV_PATH|LOCPATH|MALLOC_.*|GO(FLAGS|PATH|ROOT|TOOLCHAIN|PROXY)|CARGO_.*|RUSTC.*|RUSTFLAGS|DOTNET_.*|COREHOST_.*|PSMODULEPATH|TERMINFO.*)$";
export const LOADER_ENV = new RegExp(LOADER_ENV_SOURCE, "i");

export const RELAY_SCRIPT = String.raw`// Somnio cloud relay: runs a coding agent over ACP for messages that start with a <somnio-relay> line.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const OUT = "somnio-relay-output";
const BUDGET = Number(process.env.SOMNIO_RELAY_BUDGET || 40000);
const TURN_MS = Number(process.env.SOMNIO_RELAY_TURN_MS || 55 * 60000);
const SETUP_MS = Number(process.env.SOMNIO_RELAY_SETUP_MS || 120000);
const HOOK_SECONDS = 3600;

// What this environment's setup script installed: each agent's program, its exact arguments and the
// variables, with their values, it runs with. The hook runs nothing else, and takes no value from a
// relay line: the line only picks one of these launches. Credentials aren't in it; the agent reads them
// from the container's own environment.
const ALLOW_FILE = path.join(os.homedir(), ".somnio", "relay-allow.json");
// Variables that load code, pick programs or move homes: never pinned, never taken from a relay line.
const LOADER_ENV = new RegExp("${LOADER_ENV_SOURCE}", "i");
// A launch: env is a map of pinned values (an older names-only list allows nothing).
const spec = (x) => {
  if (!x || typeof x !== "object" || typeof x.command !== "string" || !x.command || !Array.isArray(x.args) || !x.args.every((a) => typeof a === "string")) return undefined;
  if (x.env !== undefined && (!x.env || typeof x.env !== "object" || Array.isArray(x.env))) return undefined;
  const env = {};
  for (const [k, v] of Object.entries(x.env || {})) if (typeof v === "string" && !LOADER_ENV.test(k)) env[k] = v;
  return { command: x.command, args: x.args, env };
};
const readAllow = () => { try { const a = JSON.parse(fs.readFileSync(ALLOW_FILE, "utf8")); return Array.isArray(a) ? a.map(spec).filter(Boolean) : []; } catch { return []; } };

if (process.argv.includes("--install")) {
  const rest = process.argv.slice(process.argv.indexOf("--install") + 1);
  const at = rest.indexOf("--allow");
  let allow = [];
  try { allow = at >= 0 ? JSON.parse(Buffer.from(String(rest[at + 1] || ""), "base64").toString("utf8")) : []; } catch {}
  install(at >= 0 ? rest.slice(0, at).concat(rest.slice(at + 2)) : rest, (Array.isArray(allow) ? allow : []).map(spec).filter(Boolean));
}
else main().catch((e) => finish({ error: String((e && e.message) || e) }));

// --- install: add the hook to ~/.claude/settings.json and to each checkout's .claude/settings.local.json ---

function install(dirs, allow) {
  const specs = new Map();
  const sorted = (env) => Object.keys(env).sort().map((k) => [k, env[k]]);
  for (const x of readAllow().concat(allow)) specs.set(JSON.stringify([x.command, x.args, sorted(x.env)]), x);
  fs.mkdirSync(path.dirname(ALLOW_FILE), { recursive: true });
  fs.writeFileSync(ALLOW_FILE, JSON.stringify([...specs.values()]) + "\n");
  const self = path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  const command = "node \"" + self + "\"";
  const add = (file) => {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    s.hooks = s.hooks || {};
    const list = (s.hooks.UserPromptSubmit = s.hooks.UserPromptSubmit || []);
    if (!JSON.stringify(list).includes("cloud-relay.mjs")) list.push({ hooks: [{ type: "command", command, timeout: HOOK_SECONDS }] });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
    console.log("somnio relay: hook in " + file);
  };
  add(path.join(os.homedir(), ".claude", "settings.json"));
  const roots = dirs.length ? dirs : [process.cwd()];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch {}
    const repos = fs.existsSync(path.join(root, ".git")) ? [root] : entries.filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, ".git"))).map((e) => path.join(root, e.name));
    for (const repo of repos) {
      add(path.join(repo, ".claude", "settings.local.json"));
      // Keep the checkout clean: the local settings file is the container's, not the repository's.
      try {
        const exclude = path.join(repo, ".git", "info", "exclude");
        const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
        if (!cur.includes(".claude/settings.local.json")) {
          fs.mkdirSync(path.dirname(exclude), { recursive: true });
          fs.appendFileSync(exclude, (cur && !cur.endsWith("\n") ? "\n" : "") + ".claude/settings.local.json\n");
        }
      } catch {}
    }
  }
}

// --- the hook ---

function readStdin() {
  return new Promise((resolve) => {
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => resolve(s));
    process.stdin.on("error", () => resolve(s));
  });
}

let done = false;
let child;
let lock;
let req = { agent: "", name: "agent" };
const result = { v: 1, turn: randomUUID(), agent: "", updates: [] };

function finish(extra) {
  if (done) return;
  done = true;
  Object.assign(result, extra || {}, { agent: req.agent });
  if (result.error && !result.updates.some((u) => u.sessionUpdate === "notice" && u.level === "error")) result.updates.push({ sessionUpdate: "notice", level: "error", message: result.error });
  fit(result);
  // "<" escaped, so nothing in the content can close the tag early.
  const body = JSON.stringify(result).replace(/</g, "\\u003c");
  process.stdout.write(JSON.stringify({ decision: "block", reason: "<" + OUT + ">\n" + body + "\n</" + OUT + ">" }));
  try { if (child && child.exitCode === null) child.kill(); } catch {}
  try { if (lock) fs.writeFileSync(lock, JSON.stringify({ done: Date.now() })); } catch {}
  setTimeout(() => process.exit(0), 50);
}

/** Who holds a lock: the pid, when that process started (Linux: ticks since boot) and the boot it ran in. */
function holder(pid) {
  const h = { pid };
  try { const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8"); h.start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]; } catch {}
  try { h.boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch {}
  return h;
}

/** True when another copy of the hook runs (or ran) this submission, so this one steps aside. */
function stepAside(held, age) {
  // A lock nobody can read (being written): give its writer a moment.
  if (!held || typeof held !== "object") return age < 5000;
  if (typeof held.done === "number") return held.done >= Date.now() - process.uptime() * 1000;
  if (typeof held.pid !== "number") return false;
  // The hook's own time limit is over: its holder is gone, whatever its pid now is.
  if (age > HOOK_SECONDS * 1000 + 60000) return false;
  try { process.kill(held.pid, 0); } catch (e) { if (!e || e.code !== "EPERM") return false; }
  // The pid runs: the holder only if it is the same process (same boot, same start time).
  const now = holder(held.pid);
  if (held.boot && now.boot && held.boot !== now.boot) return false;
  if (held.start && now.start && held.start !== now.start) return false;
  return true;
}

/** Cut long strings (tool output first) until the result fits the transcript. */
function fit(r) {
  const size = () => JSON.stringify(r).replace(/</g, "\\u003c").length;
  if (size() <= BUDGET) return;
  r.truncated = true;
  const cut = (v, max) => {
    if (typeof v === "string") return v.length > max ? v.slice(0, max) + " [...]" : v;
    if (Array.isArray(v)) return v.map((x) => cut(x, max));
    if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[k] = cut(v[k], max); return o; }
    return v;
  };
  const tools = (max) => { r.updates = r.updates.map((u) => (/^tool_call/.test(u.sessionUpdate) ? cut(u, max) : u)); };
  for (const max of [4000, 1500, 400, 80]) { tools(max); if (size() <= BUDGET) return; }
  r.updates = r.updates.filter((u) => u.sessionUpdate !== "agent_thought_chunk");
  for (const max of [8000, 2000, 500]) { r.updates = cut(r.updates, max); if (size() <= BUDGET) return; }
  while (r.updates.length > 1 && size() > BUDGET) r.updates.shift();
}

async function main() {
  const input = JSON.parse((await readStdin()) || "{}");
  const prompt = String(input.prompt || "");
  const m = /^\s*<somnio-relay>([\s\S]*?)<\/somnio-relay>[ \t]*\r?\n?/.exec(prompt);
  if (!m) process.exit(0);
  // The hook may be registered in more than one settings file: only the first copy runs the agent, the
  // others step aside (the first one's block decision stands for the prompt). Each message carries its
  // own nonce, so a message sent again is a new key. The lock names its holder (pid, the process's start
  // time and the boot), so a hook that was killed, or a reused pid, doesn't hold it; once done it keeps
  // the time it finished, so only a copy that started before then (one more copy of the same submission)
  // steps aside, while a later submission of the same text runs.
  const key = createHash("sha256").update(String(input.session_id || "") + "\0" + prompt).digest("hex").slice(0, 32);
  const file = path.join(os.tmpdir(), "somnio-relay-" + key + ".lock");
  const me = JSON.stringify(holder(process.pid));
  try {
    fs.writeFileSync(file, me, { flag: "wx" });
  } catch {
    let held;
    let age = Infinity;
    try { const raw = fs.readFileSync(file, "utf8"); age = Date.now() - fs.statSync(file).mtimeMs; held = JSON.parse(raw); } catch {}
    if (stepAside(held, age)) process.exit(0);
    try { fs.writeFileSync(file, me); } catch {}
  }
  lock = file;
  try { req = JSON.parse(m[1]); } catch { return finish({ error: "Somnio relay: unreadable request" }); }
  let text = prompt.slice(m[0].length);
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const name = req.name || req.agent || "agent";
  if (!req.command) return finish({ error: "Somnio relay: no command for " + name });
  // Only what the environment's owner set up runs: a relay line can't start any other program or pass
  // other arguments, and takes no variable's value. It only picks one of the installed launches of that
  // program, the one whose variables are the line's; the values come from the install.
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const args = Array.isArray(req.args) ? req.args : [];
  const match = readAllow().filter((x) => x.command === req.command && same(x.args, args));
  if (!match.length) return finish({ error: name + " (" + [req.command].concat(args).join(" ") + ") isn't set up in this cloud environment: add it to the environment's setup script" });
  const asked = req.env && typeof req.env === "object" && !Array.isArray(req.env) ? req.env : {};
  const equal = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => Object.prototype.hasOwnProperty.call(b, k) && b[k] === a[k]);
  const launch = match.find((x) => equal(x.env, asked));
  if (!launch) {
    const diff = Object.keys(asked).concat(...match.map((x) => Object.keys(x.env))).filter((k, i, all) => all.indexOf(k) === i && match.every((x) => x.env[k] !== asked[k]));
    return finish({ error: name + "'s variables (" + diff.join(", ") + ") aren't the ones set up in this cloud environment: copy the setup script again" });
  }
  const env = Object.assign({}, process.env, launch.env);
  // Images Somnio put in the repository for this message: fetched here, so the agent gets them
  // (or the turn fails), never only a note about them.
  let images = [];
  const note = /\s*<somnio-note>Images attached to this message:[\s\S]*?<\/somnio-note>/.exec(text);
  if (note) {
    try { images = fetchImages(note[0], cwd); } catch (e) { return finish({ error: "Couldn't fetch the images attached to this message: " + String((e && e.message) || e).trim().split(/\r?\n/).pop() }); }
    text = text.replace(note[0], "");
  }

  // --- ACP over the agent's stdio ---
  let stderr = "";
  child = spawn(req.command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32", windowsHide: true });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  const tail = () => { const t = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-4).join("\n"); return t ? "\n" + t : ""; };
  const missing = () => name + " (" + req.command + ") is not installed in this cloud environment";
  child.on("error", (e) => finish({ error: e && e.code === "ENOENT" ? missing() : String(e && e.message) }));
  // Through a shell (Windows) a missing program is the shell's error, not ENOENT. The agent's end is
  // read once its output is (close): "exit" can come before the last of stdout and stderr, so a
  // fixed wait after it can miss the shell's message or the turn's last lines on a busy machine.
  // A program it started that keeps the pipes open doesn't hold the turn: a while after the exit,
  // what was read stands.
  const ended = (code) => finish({ error: /not recognized as an internal or external command|command not found/i.test(stderr) ? missing() : name + " exited" + (code ? " with code " + code : "") + tail() });
  child.on("close", (code) => ended(code));
  child.on("exit", (code) => setTimeout(() => ended(code), 5000));
  child.stdin.on("error", () => undefined);

  let nextId = 1;
  const pending = new Map();
  const send = (msg) => { try { child.stdin.write(JSON.stringify(Object.assign({ jsonrpc: "2.0" }, msg)) + "\n"); } catch {} };
  const request = (method, params, ms) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = ms ? setTimeout(() => { pending.delete(id); reject(new Error(name + " didn't answer " + method)); }, ms) : undefined;
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    send({ id, method, params });
  });

  let sid;
  let loading = false;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method && msg.id !== undefined) return onRequest(msg);
    if (msg.method) {
      if (msg.method === "session/update" && msg.params && !loading && (!sid || msg.params.sessionId === sid)) collect(msg.params.update || {});
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message || "error"), { code: msg.error.code, data: msg.error.data }));
    else p.resolve(msg.result);
  });

  // Nobody can answer a question in the container: the agent's own setting (its mode) decides, and
  // a request it still asks is declined and shown.
  function onRequest(msg) {
    if (msg.method === "session/request_permission") {
      const p = msg.params || {};
      const options = Array.isArray(p.options) ? p.options : [];
      const reject = options.find((o) => /^reject/.test(String(o.kind || ""))) || options.find((o) => /reject|deny|no/i.test(String(o.optionId || o.name || "")));
      collect({ sessionUpdate: "notice", level: "warning", message: "Declined: " + String((p.toolCall && p.toolCall.title) || "permission") });
      return send({ id: msg.id, result: { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } } });
    }
    send({ id: msg.id, error: { code: -32601, message: "Not available in the Somnio cloud relay" } });
  }

  // --- coalescing: whole messages, final tool states, latest state updates ---
  const short = result.turn.slice(0, 8);
  const tools = new Map();
  let n = 0;
  function collect(u) {
    const kind = u.sessionUpdate;
    if (!kind || kind === "user_message_chunk" || kind === "available_commands_update") return;
    const list = result.updates;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const c = u.content || {};
      const t = c.type === "text" ? String(c.text || "") : c.type === "image" ? "[image]" : c.type === "resource_link" ? "[" + (c.name || c.uri) + "](" + c.uri + ")" : "";
      const last = list[list.length - 1];
      if (last && last.sessionUpdate === kind && (!u.messageId || last.sourceId === u.messageId)) { last.content.text += t; return; }
      list.push({ sessionUpdate: kind, messageId: short + "-" + n++, sourceId: u.messageId, content: { type: "text", text: t } });
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = short + ":" + String(u.toolCallId || "tool");
      const prev = tools.get(id);
      const merged = Object.assign({}, prev || {}, u, { sessionUpdate: "tool_call", toolCallId: id });
      if (prev) Object.assign(prev, merged);
      else { tools.set(id, merged); list.push(merged); }
      return;
    }
    if (kind === "plan" || kind === "plan_update" || kind === "usage_update" || kind === "current_mode_update" || kind === "config_option_update" || kind === "session_info_update") {
      const at = list.findIndex((x) => x.sessionUpdate === kind);
      if (at >= 0) list.splice(at, 1);
      if (kind === "current_mode_update") result.mode = u.currentModeId || u.modeId;
      list.push(u);
      return;
    }
    list.push(u);
  }

  const notice = (level, message) => collect({ sessionUpdate: "notice", level, message });
  const isAuth = (e) => e && (e.code === -32000 || /auth/i.test(String(e.message)));

  const init = await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "somnio-relay", title: "Somnio relay", version: "1" } }, SETUP_MS);
  const caps = (init && init.agentCapabilities) || {};
  const base = { cwd, mcpServers: [] };
  let res;
  const open = async () => {
    if (req.resume) {
      try {
        if (caps.sessionCapabilities && caps.sessionCapabilities.resume) { res = await request("session/resume", Object.assign({ sessionId: req.resume }, base), SETUP_MS); sid = req.resume; return; }
        if (caps.loadSession) {
          sid = req.resume;
          loading = true;
          try { res = await request("session/load", Object.assign({ sessionId: req.resume }, base), SETUP_MS); } finally { loading = false; }
          return;
        }
      } catch (e) {
        if (isAuth(e)) throw e;
      }
      sid = undefined;
      // A new container doesn't have the agent's earlier session files.
      notice("warning", name + " started a new session: the earlier one isn't in this container");
    }
    res = await request("session/new", base, SETUP_MS);
    sid = res && res.sessionId;
  };
  try {
    await open();
  } catch (e) {
    if (!isAuth(e)) throw e;
    // Credentials come from the cloud environment: an agent that signs in from a key does so when asked.
    const methods = ((init && init.authMethods) || []).filter((x) => x && x.type !== "terminal" && /key|api|env|token/i.test(String(x.id) + " " + String(x.name || "")));
    let ok = false;
    for (const method of methods) {
      try { await request("authenticate", { methodId: method.id }, SETUP_MS); await open(); ok = true; break; } catch {}
    }
    if (!ok) return finish({ error: name + " needs credentials in this cloud environment (an environment variable or network secret): " + String(e.message) });
  }
  result.nativeId = sid;
  res = res || {};
  if (res.modes) { result.modes = (res.modes.availableModes || []).map((x) => ({ id: x.id, name: x.name })); result.mode = res.modes.currentModeId; }
  if (res.models) { result.models = (res.models.availableModels || []).map((x) => ({ id: x.modelId || x.id, name: x.name })); result.model = res.models.currentModelId; }
  if (Array.isArray(res.configOptions)) collect({ sessionUpdate: "config_option_update", configOptions: res.configOptions });

  const config = (cats) => (Array.isArray(res.configOptions) ? res.configOptions : []).find((o) => cats.includes(String(o.category || o.id || "").toLowerCase()));
  const set = async (key, cats, value, legacy) => {
    if (!value) return;
    try {
      const opt = config(cats);
      if (opt) {
        const r = await request("session/set_config_option", { sessionId: sid, configId: opt.id, value }, SETUP_MS);
        if (r && Array.isArray(r.configOptions)) collect({ sessionUpdate: "config_option_update", configOptions: r.configOptions });
      } else if (legacy) await request(legacy, Object.assign({ sessionId: sid }, key === "model" ? { modelId: value } : { modeId: value }), SETUP_MS);
      else throw new Error("not offered");
      result[key] = value;
    } catch (e) {
      notice("warning", name + ": couldn't set " + key + " " + value + " (" + String(e.message) + ")");
    }
  };
  await set("model", ["model"], req.model, "session/set_model");
  await set("mode", ["mode"], req.mode, "session/set_mode");
  await set("effort", ["thought_level", "effort", "reasoning_effort"], req.effort);

  let timer;
  const parts = [{ type: "text", text }];
  if (images.length && caps.promptCapabilities && caps.promptCapabilities.image) for (const img of images) parts.push({ type: "image", mimeType: img.mimeType, data: img.data });
  else if (images.length) {
    // An agent that takes no images in a prompt gets them as files.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-images-"));
    for (const img of images) fs.writeFileSync(path.join(dir, img.name), Buffer.from(img.data, "base64"));
    parts[0].text = text + "\n\nImages attached to this message: " + images.map((img) => path.join(dir, img.name)).join(", ");
  }
  const turn = request("session/prompt", { sessionId: sid, prompt: parts });
  const late = new Promise((resolve) => (timer = setTimeout(() => { send({ method: "session/cancel", params: { sessionId: sid } }); notice("warning", name + ": the turn ran out of time"); resolve({ stopReason: "cancelled" }); }, TURN_MS)));
  const r = await Promise.race([turn, late]);
  clearTimeout(timer);
  finish({ stopReason: (r && r.stopReason) || "end_turn" });
}

// A message's images as a blob each (Somnio takes up to 64 MiB in one message), not the 1 MiB execFileSync keeps by default.
const MAX_IMAGES_BYTES = 128 * 1024 * 1024;

const TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp" };

/** A remote address as host/path, without scheme, user or .git, to compare one with another. */
function remoteKey(url) {
  return String(url).trim().replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?/i, "").replace(/^[^/@:]+@([^:/]+):/, "$1/").replace(/^www\./, "").replace(/\.git\/?$/, "").replace(/\/$/, "").toLowerCase();
}

/** The images a note names: fetched from the checkout's remote for the repository it names. */
function fetchImages(note, cwd) {
  const ref = /refs\/somnio\/attachments\/[A-Za-z0-9]+/.exec(note);
  if (!ref) throw new Error("the note names no ref");
  const git = (args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: "0" }), timeout: 120000, windowsHide: true, maxBuffer: MAX_IMAGES_BYTES });
  const repo = /in the repository (\S+) under/.exec(note);
  let remote = "origin";
  if (repo) {
    const want = remoteKey(repo[1]);
    // The addresses as configured (git remote -v shows them rewritten by url.*.insteadOf).
    let conf = "";
    try { conf = String(git(["config", "--get-regexp", "^remote\\..*\\.url$"])); } catch {}
    const hit = conf.split(/\r?\n/).map((l) => /^remote\.(.+)\.url (.+)$/.exec(l.trim())).find((x) => x && remoteKey(x[2]) === want);
    if (hit) remote = hit[1];
  }
  git(["fetch", "--quiet", remote, ref[0]]);
  const names = String(git(["ls-tree", "--name-only", "FETCH_HEAD"])).split(/\r?\n/).filter(Boolean);
  if (!names.length) throw new Error("the ref holds no images");
  return names.map((n) => ({ name: path.basename(n), mimeType: TYPES[(n.split(".").pop() || "").toLowerCase()] || "application/octet-stream", data: git(["cat-file", "blob", "FETCH_HEAD:" + n]).toString("base64") }));
}
`;
