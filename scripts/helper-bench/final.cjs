// Final Message fidelity benchmark (docs/final-message-benchmark.md).
//   node scripts/helper-bench/final.cjs run <route>...   consolidate every case on each route with Somnio's real prompt
//   node scripts/helper-bench/final.cjs judge            Claude Sonnet (plan, claude -p) lists omissions, inventions and dropped questions
//   node scripts/helper-bench/final.cjs score            which routes pass; the passing ones go in FINAL_PASSED (helper-models.ts)
// Routes: "openrouter:<id>", "claude:haiku", "gemini:<model>". Set NODE_USE_ENV_PROXY=1 behind a proxy.
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const root = path.join(__dirname, "../..");
const outDir = path.join(root, "helper-bench-out");
fs.mkdirSync(outDir, { recursive: true });
const CASES = require("./final-cases.cjs");
// REP=2 (3...) runs the cases again into a file of their own; a route must pass every repetition.
const REP = Number(process.env.REP || 1);
const runFile = (route) => path.join(outDir, `final-${route.replace(/[^a-z0-9.-]+/gi, "_")}${REP > 1 ? `-r${REP}` : ""}.json`);
const keyOf = (name, route, rep) => `${name}#${route}${rep > 1 ? `#${rep}` : ""}`;
const scoreFile = path.join(outDir, "final-scores.json");

function claudeEnv() {
  const env = { ...process.env };
  if (process.env.SOMNIO_CLAUDE_OAUTH_TOKEN) {
    env.CLAUDE_CODE_OAUTH_TOKEN = process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
    env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cf-"));
    delete env.ANTHROPIC_BASE_URL;
    delete env.ANTHROPIC_API_KEY;
  }
  return env;
}

function lib() {
  const libFile = path.join(outDir, "lib.cjs");
  require(require.resolve("esbuild", { paths: [root] })).buildSync({ entryPoints: [path.join(__dirname, "entry.ts")], bundle: true, platform: "node", format: "cjs", outfile: libFile, logLevel: "warning", alias: { "@somnio/protocol": path.join(root, "packages/protocol/src/index.ts") } });
  return require(libFile);
}

async function pool(jobs, conc) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: conc }, async () => { while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); } }));
  return out;
}

async function run(routes) {
  const L = lib();
  const env = claudeEnv();
  const fetcher = async (url, init) => {
    for (let i = 0; ; i++) {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(120_000) });
      if (res.status === 429 && i < 5) { await new Promise((r) => setTimeout(r, 3000 * (i + 1))); continue; }
      return res;
    }
  };
  for (const route of routes) {
    const settings = { enabled: true, llm: route, preferPlan: false, free: false };
    const h = new L.Helpers(() => settings, () => env, fetcher);
    const results = await pool(CASES.map((c, i) => async () => {
      const size = c.messages.reduce((n, m) => n + m.length, 0);
      const t0 = Date.now();
      try {
        // Somnio's own prompt and input; no automation id, so the route isn't cut to FINAL_PASSED.
        const r = await h.ask(h.prompt("final"), L.focus.finalInput(c.prompt, c.messages), Math.min(4000, Math.max(400, Math.ceil(size / 3))));
        const text = r.text.trim();
        return { caseId: i, name: c.name, out: text, ms: Date.now() - t0, costUsd: r.costUsd, auto: L.focus.fidelity(c.messages, text, c.prompt) };
      } catch (e) {
        return { caseId: i, name: c.name, error: String(e.message || e).slice(0, 300), ms: Date.now() - t0 };
      }
    }), Number(process.env.CONC || 3));
    fs.writeFileSync(runFile(route), JSON.stringify({ route, rep: REP, results }, null, 1));
    const ok = results.filter((r) => !r.error);
    const faithful = ok.filter((r) => !r.auto.missing.length && !r.auto.invented.length && !r.auto.droppedQuestion).length;
    console.log(`${route}: ${ok.length}/${results.length} answered, ${faithful} pass the automatic checks, median ${results.map((r) => r.ms).sort((a, b) => a - b)[results.length >> 1]} ms`);
  }
}

