// Builds a throwaway HOME for the UX journeys: git projects, plus Claude, Codex and Gemini
// history with the shapes a real machine has (long sessions, code, tables, subagents, long titles).
// Usage: node scripts/ux/gen-demo.mjs <home>   (default /tmp/ux/home)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const home = path.resolve(process.argv[2] ?? "/tmp/ux/home");
fs.rmSync(home, { recursive: true, force: true });
const w = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

// Projects
const projects = ["webshop", "api-gateway", "a-folder-with-a-really-long-name-that-should-truncate-nicely", "notes"];
for (const p of projects) {
  const dir = path.join(home, "projects", p);
  w(path.join(dir, "README.md"), `# ${p}\n\nDemo project.\n`);
  w(path.join(dir, "src", "index.ts"), `export const hello = (n: string) => \`hi \${n}\`;\n`);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", "add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", "commit", "-qm", "init"], { cwd: dir });
  w(path.join(dir, "src", "dirty.ts"), "export const dirty = true;\n");
}
const cwdOf = (p) => path.join(home, "projects", p);
const slug = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

// Claude history
const now = Date.now();
const at = (minAgo) => new Date(now - minAgo * 60_000).toISOString();
const claudeDir = path.join(home, ".claude", "projects");
let n = 0;
function claude(id, cwd, minAgo, turns, { title, entrypoint = "cli", sub } = {}) {
  const rows = [];
  let t = minAgo + turns.length * 0.7;
  for (const [i, turn] of turns.entries()) {
    rows.push({ type: "user", sessionId: id, uuid: `${id}-u${i}`, isSidechain: false, entrypoint, cwd, timestamp: at(t), message: { role: "user", content: turn.user } });
    t -= 0.2;
    const content = [];
    if (turn.thinking) content.push({ type: "thinking", thinking: turn.thinking });
    if (turn.text) content.push({ type: "text", text: turn.text });
    if (turn.tool) content.push({ type: "tool_use", id: `${id}-t${i}`, name: turn.tool.name, input: turn.tool.input });
    rows.push({ type: "assistant", sessionId: id, uuid: `${id}-a${i}`, entrypoint, cwd, timestamp: at(t), message: { id: `msg_${id}_${i}`, model: "claude-sonnet-5-5", role: "assistant", content, usage: { input_tokens: 1200 + i * 40, output_tokens: 300, cache_read_input_tokens: 5000 } } });
    if (turn.tool) {
      t -= 0.1;
      rows.push({ type: "user", sessionId: id, uuid: `${id}-r${i}`, timestamp: at(t), ...(turn.tool.agentId ? { toolUseResult: { agentId: turn.tool.agentId } } : {}), message: { role: "user", content: [{ type: "tool_result", tool_use_id: `${id}-t${i}`, content: [{ type: "text", text: turn.tool.result }] }] } });
    }
    t -= 0.3;
  }
  if (title) rows.push({ type: "custom-title", customTitle: title, sessionId: id });
  w(path.join(claudeDir, slug(cwd), `${id}.jsonl`), jsonl(rows));
  if (sub) w(path.join(claudeDir, slug(cwd), id, "subagents", `agent-${sub.id}.jsonl`), jsonl(sub.rows.map((r) => ({ ...r, sessionId: id, isSidechain: true, agentId: sub.id }))));
  n++;
}

const code = "```ts\n" + Array.from({ length: 60 }, (_, i) => `export function step${i}(input: string): string {\n  return input.replace(/a/g, "b") + ${i}; // a fairly long comment that goes past the usual line width so horizontal scrolling shows up\n}`).join("\n") + "\n```";
const table = "| Column | Value | Notes |\n|---|---|---|\n" + Array.from({ length: 12 }, (_, i) => `| row ${i} | ${i * 17} | ${"wide ".repeat(i + 2)} |`).join("\n");
const longWord = "https://example.com/" + "a".repeat(300);

claude("aaaaaaaa-0000-4000-8000-000000000001", cwdOf("webshop"), 5, [
  { user: "Add a cart total to the checkout page", thinking: "Find the checkout component first.", text: "I'll look for the checkout page.", tool: { name: "Grep", input: { pattern: "checkout", path: "src" }, result: "src/checkout.tsx:12: export function Checkout()" } },
  { user: "Show me the diff", text: "Here is the change:\n\n```diff\n- const total = 0;\n+ const total = items.reduce((s, i) => s + i.price, 0);\n```" },
  { user: "Now write tests", text: "Spawning a helper for the tests.", tool: { name: "Task", input: { description: "Write cart tests", prompt: "Write vitest tests for the cart total" }, result: "Wrote 4 tests", agentId: "sub001" } },
], { title: "Cart total on checkout", sub: { id: "sub001", rows: [
  { type: "user", uuid: "s1", timestamp: at(4), message: { role: "user", content: "Write vitest tests for the cart total" } },
  { type: "assistant", uuid: "s2", timestamp: at(3.9), message: { id: "m-s2", model: "claude-haiku-5-5", role: "assistant", content: [{ type: "text", text: "Wrote 4 tests in cart.test.ts" }] } },
] } });

