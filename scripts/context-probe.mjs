// What does each agent load into context? Usage:
//   npm run build && node scripts/context-probe.mjs [agentId ...] [--out dir]
// Starts Somnio on a temp data dir and a local capture proxy, points each CLI's API base URL at the
// proxy (CLAUDE: ANTHROPIC_BASE_URL, Gemini: GOOGLE_GEMINI_BASE_URL, OpenCode/OpenRouter: provider
// baseURL, Codex: a probe model provider, Grok: GROK_XAI_API_BASE_URL, Kimi: KIMI_CODE_BASE_URL), opens one
// session per agent in a folder holding AGENTS.md, CLAUDE.md and GEMINI.md, sends one short prompt and
// records every model request. Requests whose upstream has credentials are forwarded (so the turn is
// real); the rest get a canned one-line answer. The report lists, per agent: system prompt size and
// sections, tools (native, Somnio MCP, other MCP), which instruction files reached the model, reminders
// and the approximate token count of each part.
//
// Credentials: SOMNIO_CLAUDE_OAUTH_TOKEN (Claude), GEMINI_API_KEY / OPENROUTER_API_KEY (or the cloud
// proxy's injected credentials). Codex, Grok and Kimi always get canned answers.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ProxyAgent, fetch as ufetch } from "undici";

const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outDir = path.resolve(outIdx >= 0 ? argv[outIdx + 1] : "context-probe-out");
const only = argv.filter((a, i) => !(i === outIdx || i === outIdx + 1));
const models = Object.fromEntries((process.env.PROBE_MODELS ?? "").split(",").filter(Boolean).map((p) => p.split("=")));
fs.mkdirSync(outDir, { recursive: true });

// A desktop-like environment: drop the variables a host session (CI, cloud agent) sets for its own
// CLIs, and use a fresh HOME so no global CLAUDE.md/AGENTS.md/settings leak into the comparison.
for (const k of Object.keys(process.env)) if (/^(CLAUDE|CCR_|AI_AGENT|MAX_THINKING|MCP_|USE_SHTTP|USE_BUILTIN|SESSION_INGRESS|ENVRUNNER|API_TIMEOUT|SKIP_PLUGIN|DOCUMENTS_MCP|SBX_|TRACEPARENT|ANTHROPIC_|CODEX_|GEMINI_CLI|OPENCODE_)/.test(k)) delete process.env[k];
const home = fs.mkdtempSync(path.join(os.tmpdir(), "probe-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { startServer } = await import(pathToFileURL(path.resolve("packages/server/dist/index.mjs")).href);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-probe-"));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "probe-project-"));
for (const f of (process.env.PROBE_FILES ?? "AGENTS.md,CLAUDE.md,GEMINI.md").split(",").filter(Boolean)) fs.writeFileSync(path.join(cwd, f), `# ${f}\nPROBE-MARKER-${f.replace(".md", "")}: project instructions from ${f}.\n`);
fs.writeFileSync(path.join(cwd, "README.md"), "probe project\n");
const claudeToken = process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
delete process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
process.on("exit", () => fs.rmSync(dataDir, { recursive: true, force: true }));

// ---- capture proxy ----
const upstreamProxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const dispatcher = upstreamProxy ? new ProxyAgent(upstreamProxy) : undefined;
const UPSTREAM = {
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  openrouter: "https://openrouter.ai/api/v1",
};
const captured = []; // {agent, method, path, body}
let current = "none";

function decode(buf, enc) {
  if (!enc) return buf;
  if (enc === "gzip") return zlib.gunzipSync(buf);
  if (enc === "br") return zlib.brotliDecompressSync(buf);
  if (enc === "deflate") return zlib.inflateSync(buf);
  if (enc === "zstd" && zlib.zstdDecompressSync) return zlib.zstdDecompressSync(buf);
  return buf;
}

