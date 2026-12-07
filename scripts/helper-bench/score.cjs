// node scripts/helper-bench/score.cjs — per-task results and which tasks each route passes
// (criteria in docs/helper-models-benchmark.md). Reference routes: claude:haiku, and GLM 5.3 Flash for distill.
const fs = require("fs");
const path = require("path");
const C = require("./cases.cjs");
const dir = path.join(__dirname, "../../helper-bench-out");
const runs = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "scores.json" && f !== "table.json").map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
const scores = fs.existsSync(path.join(dir, "scores.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "scores.json"), "utf8")) : {};
const JUDGED = ["title", "titleCodex", "recap", "suggestion", "toolLabels", "progress", "commit", "prTexts", "branch", "distill"];
const AUTO = {
  topic: (r) => C.prompts[r.caseId].topic.includes(r.out),
  status: (r) => !!r.out && C.conversations[r.caseId].status.includes(r.out.state),
  retitle: (r) => (r.out != null) === C.retitleCases[r.caseId].expectNew,
};
const short = (route) => route.replace(/^openrouter:/, "").replace(/^[^/]+\//, "");
const table = {};
for (const run of runs) {
  const row = (table[run.route] = { rl: run.rateLimited, n: run.results.length });
  const ms = run.results.map((r) => r.ms).sort((a, b) => a - b);
  row.median = ms[ms.length >> 1];
  row.errors = run.results.filter((r) => r.error).length;
  for (const [task, ok] of Object.entries(AUTO)) {
    const rs = run.results.filter((r) => r.task === task);
    row[task] = { n: rs.length, good: rs.filter((r) => !r.error && ok(r)).length };
  }
  for (const task of JUDGED) {
    const rs = run.results.filter((r) => r.task === task);
    const s = rs.map((r) => scores[`${task}#${r.caseId}`]?.[run.route]?.score).filter((x) => x != null);
    row[task] = { n: rs.length, judged: s.length, mean: s.length ? s.reduce((a, b) => a + b, 0) / s.length : null, min: s.length ? Math.min(...s) : null, errors: rs.filter((r) => r.error).length };
  }
}
const ref = table["claude:haiku"];
const refDistill = table["openrouter:z-ai/glm-5.3-flash"];
const pass = {};
for (const [route, row] of Object.entries(table)) {
  pass[route] = [];
  row.reliable = row.errors <= 2 && row.rl <= 0.25 * row.n && row.median <= 3000;
  if (!row.reliable) continue;
  for (const task of Object.keys(AUTO)) {
    const need = task === "retitle" ? 3 : 5;
    if (row[task].good >= need && row[task].good >= ref[task].good - 1) pass[route].push(task);
  }
  for (const task of JUDGED) {
    const t = row[task];
    const base = task === "distill" ? refDistill[task] : ref[task];
    if (t.mean != null && t.judged === t.n && t.errors <= (task === "distill" ? 0 : 1) && t.mean >= Math.max(3.0, Math.min(base.mean, 3.8) - 0.3) && t.min >= 2) pass[route].push(task);
  }
}
const tasks = [...Object.keys(AUTO), ...JUDGED];
console.log(["model", "med ms", "err", "429", ...tasks].join(" | "));
for (const [route, row] of Object.entries(table)) {
  console.log([short(route), row.median, row.errors, row.rl, ...tasks.map((t) => (AUTO[t] ? `${row[t].good}/${row[t].n}` : row[t].mean == null ? "-" : `${row[t].mean.toFixed(1)}${row[t].min < 2 ? "!" : ""}`))].join(" | "));
}
console.log("\nPASSES:");
for (const [route, p] of Object.entries(pass)) console.log(short(route).padEnd(40), table[route].reliable ? "" : "UNRELIABLE", p.length, p.join(","));
fs.writeFileSync(path.join(dir, "table.json"), JSON.stringify({ table, pass }, null, 1));