// A long session: 300 turns with code, tables and long unbroken strings.
claude("aaaaaaaa-0000-4000-8000-000000000002", cwdOf("api-gateway"), 90, Array.from({ length: 300 }, (_, i) => ({
  user: i === 0 ? "Refactor the rate limiter " + "and explain every step in detail ".repeat(40) : `Step ${i}: continue`,
  text: i % 25 === 0 ? `Here is the code:\n\n${code}` : i % 30 === 1 ? `Summary:\n\n${table}\n\nLink: ${longWord}` : `Done with step ${i}. ${"Some prose that wraps across lines. ".repeat(i % 7)}`,
  tool: i % 10 === 3 ? { name: "Bash", input: { command: `npm test -- --grep step${i}` }, result: "ok ".repeat(200) } : undefined,
})), { title: "Rate limiter refactor" });

// A very long title, desktop origin, long-name folder.
claude("aaaaaaaa-0000-4000-8000-000000000003", cwdOf(projects[2]), 600, [
  { user: "Hello", text: "Hi! How can I help?" },
], { title: "This is an extremely long session title that keeps going and going to see how the sidebar and header truncate it without breaking layout", entrypoint: "claude-desktop" });

// Many short sessions so the list scrolls and paginates.
for (let i = 0; i < 60; i++) claude(`bbbbbbbb-0000-4000-8000-${String(i).padStart(12, "0")}`, cwdOf(projects[i % 4]), 120 + i * 97, [{ user: `Quick question number ${i}`, text: `Answer ${i}.` }], { entrypoint: i % 3 === 0 ? "sdk-ts" : "cli" });

// Markdown-heavy session
claude("aaaaaaaa-0000-4000-8000-000000000004", cwdOf("notes"), 30, [
  { user: "Write release notes", text: "# Release 1.2\n\n## Features\n\n- **Bold** item with `inline code`\n- Nested\n  - list\n    - deeper\n\n> A quote that is pretty long and should wrap nicely inside the transcript column without overflowing.\n\n1. one\n2. two\n\n" + table + "\n\n```mermaid\ngraph TD; A-->B; B-->C;\n```\n\n$$E=mc^2$$\n\n---\n\nDone." },
], { title: "Release notes" });

// Codex history
const codexDay = path.join(home, ".codex", "sessions", "2026", "12", "06");
const rid = "00000000-0000-4000-8000-0000000000c1";
w(path.join(codexDay, `rollout-2026-12-06T10-00-00-${rid}.jsonl`), jsonl([
  { timestamp: at(45), type: "session_meta", payload: { id: rid, cwd: cwdOf("webshop"), originator: "codex_cli_rs", cli_version: "0.146.0" } },
  { timestamp: at(45), type: "event_msg", payload: { type: "user_message", message: "List the files in the repo." } },
  { timestamp: at(44.9), type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Use the shell." }] } },
  { timestamp: at(44.8), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["ls", "-la"] }) } },
  { timestamp: at(44.7), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ stdout: "README.md\nsrc\n", exit_code: 0 }) } },
  { timestamp: at(44.6), type: "event_msg", payload: { type: "agent_message", phase: "final_answer", message: "The repo has README.md and src/." } },
]));

// Gemini history
const gdir = path.join(home, ".gemini", "tmp", "notes");
w(path.join(gdir, ".project_root"), cwdOf("notes"));
w(path.join(gdir, "chats", "session-2026-12-06T09-00-00-gggggggg.jsonl"), jsonl([
  { sessionId: "gggggggg-0000-4000-8000-000000000001", projectHash: "x", startTime: at(200), lastUpdated: at(199), kind: "main" },
  { id: "m1", timestamp: at(200), type: "user", content: [{ type: "text", text: "Summarize notes" }] },
  { id: "m2", timestamp: at(199), type: "gemini", content: "Your notes cover three topics.", model: "gemini-4-neon" },
]));

console.log(`demo home ${home}: ${n} claude sessions, 1 codex, 1 gemini`);
