// A stand-in for the vendors' cloud commands: `codex exec --cloud --json`, `claude --cloud` and
// `claude -p --cloud <id>`, and an interactive cloud screen (anything else).
const args = process.argv.slice(2);
// Windows refuses a command line over 32,767 characters (exit 206, ERROR_FILENAME_EXCED_RANGE) and
// cmd.exe one over 8,191: the stand-in refuses the smaller on every system, and logs each command
// line's length and arguments (FAKE_ARGV_LOG) for tests to read.
{
  const length = process.argv.join(" ").length;
  if (process.env.FAKE_ARGV_LOG) fs.appendFileSync(process.env.FAKE_ARGV_LOG, `${JSON.stringify({ length, args: length > 8191 ? [] : args })}\n`);
  if (length > 8191) {
    process.stderr.write("The filename or extension is too long.\n");
    process.exit(206);
  }
}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const readAll = () =>
  new Promise((resolve) => {
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => resolve(s));
  });

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";

// What the cloud agent does with Somnio's note on attached images: fetch the ref it names from the
// repository and read the files ("name=base64,..."), or say why it couldn't.
const NOTE = /\s*<somnio-note>(?:Images attached|This message has images)[\s\S]*?<\/somnio-note>/g;
const fetchImages = (text) => {
  const ref = /refs\/somnio\/attachments\/[a-z0-9]+/.exec(text)?.[0];
  if (!ref) return undefined;
  try {
    const git = (...a) => execFileSync("git", a, { stdio: ["ignore", "pipe", "pipe"] });
    git("fetch", "--quiet", "origin", ref);
    const names = String(git("ls-tree", "--name-only", "FETCH_HEAD")).split(/\r?\n/).filter(Boolean);
    return names.map((n) => `${n}=${git("cat-file", "blob", `FETCH_HEAD:${n}`).toString("base64")}`).join(",");
  } catch (e) {
    return `unreadable:${e.message}`;
  }
};

// Claude: the conversation so far lives in a state file in the config dir, so `-p --teleport` can copy it.
const conf = process.env.CLAUDE_CONFIG_DIR;
const stateFile = conf && path.join(conf, "fake-cloud-state.json");
const state = () => (stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { prompts: [] });
// A container with the Somnio relay hook (FAKE_RELAY_SCRIPT): a relay message runs the hook, which blocks it.
const hook = (text) => {
  if (!process.env.FAKE_RELAY_SCRIPT || !text.startsWith("<somnio-relay>")) return undefined;
  const r = spawnSync(process.execPath, [process.env.FAKE_RELAY_SCRIPT], { input: JSON.stringify({ session_id: "cloud-1", prompt: text, cwd: process.cwd(), hook_event_name: "UserPromptSubmit" }), encoding: "utf8" });
  return r.stdout ? JSON.parse(r.stdout).reason : undefined;
};
const remember = (text) => {
  if (!stateFile) return;
  const s = state();
  const blocked = hook(text);
  s.prompts.push(blocked === undefined ? text : { text, blocked });
  const seen = fetchImages(text);
  if (seen) (s.images ??= {})[s.prompts.length - 1] = seen;
  fs.mkdirSync(conf, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(s));
};

