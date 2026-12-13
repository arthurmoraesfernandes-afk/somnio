// A tiny ACP agent used by tests: echoes prompts, asks permission before a "tool", supports modes and models.
import fs from "node:fs";
import { createInterface } from "node:readline";

let sessionCwd = process.cwd();

// FAKE_ACP_MODELS_FILE: a JSON list of { modelId, name } read for every new session (a newly launched model shows up).

// Terminal sign-in: with FAKE_ACP_LOGIN_FILE set, the agent needs a login until that file exists,
// and `--login` runs a device-code style sign-in that creates it.
const loginFile = process.env.FAKE_ACP_LOGIN_FILE;
if (process.argv.includes("--login")) {
  process.stdout.write("Open https://example.com/device and enter ABCD-1234\n");
  const finish = () => { fs.writeFileSync(loginFile, "ok"); process.exit(0); };
  if (process.env.FAKE_ACP_LOGIN_ASK) {
    // Interactive variant: wait for an answer on stdin; "never" keeps waiting.
    process.stdout.write("Continue? [y/n]\n");
    createInterface({ input: process.stdin }).on("line", (l) => { if (l.trim() === "y") finish(); });
  } else setTimeout(finish, 50);
}
const needsLogin = () => loginFile && !fs.existsSync(loginFile);

// FAKE_ACP_GRANDCHILD: start a long-lived grandchild and write its pid there (process-group teardown).
if (process.env.FAKE_ACP_GRANDCHILD && !process.argv.includes("--login")) {
  const { spawn } = await import("node:child_process");
  const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.FAKE_ACP_GRANDCHILD, String(g.pid));
}
const caps = { loadSession: true, promptCapabilities: { image: true, ...(process.env.FAKE_ACP_AUDIO ? { audio: true } : {}), ...(process.env.FAKE_ACP_EMBEDDED ? { embeddedContext: true } : {}) }, ...(process.env.FAKE_ACP_FORK ? { sessionCapabilities: { fork: {} } } : {}) };
let cancelTurn = null;

const rl = createInterface({ input: process.stdin });
let nextId = 1000;
const waiting = new Map();
let mode = "ask";
let mcpServers = [];
let model = "fake-small";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const request = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