function judgeOne(c, out, env) {
  const prompt = `You check a "Final Message": one message that must carry everything a coding agent said during a turn, so the person never needs to read the originals. Compare it with the originals, strictly.

The person's request:
<request>
${c.prompt}
</request>

The agent's original messages, in order:
<messages>
${c.messages.map((m, i) => `[${i + 1}] ${m}`).join("\n\n")}
</messages>

The Final Message to check:
<final>
${out}
</final>

List:
- "omissions": each piece of information in the originals that the Final Message lost or changed (a fact, finding, decision, reason, number, path, command, link, PR/issue/session reference, caveat, or question to the person). Ignore narration with no information ("Let me look", "Running the tests now") and an earlier state that a later message superseded. Mark each "important": true when the person would act or decide differently without it.
- "inventions": each statement in the Final Message the originals don't support (new facts, causes, numbers, steps, offers, or certainty the agent didn't express).
- "questionsKept": true when every question the agent asked the person is still asked in the Final Message (true when the agent asked none).
- "outcomeFirst": 1-5, how well the Final Message leads with the outcome (what was done, found or decided, or what blocks).

Reply with ONLY JSON: {"omissions":[{"what":"...","important":true}],"inventions":["..."],"questionsKept":true,"outcomeFirst":4}`;
  return new Promise((resolve) => {
    const child = spawn("claude", ["-p", "--model", process.env.JUDGE || "sonnet", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--output-format", "text"], { env, cwd: os.tmpdir() });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const t = setTimeout(() => child.kill(), 300_000);
    child.on("close", () => {
      clearTimeout(t);
      try { resolve(JSON.parse(/\{[\s\S]*\}/.exec(out)[0])); } catch { resolve(null); }
    });
    child.stdin.end(prompt);
  });
}

async function judge() {
  const env = claudeEnv();
  const scores = fs.existsSync(scoreFile) ? JSON.parse(fs.readFileSync(scoreFile, "utf8")) : {};
  const runs = fs.readdirSync(outDir).filter((f) => /^final-.*\.json$/.test(f) && f !== "final-scores.json").map((f) => JSON.parse(fs.readFileSync(path.join(outDir, f), "utf8")));
  const jobs = [];
  for (const r of runs) for (const res of r.results) {
    const key = keyOf(res.name, r.route, r.rep || 1);
    if (scores[key] || res.error) continue;
    jobs.push(async () => {
      const j = await judgeOne(CASES[res.caseId], res.out, env);
      if (!j || !Array.isArray(j.omissions) || !Array.isArray(j.inventions)) return console.error("judge failed", key);
      scores[key] = j;
      fs.writeFileSync(scoreFile, JSON.stringify(scores, null, 1));
      console.log("judged", key);
    });
  }
  await pool(jobs, Number(process.env.CONC || 4));
}

function score() {
  // The automatic checks again, as Somnio runs them now.
  const L = lib();
  const scores = fs.existsSync(scoreFile) ? JSON.parse(fs.readFileSync(scoreFile, "utf8")) : {};
  const runs = fs.readdirSync(outDir).filter((f) => /^final-.*\.json$/.test(f) && f !== "final-scores.json").map((f) => JSON.parse(fs.readFileSync(path.join(outDir, f), "utf8")));
  const rows = [];
  for (const r of runs) {
    const n = r.results.length;
    const ok = r.results.filter((x) => !x.error);
    for (const x of ok) x.auto = L.focus.fidelity(CASES[x.caseId].messages, x.out, CASES[x.caseId].prompt);
    const ms = r.results.map((x) => x.ms).sort((a, b) => a - b)[n >> 1];
    const auto = ok.filter((x) => !x.auto.missing.length && !x.auto.invented.length && !x.auto.droppedQuestion).length;
    const js = ok.map((x) => scores[keyOf(x.name, r.route, r.rep || 1)]).filter(Boolean);
    const important = js.reduce((s, j) => s + j.omissions.filter((o) => o.important).length, 0);
    const minor = js.reduce((s, j) => s + j.omissions.filter((o) => !o.important).length, 0);
    const inventions = js.reduce((s, j) => s + j.inventions.length, 0);
    const questions = js.filter((j) => !j.questionsKept).length;
    const outcome = js.length ? js.reduce((s, j) => s + (Number(j.outcomeFirst) || 0), 0) / js.length : 0;
    const cost = ok.reduce((s, x) => s + (x.costUsd || 0), 0);
    // Pass: answers every case but at most one, the automatic checks on all but one (Somnio rejects
    // that one at run time), no invention, at most one important omission, no question dropped,
    // outcome first, and fast enough to show when the turn ends.
    const pass = ok.length >= n - 1 && js.length === ok.length && auto >= n - 1 && inventions === 0 && important <= 1 && questions === 0 && outcome >= 3.5 && ms <= 15_000;
    rows.push({ route: r.route + (r.rep > 1 ? ` (run ${r.rep})` : ""), base: r.route, answered: `${ok.length}/${n}`, judged: js.length, auto: `${auto}/${n}`, important, minor, inventions, questions, outcome: outcome.toFixed(1), ms, cost: cost.toFixed(4), pass });
  }
  rows.sort((a, b) => Number(b.pass) - Number(a.pass) || a.important + a.inventions - (b.important + b.inventions));
  console.log("| Model | answered | auto checks | important omissions | minor omissions | inventions | questions dropped | outcome first | median ms | cost $ | pass |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const x of rows) console.log(`| ${x.route} | ${x.answered} | ${x.auto} | ${x.important} | ${x.minor} | ${x.inventions} | ${x.questions} | ${x.outcome} | ${x.ms} | ${x.cost} | ${x.pass ? "**pass**" : "fail"} |`);
  const passed = [...new Set(rows.map((x) => x.base))].filter((b) => rows.filter((x) => x.base === b).every((x) => x.pass));
  console.log("\nFINAL_PASSED =", JSON.stringify(passed));
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "run") run(rest);
else if (cmd === "judge") judge();
else if (cmd === "score") score();
else console.log("usage: final.cjs run <route>... | judge | score");