if (args.includes("--teleport") && args.includes("-p")) {
  // The copy must not start the user's MCP servers (on Windows some open terminal windows).
  if (!args.includes("--strict-mcp-config")) {
    process.stderr.write("MCP servers would start\n");
    process.exit(4);
  }
  if (!args.includes("--settings")) {
    process.stderr.write("a model turn would run\n");
    process.exit(3);
  }
  // A cloud that is still starting up: the first copies fail.
  const st = state();
  if ((st.teleports ?? 0) < Number(process.env.FAKE_TELEPORT_FAILS ?? 0)) {
    st.teleports = (st.teleports ?? 0) + 1;
    fs.writeFileSync(stateFile, JSON.stringify(st));
    process.stderr.write("Error: session logs are not available yet\n");
    process.exit(1);
  }
  const dir = path.join(conf, "projects", path.resolve(process.cwd()).replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const sid = randomUUID();
  // Record times are the conversation's, the same in every copy.
  const baseFile = path.join(conf, "fake-cloud-base");
  if (!fs.existsSync(baseFile)) fs.writeFileSync(baseFile, String(Date.now() - 1000));
  const base = Number(fs.readFileSync(baseFile, "utf8"));
  const at = (i) => new Date(base + i).toISOString();
  const recs = [{ type: "data-flow-incomplete", v: 1, sessionId: sid, codes: [] }];
  // FAKE_SHIFT file: this read shows one more item before the conversation (as another source may), so positions move.
  const shift = fs.existsSync(path.join(conf, "fake-cloud-shift")) ? Number(fs.readFileSync(path.join(conf, "fake-cloud-shift"), "utf8")) : 0;
  for (let x = 0; x < shift; x++) recs.push({ type: "system", subtype: "compact_boundary", uuid: randomUUID(), sessionId: sid, timestamp: at(0) });
  const images = st.images ?? {};
  // What Claude Code writes into a copy for a tool call whose result the cloud hasn't recorded yet.
  const placeholder = "[Tool call result not in this copy: this session was copied from another session before that session recorded this call's result. The call may have finished there, may still be running there, or may never have run. Check whether it took effect before relying on it or running it again.]";
  // Counted in a file of its own: a send may write the state file meanwhile.
  const countFile = path.join(conf, "fake-cloud-copies");
  const copies = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
  fs.writeFileSync(countFile, String(copies));
  st.prompts.forEach((p, i) => {
    if (typeof p === "object") {
      recs.push({ type: "system", subtype: "informational", level: "warning", uuid: randomUUID(), sessionId: sid, timestamp: at(i * 2), content: `UserPromptSubmit operation blocked by hook:\n${p.blocked}\n\nOriginal prompt: ${p.text}` });
      return;
    }
    // FAKE_QUEUED: Somnio's results reached the cloud mid-turn, which records them as queued attachments, not user turns.
    if (process.env.FAKE_QUEUED && p.startsWith("<somnio-result>")) recs.push({ type: "attachment", uuid: randomUUID(), sessionId: sid, timestamp: at(i * 2), attachment: { type: "queued_command", prompt: p } });
    else recs.push({ type: "user", uuid: randomUUID(), sessionId: sid, timestamp: at(i * 2), message: { role: "user", content: p } });
    // TOOL_SLOW: a call still running in the cloud for the first copies. TOOL_LOST: its result never arrives.
    const slow = p.includes("TOOL_SLOW");
    if (slow || p.includes("TOOL_LOST")) {
      const id = `toolu_${i}`;
      recs.push({ type: "assistant", uuid: randomUUID(), sessionId: sid, timestamp: at(i * 2), message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "make" } }], stop_reason: "tool_use" } });
      const running = !slow || copies <= 2;
      recs.push({ type: "user", uuid: randomUUID(), sessionId: sid, timestamp: at(i * 2), message: { role: "user", content: [running ? { type: "tool_result", tool_use_id: id, is_error: true, content: placeholder } : { type: "tool_result", tool_use_id: id, content: "built" }] } });
      if (slow && running) return;
    }
    // SAY: the reply is the prompt's text after it (without Somnio's note).
    // FAKE_PING: a message from another session is answered with a message back to it.
    const from = process.env.FAKE_PING ? /<somnio-message from_session="([^"]+)"/.exec(p)?.[1] : undefined;
    const say = from ? `Pong.\n<somnio-request>${JSON.stringify({ tool: "send_message", arguments: { session_id: from, message: "ping" } })}</somnio-request>` : p.includes("SAY:") ? p.slice(p.indexOf("SAY:") + 4).split("\n\n<somnio-note>")[0] : undefined;
    // USAGE: the reply carries the API's usage and model, as the cloud's records do.
    const usage = p.includes("USAGE") ? { model: "claude-fake-1", usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40 } } : {};
    recs.push({ type: "assistant", uuid: randomUUID(), sessionId: sid, timestamp: at(i * 2 + 1), message: { role: "assistant", ...usage, content: [{ type: "text", text: say !== undefined ? say : p.includes("MIXED_SOMNIO") ? 'Working.\n<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>\n<somnio-request>{"tool":"final_message","arguments":{"text":"Mixed turn done."}}</somnio-request>' : p.includes("FINAL_SOMNIO") ? 'Done.\n<somnio-request>{"tool":"final_message","arguments":{"text":"All done in the cloud."}}</somnio-request>' : p.includes("ASK_SOMNIO") || (process.env.FAKE_LOOP && p.includes("<somnio-result>")) ? 'On it.\n<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>' : `reply:${p.replace(NOTE, "")}${images[i] ? ` images:${images[i]}` : ""}` }], stop_reason: "end_turn" } });
  });
  recs.push({ type: "user", isMeta: true, uuid: randomUUID(), sessionId: sid, timestamp: at(99), message: { role: "user", content: "This session is being continued from another machine." } });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  process.stdout.write("UserPromptSubmit operation blocked by hook\n");
} else if (args.includes("exec")) {
  const input = await readAll();
  const resume = args.includes("resume");
  const id = resume ? args[args.length - 2] : "th_cloud_1";
  // As the real CLI: the cloud manages a thread's effort, so --cloud refuses the local override.
  const override = args.find((a, i) => args[i - 1] === "-c" && /^model_reasoning_effort=/.test(a));
  if (override) {
    process.stderr.write("Error: --cloud cannot enforce the local config override model_reasoning_effort\n");
    process.exit(1);
  }
  // Every prompt the cloud thread got, for tests to read.
  if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(input) + "\n");
  out({ type: "thread.started", thread_id: id });
  out({ type: "turn.started" });
  if (input.includes("FAIL")) {
    out({ type: "turn.failed", error: { message: "cloud said no" } });
    process.exit(1);
  }
  out({ type: "item.started", item: { id: "item_0", type: "command_execution", command: "ls", aggregated_output: "", exit_code: null, status: "in_progress" } });
  out({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "ls", aggregated_output: "a\n", exit_code: 0, status: "completed" } });
  // Image files (-i) are read while they exist; the echo names them without their temporary folder.
  const files = args.flatMap((a, i) => (args[i - 1] === "-i" ? [a] : []));
  const shown = args.map((a, i) => (args[i - 1] === "-i" ? path.basename(a) : a));
  const img = files.length ? `|img:${files.map((f) => fs.readFileSync(f).toString("base64")).join(",")}|dir:${path.dirname(files[0])}` : "";
  // SAY:<text> replies with that text (up to Somnio's own framing after it); otherwise an echo.
  const say = /SAY:([\s\S]*?)(?:\n\n<somnio-|$)/.exec(input)?.[1];
  out({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: say !== undefined && !input.startsWith("<somnio-result>") ? say.trim() : `echo:${input.trim()}|${JSON.stringify(shown)}${img}` } });
  out({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (args.includes("--cloud") && args.includes("-p")) {
  const input = await readAll();
  const id = args[args.indexOf("--cloud") + 1];
  // FAKE_SEND_HANG file: a results message never gets an answer while it exists (Somnio cuts the send off).
  if (process.env.FAKE_SEND_HANG && input.startsWith("<somnio-result>") && fs.existsSync(process.env.FAKE_SEND_HANG)) await new Promise(() => setInterval(() => undefined, 1000));
  // FAKE_SEND_MAX: a results message longer than this is refused, as too large.
  if (process.env.FAKE_SEND_MAX && input.startsWith("<somnio-result>") && input.length > Number(process.env.FAKE_SEND_MAX)) out({ ok: false, session_id: id, error: "request too large" });
  // FAKE_EVENT_MAX: a reports message longer than this is refused, as too large.
  else if (process.env.FAKE_EVENT_MAX && input.includes("<somnio-session-event>") && input.length > Number(process.env.FAKE_EVENT_MAX)) out({ ok: false, session_id: id, error: "request too large" });
  else if (input.includes("FAIL")) out({ ok: false, session_id: id, error: "session archived" });
  else if (/^\/(model|effort) /.test(input.trim())) {
    // A built-in command the cloud session runs itself: kept apart from the conversation's prompts.
    const st = state();
    st.commands = [...(st.commands ?? []), input.trim()];
    fs.mkdirSync(conf, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(st));
    out({ ok: true, session_id: id, url: `https://claude.ai/code/${id}?from=cli&m=0` });
  } else remember(input.trim()), out({ ok: true, session_id: id, url: `https://claude.ai/code/${id}?from=cli&m=0` });
} else if (args.some((a) => a.startsWith("--cloud="))) {
  // What the session was created with (--model, --effort, --permission-mode).
  if (stateFile) {
    const st = state();
    st.launch = args.filter((a) => !a.startsWith("--cloud=") && !a.endsWith(".mjs"));
    fs.mkdirSync(conf, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(st));
  }
  remember(args.find((a) => a.startsWith("--cloud=")).slice("--cloud=".length));
  process.stdout.write(`\u001b[1mCreating cloud session…\u001b[0m\r\n`);
  setTimeout(() => {
    process.stdout.write(`Session ID: session_01TESTabcdEFGH\r\nView: https://claude.ai/code/session_01TESTabcdEFGH?from=cli\r\n`);
    setTimeout(() => process.exit(0), 300);
  }, 100);
} else {
  process.stdout.write(`remote ready ${JSON.stringify(args)}\r\n`);
  // A full-screen CLI reads its keys raw: a line has no length limit (a cooked tty's is 4,096).
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  // Keys arrive in chunks: a line counts once Enter ends it. A long one is shown by its length and end.
  let line = "";
  process.stdin.on("data", (d) => {
    line += d;
    let at;
    while ((at = line.search(/[\r\n]/)) >= 0) {
      const typed = line.slice(0, at).trim();
      line = line.slice(at + 1);
      if (!typed) continue;
      // Antigravity prints how to resume the conversation as its screen closes.
      if (typed.includes("bye")) {
        process.stdout.write(`\u001b[2mResume this conversation with:\u001b[0m agy --remote-agent --conversation=4fae3a70-409d-42a4-86ea-9de206a49ff4\r\n`);
        setTimeout(() => process.exit(0), 100);
        return;
      }
      process.stdout.write(typed.length > 2000 ? `got ${typed.length} chars ending ${typed.slice(-12)}\r\n` : `got:${typed}\r\n`);
    }
  });
}
