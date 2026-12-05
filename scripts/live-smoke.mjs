// Live check against the CLIs installed on this machine. Usage:
//   npm run build && node scripts/live-smoke.mjs [agentId ...]
// For each agent found on PATH it opens a session, sends a short prompt, auto-answers the first
// permission prompt with its first option, and prints what came back. It also summarises on-disk history.
//
// Cloud sessions have no vendor sign-ins, so these optional variables sign the CLIs in for this run only:
//   SOMNIO_CLAUDE_OAUTH_TOKEN  token from `claude setup-token`, passed to Claude as CLAUDE_CODE_OAUTH_TOKEN
//   SOMNIO_CODEX_AUTH_JSON     contents of a Codex auth.json, written to a temporary CODEX_HOME
// Gemini, OpenRouter, xAI etc. read their usual variables (GEMINI_API_KEY, OPENROUTER_API_KEY, XAI_API_KEY).
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const { startServer } = await import(pathToFileURL(path.resolve("packages/server/dist/index.mjs")).href);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-live-"));
// Credentials go only to the agent that uses them (as agent-profile env), never to every process.
const claudeToken = process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
const codexAuth = process.env.SOMNIO_CODEX_AUTH_JSON;
delete process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
delete process.env.SOMNIO_CODEX_AUTH_JSON;
const cleanup = () => fs.rmSync(dataDir, { recursive: true, force: true });
process.on("exit", cleanup);
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => process.exit(code));
// A random RPC token so no other local client can read agent profiles (which hold credentials) mid-run.
const server = await startServer({ port: 0, host: "127.0.0.1", dataDir, token: randomBytes(24).toString("hex") });
const { manager, store } = server;
for (const agent of store.agents()) {
  if (agent.id === "claude" && claudeToken) {
    // Cloud sessions route their own Claude through ANTHROPIC_BASE_URL and a managed config dir;
    // the tested Claude must use the token alone (an empty value unsets the variable).
    const configDir = path.join(dataDir, "claude-config");
    fs.mkdirSync(configDir, { recursive: true });
    store.saveAgent({ ...agent, env: { ...agent.env, CLAUDE_CODE_OAUTH_TOKEN: claudeToken, ANTHROPIC_BASE_URL: "", CLAUDE_CONFIG_DIR: configDir } });
  }
  if (agent.id === "codex" && codexAuth) {
    const codexHome = path.join(dataDir, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "auth.json"), codexAuth, { mode: 0o600 });
    store.saveAgent({ ...agent, env: { ...agent.env, CODEX_HOME: codexHome } });
  }
}
const only = process.argv.slice(2);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { history: {}, agents: {} };

await manager.refreshHistory();
for (const s of manager.list()) {
  const k = `${s.agentId}/${s.origin}/${s.kind}`;
  report.history[k] = (report.history[k] ?? 0) + 1;
}

for (const agent of store.agents()) {
  if (only.length && !only.includes(agent.id)) continue;
  const res = { found: false };
  report.agents[agent.id] = res;
  const t0 = Date.now();
  try {
    const s = await manager.create({ agentId: agent.id, cwd: os.tmpdir(), prompt: "Reply with exactly the word pong and nothing else." });
    res.found = true;
    let answered = 0;
    for (let i = 0; i < 240; i++) {
      await wait(500);
      const o = await manager.open(s.id);
      const pend = o.items.find((it) => it.type === "permission" && !it.resolution);
      if (pend && answered < 3) {
        answered++;
        manager.respond(s.id, pend.request.requestId, { kind: "permission", optionId: pend.request.options[0].id });
      }
      if (o.summary.status === "error" || (o.items.some((it) => it.type === "result") && o.summary.status === "idle")) break;
    }
    const o = await manager.open(s.id);
    res.status = o.summary.status;
    res.nativeId = o.summary.nativeId;
    res.model = o.summary.model;
    res.mode = o.summary.mode;
    res.reply = o.items.filter((it) => it.type === "assistant").map((it) => it.text).join(" ").slice(0, 200);
    if (o.items.some((it) => it.type === "notice" && /not installed or not on PATH/.test(it.text))) res.found = false;
    res.notices = o.items.filter((it) => it.type === "notice").map((it) => it.text.slice(0, 300));
    res.options = { models: o.options.models.length, modes: o.options.modes.map((m) => m.id), efforts: o.options.efforts.map((e) => e.id), commands: o.options.commands.length };
    res.logs = manager.logs(s.id).slice(-5);
    res.seconds = Math.round((Date.now() - t0) / 1000);
    await manager.close(s.id);
  } catch (e) {
    res.error = String(e?.message ?? e).slice(0, 400);
  }
}

console.log(JSON.stringify(report, null, 2));
await server.close();
process.exit(0);
