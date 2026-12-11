// A stand-in for the vendors' cloud commands: `codex exec --cloud --json`, `claude --cloud` and
// `claude -p --cloud <id>`, and an interactive cloud screen (anything else).
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const readAll = () =>
  new Promise((resolve) => {
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => resolve(s));
  });

if (args.includes("exec")) {
  const input = await readAll();
  const resume = args.includes("resume");
  const id = resume ? args[args.length - 2] : "th_cloud_1";
  out({ type: "thread.started", thread_id: id });
  out({ type: "turn.started" });
  if (input.includes("FAIL")) {
    out({ type: "turn.failed", error: { message: "cloud said no" } });
    process.exit(1);
  }
  out({ type: "item.started", item: { id: "item_0", type: "command_execution", command: "ls", aggregated_output: "", exit_code: null, status: "in_progress" } });
  out({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "ls", aggregated_output: "a\n", exit_code: 0, status: "completed" } });
  out({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: `echo:${input.trim()}|${JSON.stringify(args)}` } });
  out({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (args.includes("--cloud") && args.includes("-p")) {
  const input = await readAll();
  const id = args[args.indexOf("--cloud") + 1];
  if (input.includes("FAIL")) out({ ok: false, session_id: id, error: "session archived" });
  else out({ ok: true, session_id: id, url: `https://claude.ai/code/${id}?from=cli&m=0` });
} else if (args.some((a) => a.startsWith("--cloud="))) {
  process.stdout.write(`\u001b[1mCreating cloud session…\u001b[0m\r\n`);
  setTimeout(() => {
    process.stdout.write(`Session ID: session_01TESTabcdEFGH\r\nView: https://claude.ai/code/session_01TESTabcdEFGH?from=cli\r\n`);
    setTimeout(() => process.exit(0), 300);
  }, 100);
} else {
  process.stdout.write(`remote ready ${JSON.stringify(args)}\r\n`);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    if (d.includes("bye")) process.exit(0);
    process.stdout.write(`got:${d.trim()}\r\n`);
  });
}