function cannedResponses(res, body) {
  const id = "resp_probe";
  const text = "pong";
  res.writeHead(200, { "content-type": "text/event-stream" });
  let seq = 0;
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const item = { type: "message", id: "msg_probe", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const created_at = Math.floor(Date.now() / 1000);
  const resp = (status, output) => ({ id, object: "response", created_at, status, model: body.model, output, parallel_tool_calls: true, tool_choice: "auto", tools: [] });
  ev("response.created", { response: resp("in_progress", []) });
  ev("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
  ev("response.content_part.added", { output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
  ev("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: text, logprobs: [] });
  ev("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text, logprobs: [] });
  ev("response.content_part.done", { output_index: 0, item_id: item.id, content_index: 0, part: item.content[0] });
  ev("response.output_item.done", { output_index: 0, item });
  ev("response.completed", { response: { ...resp("completed", [item]), usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  res.end();
}

function cannedChat(res, body) {
  const base = { id: "chatcmpl-probe", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model };
  if (body.stream === false) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
  res.end("data: [DONE]\n\n");
}

const proxy = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let raw = Buffer.concat(chunks);
  try { raw = decode(raw, req.headers["content-encoding"]); } catch {}
  let body = null;
  try { body = raw.length ? JSON.parse(raw.toString("utf8")) : null; } catch { body = raw.toString("utf8").slice(0, 2000); }
  const [, route, ...rest] = (req.url ?? "/").split("/");
  const sub = "/" + rest.join("/");
  captured.push({ agent: current, route, method: req.method, path: sub, body });
  const base = UPSTREAM[route];
  if (!base) {
    if (req.method !== "POST") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [], models: [] })); return; }
    if (/responses/.test(sub)) return cannedResponses(res, body ?? {});
    return cannedChat(res, body ?? {});
  }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (["host", "content-length", "content-encoding", "connection", "accept-encoding"].includes(k)) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  try {
    const up = await ufetch(base + sub, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : raw, dispatcher });
    const h = {};
    up.headers.forEach((v, k) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) h[k] = v; });
    res.writeHead(up.status, h);
    if (up.body) for await (const c of up.body) res.write(c);
    res.end();
  } catch (e) {
    res.writeHead(502); res.end(String(e));
  }
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const P = `http://127.0.0.1:${proxy.address().port}`;

// ---- per agent env pointing at the proxy ----
const NO_PROXY = ["127.0.0.1", "localhost", process.env.NO_PROXY].filter(Boolean).join(",");
function probeEnv(agent) {
  const env = { NO_PROXY, no_proxy: NO_PROXY };
  if (agent.driver === "claude") {
    Object.assign(env, { ANTHROPIC_BASE_URL: `${P}/anthropic`, CLAUDE_CODE_OAUTH_TOKEN: claudeToken ?? "", ANTHROPIC_API_KEY: claudeToken ? "" : "probe" });
    if (!claudeToken) env.ANTHROPIC_BASE_URL = `${P}/stub-anthropic`;
  }
  if (agent.id === "gemini") Object.assign(env, { GOOGLE_GEMINI_BASE_URL: `${P}/gemini`, GEMINI_API_KEY: process.env.GEMINI_API_KEY || "probe" });
  if (agent.id === "opencode" || agent.id === "openrouter") {
    const cfg = agent.env?.OPENCODE_CONFIG_CONTENT ? JSON.parse(agent.env.OPENCODE_CONFIG_CONTENT) : {};
    cfg.provider = { openrouter: { options: { baseURL: `${P}/openrouter`, apiKey: process.env.OPENROUTER_API_KEY || "probe" } }, opencode: { options: { baseURL: `${P}/stub-opencode/v1`, apiKey: "probe" } } };
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(cfg);
    env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "probe";
  }
  if (agent.id === "grok") Object.assign(env, { XAI_API_KEY: "probe", GROK_XAI_API_BASE_URL: `${P}/stub-xai/v1`, GROK_CLI_BASE_URL: `${P}/stub-xai/v1`, GROK_CLI_CHAT_PROXY_BASE_URL: `${P}/stub-xai/v1` });
  if (agent.id === "kimi") {
    // A provider pointing at the proxy, in a Kimi home of its own (Somnio's would need an OAuth sign-in).
    const kh = path.join(dataDir, "kimi-probe-home");
    fs.mkdirSync(kh, { recursive: true });
    fs.writeFileSync(path.join(kh, "config.toml"), `default_model = "probe"\n\n[providers.probe]\ntype = "kimi"\nbase_url = "${P}/stub-kimi/v1"\napi_key = "probe"\n\n[models.probe]\nprovider = "probe"\nmodel = "kimi-for-coding"\nmax_context_size = 262144\n`);
    env.KIMI_CODE_HOME = kh;
  }
  if (agent.id === "codex") env.PROBE_KEY = "probe";
  // PROBE_ENV='{"gemini":{"X":"1"}}' adds variables per agent, to test a change before coding it.
  Object.assign(env, JSON.parse(process.env.PROBE_ENV || "{}")[agent.id] ?? {});
  return env;
}
function probeArgs(agent) {
  // PROBE_ARGS='{"grok":["--trust"]}' adds arguments per agent.
  const extra = JSON.parse(process.env.PROBE_ARGS || "{}")[agent.id] ?? [];
  if (agent.id !== "codex") return [...agent.args, ...extra];
  const c = (k, v) => ["-c", `${k}=${v}`];
  return [...agent.args, ...c("model_provider", '"probe"'), ...c("model_providers.probe.name", '"probe"'), ...c("model_providers.probe.base_url", `"${P}/stub-openai/v1"`), ...c("model_providers.probe.env_key", '"PROBE_KEY"'), ...c("model_providers.probe.wire_api", '"responses"')];
}

const server = await startServer({ port: 0, host: "127.0.0.1", dataDir, token: randomBytes(24).toString("hex") });
const { manager, store } = server;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const runs = {};
for (const agent of store.agents()) {
  if (only.length && !only.includes(agent.id)) continue;
  if (!only.length && !["claude", "codex", "gemini", "opencode", "openrouter", "grok", "kimi"].includes(agent.id)) continue;
  store.saveAgent({ ...agent, args: probeArgs(agent) });
  current = agent.id;
  const run = { agent: agent.id };
  runs[agent.id] = run;
  try {
    const s = await manager.create({ agentId: agent.id, cwd, model: models[agent.id], env: probeEnv(agent), prompt: "Reply with exactly the word pong and nothing else." });
    for (let i = 0; i < 240; i++) {
      await wait(500);
      const o = await manager.open(s.id);
      if (o.summary.status === "error" || (o.items.some((it) => it.type === "result") && o.summary.status === "idle")) break;
    }
    const o = await manager.open(s.id);
    run.status = o.summary.status;
    run.model = o.summary.model;
    run.reply = o.items.filter((it) => it.type === "assistant").map((it) => it.text).join(" ").slice(0, 200);
    run.notices = o.items.filter((it) => it.type === "notice").map((it) => it.text.slice(0, 300));
    run.context = o.summary.context ?? null;
    run.logs = manager.logs(s.id).slice(-8);
    await manager.close(s.id);
  } catch (e) {
    run.error = String(e?.message ?? e).slice(0, 400);
  }
  await wait(1500);
}

fs.writeFileSync(path.join(outDir, "captured.json"), JSON.stringify(captured, null, 1));
fs.writeFileSync(path.join(outDir, "runs.json"), JSON.stringify(runs, null, 1));
console.log(JSON.stringify(runs, null, 1));
console.log(`captured ${captured.length} requests -> ${outDir}`);
const { report } = await import(pathToFileURL(path.resolve("scripts/context-probe-report.mjs")).href);
console.log(report(outDir).md);
await server.close();
proxy.close();
process.exit(0);
