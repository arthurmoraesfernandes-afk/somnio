// A tiny Codex app-server used by tests (no jsonrpc field, like the real one).
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

// `codex login status` like the real CLI: exit 0 and a line on stderr when signed in, exit 1 when not.
if (process.argv[2] === "login" && process.argv[3] === "status") {
  if (process.env.FAKE_CODEX_SIGNED_OUT) { console.error("Not logged in"); process.exit(1); }
  console.error("Logged in using ChatGPT"); process.exit(0);
}
if (process.argv[2] !== "app-server") { console.log("codex-cli 0.0.0-fake"); process.exit(0); }
const rl = createInterface({ input: process.stdin });
let nextId = 5000;
const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const notify = (method, params) => send({ method, params });
const request = (method, params) => new Promise((r) => { const id = nextId++; waiting.set(id, r); send({ id, method, params }); });
let turn = 0;
let threadConfig = {};
let instructions = {};

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) { waiting.get(msg.id)?.(msg.result); waiting.delete(msg.id); return; }
  const { id, method, params } = msg;
  switch (method) {
    case "initialize": return send({ id, result: { userAgent: "fake" } });
    case "initialized": return;
    case "model/list":
      // FAKE_CODEX_MODELS_FILE: a JSON list of { model, displayName } read on every call (a newly launched model shows up).
      if (process.env.FAKE_CODEX_MODELS_FILE) {
        const rows = JSON.parse(readFileSync(process.env.FAKE_CODEX_MODELS_FILE, "utf8"));
        return send({ id, result: { data: rows.map((r, i) => ({ id: `m${i}`, description: "", supportedReasoningEfforts: [], ...r })), nextCursor: null } });
      }
      return send({ id, result: { data: [{ id: "m1", model: "gpt-fake", displayName: "GPT Fake", description: "", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "high", description: "" }] }], nextCursor: null } });
    case "skills/list": return send({ id, result: { data: [] } });
    case "thread/start":
    case "thread/resume":
      threadConfig = params.config ?? {};
      instructions = { base: params.baseInstructions ?? null, developer: params.developerInstructions ?? null };
      if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ method, approvalPolicy: params.approvalPolicy, sandbox: params.sandbox }) + "\n");
      {
        // Without a pick, the config's (or the resumed thread's saved) policy: FAKE_CODEX_APPROVAL (JSON) and FAKE_CODEX_SANDBOX (a policy type).
        const approval = params.approvalPolicy ?? (process.env.FAKE_CODEX_APPROVAL ? JSON.parse(process.env.FAKE_CODEX_APPROVAL) : "on-request");
        const type = params.sandbox === "danger-full-access" ? "dangerFullAccess" : params.sandbox === "read-only" ? "readOnly" : params.sandbox ? "workspaceWrite" : process.env.FAKE_CODEX_SANDBOX ?? "workspaceWrite";
        return send({ id, result: { thread: { id: params.threadId ?? "thread-1", parentThreadId: null }, model: params.model ?? "gpt-fake", approvalPolicy: approval, sandbox: { type }, reasoningEffort: process.env.FAKE_CODEX_EFFORT ?? null } });
      }
    case "turn/start": {
      const tid = `turn-${++turn}`;
      if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ method, approvalPolicy: params.approvalPolicy, sandboxPolicy: params.sandboxPolicy }) + "\n");
      if (params.input?.some((i) => i.text === "instructions")) {
        // Echoes the system prompt parts the thread was started with.
        send({ id, result: { turn: { id: tid, status: "inProgress", items: [] } } });
        notify("turn/started", { threadId: params.threadId, turn: { id: tid } });
        notify("item/agentMessage/delta", { threadId: params.threadId, turnId: tid, itemId: "i1", delta: JSON.stringify(instructions) });
        notify("turn/completed", { threadId: params.threadId, turn: { id: tid, status: "completed" } });
        return;
      }
      if (params.input?.some((i) => i.text === "mcp-tools")) {
        // Lists the tools of the "somnio" MCP server from its thread config, through the stdio bridge.
        send({ id, result: { turn: { id: tid, status: "inProgress", items: [] } } });
        notify("turn/started", { threadId: params.threadId, turn: { id: tid } });
        const names = await listMcpTools(threadConfig["mcp_servers.somnio"]);
        notify("item/agentMessage/delta", { threadId: params.threadId, turnId: tid, itemId: "m1", delta: names });
        notify("turn/completed", { threadId: params.threadId, turn: { id: tid, status: "completed" } });
        return;
      }
      send({ id, result: { turn: { id: tid, status: "inProgress", items: [] } } });
      notify("turn/started", { threadId: params.threadId, turn: { id: tid } });
      // Like the real app-server, the user's message comes back under Codex's own id.
      const um = { type: "userMessage", id: `u-${tid}`, content: params.input.filter((i) => i.type === "text") };
      notify("item/started", { threadId: params.threadId, turnId: tid, item: um });
      notify("item/completed", { threadId: params.threadId, turnId: tid, item: um });
      notify("item/started", { threadId: params.threadId, turnId: tid, item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/", status: "inProgress" } });
      const approval = await request("item/commandExecution/requestApproval", { threadId: params.threadId, turnId: tid, itemId: "c1", command: "ls", cwd: "/" });
      notify("item/commandExecution/outputDelta", { threadId: params.threadId, turnId: tid, itemId: "c1", delta: `decision=${typeof approval.decision === "string" ? approval.decision : "amend"} sandbox=${params.sandboxPolicy?.type} approval=${params.approvalPolicy}` });
      notify("item/completed", { threadId: params.threadId, turnId: tid, item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/", status: "completed", aggregatedOutput: null } });
      notify("thread/started", { thread: { id: "sub-1", parentThreadId: params.threadId, preview: "helper" } });
      notify("item/completed", { threadId: "sub-1", turnId: "st", item: { type: "agentMessage", id: "sa1", text: "sub says hi" } });
      notify("item/agentMessage/delta", { threadId: params.threadId, turnId: tid, itemId: "a1", delta: "Hello " });
      notify("item/agentMessage/delta", { threadId: params.threadId, turnId: tid, itemId: "a1", delta: `${params.model ?? ""}/${params.effort ?? ""}` });
      notify("thread/tokenUsage/updated", { threadId: params.threadId, turnId: tid, tokenUsage: { total: { totalTokens: 9000 }, last: { totalTokens: 4321 }, modelContextWindow: 272000 } });
      notify("turn/completed", { threadId: params.threadId, turn: { id: tid, status: "completed" } });
      return;
    }
    case "turn/steer": {
      // Adds the input to the running turn, like the real app-server: refused when the turn id is stale.
      const tid = params.expectedTurnId;
      if (tid !== `turn-${turn}`) return send({ id, error: { code: -32600, message: "no active turn" } });
      send({ id, result: { turnId: tid } });
      const um = { type: "userMessage", id: `u-steer-${Date.now()}`, content: params.input.filter((i) => i.type === "text") };
      notify("item/started", { threadId: params.threadId, turnId: tid, item: um });
      notify("item/completed", { threadId: params.threadId, turnId: tid, item: um });
      notify("item/agentMessage/delta", { threadId: params.threadId, turnId: tid, itemId: "steered", delta: `steered: ${params.input.find((i) => i.type === "text")?.text ?? ""}` });
      return;
    }
    case "turn/interrupt": return send({ id, result: {} });
    default: if (id !== undefined) send({ id, error: { code: -32601, message: "nope" } });
  }
});

async function listMcpTools(entry) {
  if (!entry?.command) return "no somnio server";
  const { spawn } = await import("node:child_process");
  const child = spawn(entry.command, entry.args ?? [], { env: { ...process.env, ...entry.env }, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  const answers = new Map();
  lines.on("line", (l) => { const m = JSON.parse(l); answers.get(m.id)?.(m); });
  const call = (id, method, params) => new Promise((r) => { answers.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-codex", version: "0" } });
  const res = await call(2, "tools/list", {});
  child.stdin.end();
  return res.result ? res.result.tools.map((t) => t.name).join(",") : `error: ${res.error?.message}`;
}
