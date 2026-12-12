// node scripts/helper-bench/codex-consolidate.cjs [model:effort ...]
// Passive Memory's consolidate cases (memory-cases.cjs) through `codex exec` on the signed-in Codex
// plan. Default runs: gpt-6.1-terra at every effort Codex lists for it (`codex debug models`, CLI
// 0.177: low medium high xhigh max ultra) and gpt-6.2-sol at low and medium, each passed as
// `-c model_reasoning_effort=<level>`. Uses Somnio's real consolidate prompt, call and apply() via
// memory-run.cjs; codex runs ephemeral, read-only, with --ignore-user-config (auth still comes from
// CODEX_HOME). No other model, no other network. Works on Windows (cross-spawn runs codex.cmd).
// Writes helper-bench-out/memory/codex-consolidate.json: one set per effort with every case's reply
// (raw), resulting records, latency and Codex's token counts. memory-judge.cjs picks it up with the
// other sets, or pass its path to the judge if it was made on another machine.
const fs = require("fs");
const path = require("path");
const { runJob, outDir } = require("./memory-run.cjs");

const DEFAULT = [...["low", "medium", "high", "xhigh", "max", "ultra"].map((e) => `gpt-6.1-terra:${e}`), "gpt-6.2-sol:low", "gpt-6.2-sol:medium"];
const runs = (process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT).map((x) => x.split(":"));
const file = path.join(outDir, "codex-consolidate.json");

(async () => {
  const sets = [];
  for (const [model, effort] of runs) {
    // One case at a time: a plan's rate limits, and latency measured without contention.
    // Each set's judge label is codex:<model>@<effort>.
    sets.push(await runJob("consolidate", `codex:${model}`, effort, { conc: Number(process.env.CONC || 1) }));
    fs.writeFileSync(file, JSON.stringify({ sets }, null, 1));
  }
  console.log(`wrote ${file}`);
})();
