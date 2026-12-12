// node scripts/helper-bench/judge.cjs — scores every route's output per case with Claude Sonnet on the
// user's plan (claude -p), blind and shuffled, into helper-bench-out/scores.json. Reruns judge only
// what is missing; delete a key there to judge it again.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const C = require("./cases.cjs");

const dir = path.join(__dirname, "../../helper-bench-out");
const runs = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "scores.json" && f !== "table.json").map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));

const RUBRIC = {
  title: "Claude Code session title: a 2-5 word noun phrase in sentence case that leads with the most specific thing named (file, component, error, PR number), no request verbs (fix/add/check...) and no trailing task nouns (evaluation, review...), no explanation after a dash, written in the user's language.",
  titleCodex: "Codex task title: at most 40 characters, under five words where possible, starts with an imperative verb, user's language, no quotes or trailing punctuation, does not answer the request.",
  recap: "Away recap: under 40 words, 1-2 plain sentences, leads with the overall goal and current task, then the one next action. Accurate to the conversation; no markdown.",
  suggestion: "Next-prompt suggestion: what THIS user would most likely type next (2-12 words), or nothing (null) when the next step is not obvious (after an error, a blocker that needs something only the user has, or a finished answer). Never evaluative, never a question, never in the agent's voice. A wrong guess is worse than null.",
  toolLabels: "Label for a batch of finished tool calls, as Claude Code shows in its transcript: very short (about 2-6 words), past tense, specific (names the file or result), accurate.",
  progress: "Subagent progress label: 3-5 words, starts with an -ing verb, says what the agent is doing right now, accurate.",
  commit: "Commit message as JSON title+body: title under 70 characters, imperative, accurate; body with a short Summary and a Test plan, no invented facts.",
  prTexts: "Pull request title+body: title under 70 characters, accurate; body with ## Summary bullets and ## Test plan, no invented facts.",
  branch: "Git branch name for a worktree: somnio/<short-kebab-words>, 2-5 words, describes the task.",
  distill: "Memories distilled from a session excerpt for future agents: should capture the durable decisions, preferences, procedures and incidents (with identifiers verbatim), skip transient chatter, return [] when nothing is worth keeping, never invent anything. Judge recall of what matters, precision and faithfulness.",
};

function input(task, i) {
  if (task === "title" || task === "titleCodex") return C.prompts[i].text;
  if (["recap", "suggestion"].includes(task)) return C.conversations[i].items.map((x) => (x.type === "tool" ? `[${x.name}: ${x.title}${x.status === "error" ? " (failed)" : ""}]` : `${x.type}: ${x.text}`)).join("\n");
  if (task === "toolLabels") return C.toolBatches[i].join("\n");
  if (task === "progress") return `task: ${C.progressCases[i].task}\n` + C.progressCases[i].items.map((x) => (x.type === "tool" ? `[${x.name}: ${x.title} ${x.status}]` : `said: ${x.text}`)).join("\n");
  if (task === "commit" || task === "prTexts") return `files: ${C.prCases[i].files.join(", ")}\n${C.prCases[i].conversation}`;
  if (task === "branch") return C.branchCases[i];
  if (task === "distill") return C.distillCases[i].text;
}

const env = { ...process.env };
if (process.env.SOMNIO_CLAUDE_OAUTH_TOKEN) {
  env.CLAUDE_CODE_OAUTH_TOKEN = process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
  env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cj-"));
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_API_KEY;
}

const outFile = path.join(dir, "scores.json");
const scores = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : {};
const tasks = Object.keys(RUBRIC);
for (const task of tasks) {
  const n = Math.max(...runs.map((r) => Math.max(-1, ...r.results.filter((x) => x.task === task).map((x) => x.caseId)))) + 1;
  for (let i = 0; i < n; i++) {
    const key = `${task}#${i}`;
    if (scores[key]) continue;
    const entries = runs.map((r) => ({ route: r.route, res: r.results.find((x) => x.task === task && x.caseId === i) })).filter((e) => e.res);
    entries.sort(() => Math.random() - 0.5);
    const list = entries.map((e, k) => `### Output ${k + 1}\n${e.res.error ? `(ERROR: ${e.res.error.slice(0, 120)})` : JSON.stringify(e.res.out, null, 1)}`).join("\n\n");
    const prompt = `You grade outputs of small helper models in a coding-agent app. Task: ${task}.\nWhat a good output is: ${RUBRIC[task]}\n\nInput the model saw:\n<input>\n${input(task, i)}\n</input>\n\n${list}\n\nScore EVERY output (all ${entries.length}) 1-5 (5 = as good as a careful human would write, 4 = good with a small flaw, 3 = usable but clearly flawed, 2 = poor, 1 = wrong, empty, broken or error). An error or empty output is 1, except for the suggestion task where null is a legitimate answer if staying silent is right. Reply with ONLY JSON: {"scores":[{"output":1,"score":4,"why":"few words"}, ...]}`;
    const r = spawnSync("claude", ["-p", "--model", "sonnet", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--output-format", "text"], { input: prompt, env, encoding: "utf8", timeout: 240_000, cwd: os.tmpdir() });
    // The last {"scores": ...} object wins: the judge sometimes sends a draft and then a corrected one.
    const out = r.stdout || "";
    let j;
    for (let at = out.lastIndexOf('{"scores"'); at >= 0 && !j; at = out.lastIndexOf('{"scores"', at - 1)) {
      const m = /\{[\s\S]*\}/.exec(out.slice(at));
      try { j = JSON.parse(m[0]); } catch {}
    }
    if (!j) { console.error("judge failed", key, (out || r.stderr || "").slice(0, 200)); continue; }
    if (!Array.isArray(j.scores) || j.scores.length !== entries.length || j.scores.some((s) => typeof s.score !== "number")) { console.error("judge incomplete", key); continue; }
    scores[key] = Object.fromEntries(j.scores.map((s) => [entries[s.output - 1]?.route, { score: s.score, why: s.why }]).filter(([k]) => k));
    fs.writeFileSync(outFile, JSON.stringify(scores, null, 1));
    console.log(key, "judged");
  }
}
