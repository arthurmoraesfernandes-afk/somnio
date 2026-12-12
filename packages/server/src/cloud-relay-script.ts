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
export const RELAY_SCRIPT = String.raw`// Somnio cloud relay: runs a coding agent over ACP for messages that start with a <somnio-relay> line.
import { spawn } from "node:child_process";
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
// names of the variables a relay line may set for it. The hook runs nothing else.
const ALLOW_FILE = path.join(os.homedir(), ".somnio", "relay-allow.json");
// Variables that load code or pick programs: never taken from a relay line.
const LOADER_ENV = /^(NODE_OPTIONS|NODE_PATH|PATH|BASH_ENV|ENV|SHELLOPTS|PS4|IFS|PERL5?LIB|PERL5OPT|RUBYOPT|RUBYLIB|LD_.*|DYLD_.*|PYTHON.*|NPM_CONFIG_.*|GIT_.*)$/i;
const spec = (x) => x && typeof x === "object" && typeof x.command === "string" && x.command && Array.isArray(x.args) && x.args.every((a) => typeof a === "string")
  ? { command: x.command, args: x.args, env: (Array.isArray(x.env) ? x.env : []).filter((k) => typeof k === "string" && !LOADER_ENV.test(k)) }
  : undefined;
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
  for (const x of readAllow().concat(allow)) specs.set(JSON.stringify([x.command, x.args]), x);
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
  try { if (lock) fs.writeFileSync(lock, "done"); } catch {}
  setTimeout(() => process.exit(0), 50);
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
  // own nonce, so a message sent again is a new key; the lock outlives the run (marked done) so a late
  // copy of the hook doesn't run the agent twice, and a lock whose hook was killed is taken over.
  const key = createHash("sha256").update(String(input.session_id || "") + "\0" + prompt).digest("hex").slice(0, 32);
  const file = path.join(os.tmpdir(), "somnio-relay-" + key + ".lock");
  try {
    fs.writeFileSync(file, String(process.pid), { flag: "wx" });
  } catch {
    let held = "";
    let age = Infinity;
    try { held = fs.readFileSync(file, "utf8").trim(); age = Date.now() - fs.statSync(file).mtimeMs; } catch {}
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!e && e.code === "EPERM"; } };
    if (held === "done" ? age < HOOK_SECONDS * 1000 : /^\d+$/.test(held) ? alive(Number(held)) : age < 5000) process.exit(0);
    try { fs.writeFileSync(file, String(process.pid)); } catch {}
  }
  lock = file;
  try { req = JSON.parse(m[1]); } catch { return finish({ error: "Somnio relay: unreadable request" }); }
  const text = prompt.slice(m[0].length);
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const name = req.name || req.agent || "agent";
  if (!req.command) return finish({ error: "Somnio relay: no command for " + name });
  // Only what the environment's owner set up runs: a relay line can't start any other program, pass
  // other arguments, or set variables the setup didn't name.
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const args = Array.isArray(req.args) ? req.args : [];
  const match = readAllow().filter((x) => x.command === req.command && same(x.args, args));
  if (!match.length) return finish({ error: name + " (" + [req.command].concat(args).join(" ") + ") isn't set up in this cloud environment: add it to the environment's setup script" });
  const names = new Set([].concat(...match.map((x) => x.env)));
  const env = Object.assign({}, process.env);
  const skipped = [];
  for (const [k, v] of Object.entries(req.env && typeof req.env === "object" ? req.env : {})) {
    if (names.has(k) && !LOADER_ENV.test(k) && typeof v === "string") env[k] = v;
    else skipped.push(k);
  }

  // --- ACP over the agent's stdio ---
  let stderr = "";
  child = spawn(req.command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32", windowsHide: true });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  const tail = () => { const t = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-4).join("\n"); return t ? "\n" + t : ""; };
  const missing = () => name + " (" + req.command + ") is not installed in this cloud environment";
  child.on("error", (e) => finish({ error: e && e.code === "ENOENT" ? missing() : String(e && e.message) }));
  // Through a shell (Windows) a missing program is the shell's error, not ENOENT.
  child.on("exit", (code) => setTimeout(() => finish({ error: /not recognized as an internal or external command|command not found/i.test(stderr) ? missing() : name + " exited" + (code ? " with code " + code : "") + tail() }), 100));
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
  if (skipped.length) notice("warning", name + ": " + skipped.join(", ") + " isn't set up in this cloud environment: add it to the environment's setup script");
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
  const turn = request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] });
  const late = new Promise((resolve) => (timer = setTimeout(() => { send({ method: "session/cancel", params: { sessionId: sid } }); notice("warning", name + ": the turn ran out of time"); resolve({ stopReason: "cancelled" }); }, TURN_MS)));
  const r = await Promise.race([turn, late]);
  clearTimeout(timer);
  finish({ stopReason: (r && r.stopReason) || "end_turn" });
}
`;