rl.on("line", async (line) => {
  if (process.argv.includes("--login")) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) { waiting.get(msg.id)?.(msg.result ?? msg.error); waiting.delete(msg.id); return; }
  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      if (process.env.FAKE_ACP_HANG_INIT) return; // never answers
      return send({ id, result: { protocolVersion: 1, agentCapabilities: caps, authMethods: needsLogin() ? [process.env.FAKE_ACP_AGENT_AUTH ? { id: "agent.com", name: "Agent" } : { id: "login", name: "Log in", type: "terminal", args: ["--login"] }] : [] } });
    case "session/new":
    case "session/load": {
      if (needsLogin()) return send({ id, error: { code: -32000, message: "Authentication required" } });
      const sessionId = params.sessionId ?? "fake-session-1";
      mcpServers = params.mcpServers ?? [];
      if (params.cwd) sessionCwd = params.cwd;
      if (method === "session/load") update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier question" } });
      update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compress", description: "Compress context" }] });
      return send({ id, result: { sessionId, modes: { currentModeId: mode, availableModes: process.env.FAKE_ACP_MODES ? JSON.parse(process.env.FAKE_ACP_MODES) : [{ id: "ask", name: "Ask" }, { id: "yolo", name: "YOLO" }] }, models: { currentModelId: model, availableModels: process.env.FAKE_ACP_MODELS_FILE ? JSON.parse(fs.readFileSync(process.env.FAKE_ACP_MODELS_FILE, "utf8")) : [{ modelId: "fake-small", name: "Small" }, { modelId: "fake-large", name: "Large" }] } } });
    }
    case "session/fork":
      return send({ id, result: { sessionId: `${params.sessionId}-fork` } });
    case "session/set_mode":
      if (process.env.FAKE_ACP_EXIT_IN_SET_MODE) process.exit(3);
      if (process.env.FAKE_ACP_SLOW_SET_MODE) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ACP_SLOW_SET_MODE)));
      mode = params.modeId; update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: mode });
      return send({ id, result: {} });
    case "session/set_model":
      model = params.modelId; return send({ id, result: {} });
    case "session/prompt": {
      const sid = params.sessionId;
      const text = params.prompt.find((p) => p.type === "text")?.text ?? "";
      // Commands are matched without the harness text Somnio may append (the echo below keeps it).
      const cmd = text.split("\n\n<somnio-harness>")[0];
      if (process.env.FAKE_ACP_SLOW_PROMPT) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ACP_SLOW_PROMPT)));
      // Names the session from the start of its first prompt, as some agents do.
      if (process.env.FAKE_ACP_TITLE) update(sid, { sessionUpdate: "session_info_update", title: text.slice(0, 60) });
      // A turn the vendor refuses (a rate limit, say): the prompt request fails, the agent stays up.
      if (cmd === "fail turn") return send({ id, error: { code: -32000, message: "rate limited" } });
      if (cmd === "crash") {
        void request("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "t9", title: "Doomed", kind: "edit" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
        setTimeout(() => process.exit(4), 100);
        return;
      }
      if (text.startsWith("sizes?")) {
        // Says how many base64 characters each image or audio block carried: "sizes: image:68 audio:0".
        const sizes = params.prompt.filter((p) => p.type !== "text").map((p) => `${p.type}:${(p.data ?? p.resource?.blob ?? p.resource?.text ?? "").length}`).join(" ");
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `sizes: ${sizes}` } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("blocks?")) {
        // Says which content blocks the prompt had, and its text: "blocks: image:image/png audio:audio/wav text | <text>".
        const kinds = params.prompt.map((p) => (p.resource ? `resource:${p.resource.mimeType}:${p.resource.blob ? "blob" : "text"}:${p.resource.uri.split("/").pop()}` : p.mimeType ? `${p.type}:${p.mimeType}` : p.type)).join(" ");
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `blocks: ${kinds} | ${text.split("\n\n<somnio-harness>")[0]}` } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("write:")) {
        // Edits files like a real agent: a tool call first, then the write. "write:" + JSON {path: content}.
        const files = JSON.parse(text.slice(6).split("\n\n<somnio-harness>")[0]);
        update(sid, { sessionUpdate: "tool_call", toolCallId: "tw", title: "Write files", kind: "edit", status: "in_progress" });
        for (const [f, body] of Object.entries(files)) fs.writeFileSync(`${sessionCwd}/${f}`, body);
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "tw", status: "completed" });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Wrote it." } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("compact:")) {
        // Compacts its context mid-turn, then answers: "compact:" + the summary it hands its model.
        const summary = text.slice(8).split("\n\n<somnio-harness>")[0];
        const compactionId = `c${Date.now()}`;
        update(sid, { sessionUpdate: "compaction_update", compactionId, status: "in_progress" });
        // "compact:CANCEL" starts one and cancels it.
        if (summary === "CANCEL") update(sid, { sessionUpdate: "compaction_update", compactionId, status: "cancelled" });
        else update(sid, { sessionUpdate: "compaction_update", compactionId, status: "completed", summary: [{ type: "text", text: summary }] });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted." } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("steps:")) {
        // A turn with interim messages between calls: "steps:" + JSON array of messages, a call after each but the last.
        const msgs = JSON.parse(text.slice(6).split("\n\n<somnio-harness>")[0]);
        msgs.forEach((m, k) => {
          update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: m } });
          if (k === msgs.length - 1) return;
          update(sid, { sessionUpdate: "tool_call", toolCallId: `ts${k}`, title: `Step ${k + 1}`, kind: "execute", status: "in_progress" });
          update(sid, { sessionUpdate: "tool_call_update", toolCallId: `ts${k}`, status: "completed" });
        });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (cmd === "hang" || text.includes("HANG_NESTED")) {
        // Runs a tool until cancelled, then asks a late permission (must be answered "cancelled").
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t5", title: "Long task", kind: "execute", status: "in_progress" });
        await new Promise((r) => (cancelTurn = r));
        const late = await request("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "t6", title: "Late", kind: "edit" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `late=${late?.outcome?.outcome}` } });
        return send({ id, result: { stopReason: "cancelled" } });
      }
      if (text.startsWith("mcp ")) {
        // "mcp <tool> <json args>": call a tool of the "somnio" MCP server it was given, over stdio.
        const [, tool, ...rest] = text.split("\n\n<somnio-harness>")[0].split(" ");
        const out = await callMcp(tool, rest.length ? JSON.parse(rest.join(" ")) : {});
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (cmd === "servers") {
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(mcpServers.map((m) => m.name)) } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("term:")) {
        // Runs a terminal that prints multibyte output under a byte limit and echoes what came back.
        const limit = Number(text.slice(5));
        const t = await request("terminal/create", { sessionId: sid, command: process.execPath, args: ["-e", "process.stdout.write('é'.repeat(10))"], outputByteLimit: limit });
        await request("terminal/wait_for_exit", { sessionId: sid, terminalId: t.terminalId });
        const out = await request("terminal/output", { sessionId: sid, terminalId: t.terminalId });
        await request("terminal/release", { sessionId: sid, terminalId: t.terminalId });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(out) } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.includes("<somnio-council")) {
        // A council seat: FAKE_COUNCIL is "<VERDICT> <score>"; pass 3 (the chair) adds a dissent.
        const [verdict = "PASS", score = "8"] = (process.env.FAKE_COUNCIL || "").split(" ").filter(Boolean);
        const pass = /pass="(\d)"/.exec(text)?.[1] ?? "1";
        const body = pass === "3" ? `Chair synthesis.\nDISSENT:\n"${process.env.FAKE_COUNCIL_DISSENT || "none"}"` : `Member answer, pass ${pass}.`;
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${body}\nVERDICT: ${verdict}\nSCORE: ${score}` } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.includes("<somnio-review ")) {
        // A reviewer seat: answers with the verdict in FAKE_ACP_VERDICT_FILE (read on every turn), else PASS.
        const { readFileSync } = await import("node:fs");
        let verdict = "PASS";
        try { verdict = readFileSync(process.env.FAKE_ACP_VERDICT_FILE, "utf8"); } catch {}
        // "(silent)": a reviewer whose answer never arrives (an empty reply).
        if (verdict.trim() === "(silent)") return send({ id, result: { stopReason: "end_turn" } });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${verdict}\nround=${/round="(\d+)"/.exec(text)?.[1]} delta=${text.includes('delta="true"')}` } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("Split this task into at most")) {
        // A swarm planner: the list in FAKE_ACP_PLAN (comma-separated), else two shards.
        const items = (process.env.FAKE_ACP_PLAN ?? "shard one,shard two").split(",");
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: items.map((i) => `- ${i}`).join("\n") } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (text.includes('<answer n="')) {
        // A swarm synthesizer: counts the answers; asks one follow-up round with FAKE_ACP_SWARM_NEXT.
        const n = (text.match(/<answer n="/g) ?? []).length;
        const follow = text.startsWith("The follow-up round");
        const next = process.env.FAKE_ACP_SWARM_NEXT && !follow ? `\nNEXT: ${process.env.FAKE_ACP_SWARM_NEXT}` : "";
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${follow ? "Revised" : "Digest"} of ${n} answers${next}` } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (process.env.FAKE_ACP_SWARM_SLOW && text.includes("one worker of a Somnio swarm")) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ACP_SWARM_SLOW)));
      update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "You said: " } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      for (const img of params.prompt.filter((p) => p.type === "image")) update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ` [image ${img.mimeType} ${img.data}]` } });
      // Somnio wraps messages from other sessions; their wording never triggers the fake tool.
      if (text.includes("tool") && !text.includes("<somnio-")) {
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Write hello.txt", kind: "edit", status: "pending", rawInput: { path: "hello.txt" } });
        let allowed = mode === "yolo";
        if (!allowed) {
          const res = await request("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "t1", title: "Write hello.txt", kind: "edit" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
          allowed = res?.outcome?.optionId === "allow";
        }
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: allowed ? `wrote with ${model} env=${process.env.SOMNIO_TEST_VAR ?? ""}` : "denied" } }] });
        update(sid, { sessionUpdate: "plan", entries: [{ content: "write file", status: "completed", priority: "high" }] });
      }
      update(sid, { sessionUpdate: "usage_update", used: 1234, size: 100000 });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    case "session/cancel":
      cancelTurn?.();
      cancelTurn = null;
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "nope" } });
  }
});

async function callMcp(tool, args) {
  const entry = mcpServers.find((m) => m.name === "somnio");
  if (!entry?.command) return "no somnio stdio server";
  const { spawn } = await import("node:child_process");
  const env = { ...process.env };
  for (const e of entry.env ?? []) env[e.name] = e.value;
  const child = spawn(entry.command, entry.args ?? [], { env, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  const answers = new Map();
  lines.on("line", (l) => { const m = JSON.parse(l); answers.get(m.id)?.(m); });
  const call = (id, method, params) => new Promise((r) => { answers.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const res = await call(2, "tools/call", { name: tool, arguments: args });
  child.stdin.end();
  if (res.error) return `error: ${res.error.message}`;
  return (res.result.isError ? "tool error: " : "") + res.result.content.map((c) => (c.type === "image" ? `[image ${c.mimeType} ${c.data.length}]` : c.text)).join("");
}
