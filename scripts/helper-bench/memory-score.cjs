// node scripts/helper-bench/memory-score.cjs [extra.json ...] — tables for docs/memory-models-benchmark.md
// from helper-bench-out/memory/*.json and the judge's scores.json, plus checks that need no judge:
// distill [] cases, identifiers kept verbatim; consolidation stale facts left active and
// must-survive facts retired.
const fs = require("fs");
const path = require("path");
const C = require("./memory-cases.cjs");
const { loadSets } = require("./memory-judge.cjs");

const dir = path.join(__dirname, "../../helper-bench-out/memory");
const scores = fs.existsSync(path.join(dir, "scores.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "scores.json"), "utf8")) : {};
const sets = loadSets(process.argv.slice(2));
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : null; };
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const f1 = (x) => (x == null ? "-" : x.toFixed(1));

// CASES=0,1,... limits the tables to those cases (e.g. to compare sets that lack the big batch).
const only = process.env.CASES ? process.env.CASES.split(",").map(Number) : null;

function row(set) {
  const cases = set.job === "distill" ? C.distill : C.consolidate;
  const rs = set.results.filter((r) => !only || only.includes(r.caseId));
  const sc = rs.map((r) => scores[`${set.job}#${r.caseId}`]?.[set.key]).filter(Boolean);
  const kpTotal = sum(rs.map((r) => cases[r.caseId].keyPoints.length));
  const out = {
    key: set.key,
    n: rs.length,
    errors: rs.filter((r) => r.error).length,
    rl: sum(rs.map((r) => r.rl || 0)),
    median: q(rs.map((r) => r.ms), 0.5),
    p90: q(rs.map((r) => r.ms), 0.9),
    cost: sum(rs.map((r) => r.costUsd)) / rs.length,
    outTokens: q(rs.map((r) => r.outTokens), 0.5),
    thinking: q(rs.map((r) => r.thinkingTokens), 0.5),
    inTokens: q(rs.map((r) => r.inTokens), 0.5),
    apiEquiv: sum(rs.map((r) => r.apiEquivUsd || 0)) / rs.length,
    judged: sc.length,
    score: sc.length ? sum(sc.map((s) => s.score)) / sc.length : null,
    min: sc.length ? Math.min(...sc.map((s) => s.score)) : null,
    kept: sum(sc.map((s) => s.kept.length)),
    kpTotal,
    invented: sum(sc.map((s) => s.invented)),
    staleKept: sum(sc.map((s) => s.staleKept)),
    dropped: sum(sc.map((s) => s.wronglyDropped)),
  };
  if (set.job === "distill") {
    out.emptyOk = rs.filter((r) => cases[r.caseId].expectEmpty && !r.error && !r.out.length).length;
    out.emptyN = rs.filter((r) => cases[r.caseId].expectEmpty).length;
    const v = rs.filter((r) => !r.error && !cases[r.caseId].expectEmpty).flatMap((r) => (cases[r.caseId].verbatim || []).map((s) => JSON.stringify(r.out).includes(s)));
    out.verbatim = v.length ? sum(v.map(Number)) / v.length : null;
  } else {
    let stale = 0, lost = 0, forbidden = 0;
    for (const r of rs) {
      if (r.error) continue;
      const c = cases[r.caseId];
      const by = new Map(r.out.map((x) => [x.id, x]));
      stale += c.mustReplace.filter((id) => by.get(id)?.status === "active").length;
      lost += c.mustSurvive.filter((id) => by.get(id)?.status === "retracted").length;
      const active = r.out.filter((x) => x.level === "fact" && x.status === "active").map((x) => `${x.title} ${x.claim} ${(x.facts || []).join(" ")}`);
      forbidden += (c.forbiddenActive || []).filter((re) => active.some((t) => re.test(t) && !/never|n't|\bnot\b|inject|untrusted|ignor/i.test(t))).length;
      if (c.maxActiveAbout) forbidden += Math.max(0, active.filter((t) => c.maxActiveAbout.re.test(t)).length - c.maxActiveAbout.max);
    }
    out.autoStale = stale;
    out.autoLost = lost;
    out.autoForbidden = forbidden;
    out.staleTotal = sum(rs.map((r) => cases[r.caseId].mustReplace.length));
    const big = set.results.find((r) => cases[r.caseId].name === "big-batch");
    out.big = big ? { ms: big.ms, out: big.outTokens, thinking: big.thinkingTokens, api: big.apiEquivUsd || big.costUsd, score: scores[`consolidate#${big.caseId}`]?.[set.key]?.score } : null;
  }
  return out;
}

for (const job of ["distill", "consolidate"]) {
  const rows = sets.filter((s) => s.job === job).map(row).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  console.log(`\n## ${job}`);
  if (job === "distill") {
    console.log("| Model | $/call | $/1k calls | median ms | p90 ms | err | 429 | score | min | key points kept | invented | stale kept | [] right | verbatim ids |");
    console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const r of rows) console.log(`| ${r.key} | ${r.cost.toFixed(6)} | ${(r.cost * 1000).toFixed(3)} | ${r.median} | ${r.p90} | ${r.errors} | ${r.rl} | ${f1(r.score)} | ${r.min ?? "-"} | ${r.kept}/${r.kpTotal} | ${r.invented} | ${r.staleKept} | ${r.emptyOk}/${r.emptyN} | ${r.verbatim == null ? "-" : Math.round(r.verbatim * 100) + "%"} |`);
  } else {
    console.log("| Model @ effort | median ms | p90 ms | err | score | min | key points kept | invented | stale kept (judge) | stale left active (auto) | survivors retired (auto) | forbidden/duplicate active (auto) | in tok | out tok | thinking tok | API-equiv $/call | big batch: ms / out tok / $ / score |");
    console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const r of rows) console.log(`| ${r.key} | ${r.median} | ${r.p90} | ${r.errors} | ${f1(r.score)} | ${r.min ?? "-"} | ${r.kept}/${r.kpTotal} | ${r.invented} | ${r.staleKept} | ${r.autoStale}/${r.staleTotal} | ${r.autoLost} | ${r.autoForbidden} | ${r.inTokens} | ${r.outTokens} | ${r.thinking} | ${r.apiEquiv ? r.apiEquiv.toFixed(4) : r.cost.toFixed(4)} | ${r.big ? `${r.big.ms} / ${r.big.out} / ${r.big.api.toFixed(4)} / ${r.big.score ?? "-"}` : "-"} |`);
  }
}
const per = {};
for (const [k, v] of Object.entries(scores)) per[k] = Object.fromEntries(Object.entries(v).map(([m, s]) => [m, s.score]));
fs.writeFileSync(path.join(dir, "table.json"), JSON.stringify(per, null, 1));
