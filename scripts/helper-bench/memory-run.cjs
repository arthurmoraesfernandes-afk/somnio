// node scripts/helper-bench/memory-run.cjs <distill|consolidate> <route> [effort]
// (also required by codex-consolidate.cjs, which calls runJob directly)
// Runs Passive Memory's distill or consolidate cases (memory-cases.cjs) through Somnio's real
// PassiveMemory: its prompts, route call, reply check, record mapping and (for consolidation) apply().
// Writes helper-bench-out/memory/<job>__<route>[__effort].json. See docs/memory-models-benchmark.md.
// Routes as in Settings > Memory: "openrouter:<id>" (OPENROUTER_API_KEY), "claude:<model>" (plan).
// effort (claude routes only) is passed as `claude -p --effort <level>`. NODE_USE_ENV_PROXY=1 behind a proxy.
const fs = require("fs");
const path = require("path");
const os = require("os");
// cross-spawn (a repo dependency, as in proc.ts) runs .cmd shims such as codex.cmd on Windows.
const spawn = require(require.resolve("cross-spawn", { paths: [path.join(__dirname, "../..")] }));
const { AsyncLocalStorage } = require("async_hooks");

const root = path.join(__dirname, "../..");
const outDir = path.join(root, "helper-bench-out", "memory");
fs.mkdirSync(outDir, { recursive: true });
const libFile = path.join(root, "helper-bench-out", "lib.cjs");
require(require.resolve("esbuild", { paths: [root] })).buildSync({ entryPoints: [path.join(__dirname, "entry.ts")], bundle: true, platform: "node", format: "cjs", outfile: libFile, logLevel: "warning", alias: { "@somnio/protocol": path.join(root, "packages/protocol/src/index.ts") } });
const lib = require(libFile);
const C = require("./memory-cases.cjs");

const NOW = Date.parse("2026-12-12T12:00:00Z");

function makeEnv(route) {
const env = { ...process.env };
// Never send a Gemini or Typesafe key anywhere, and let --effort decide the level.
for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "TYPESAFE_API_KEY", "CLAUDE_CODE_EFFORT_LEVEL"]) delete env[k];
if (route.startsWith("claude:") && process.env.SOMNIO_CLAUDE_OAUTH_TOKEN) {
  env.CLAUDE_CODE_OAUTH_TOKEN = process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
  env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cc-"));
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_API_KEY;
}
return env;
}

const meter = new AsyncLocalStorage();
const fetcher = async (url, init) => {
  if (!String(url).startsWith("https://openrouter.ai/")) throw new Error(`bench: refusing ${String(url).split("?")[0]}`);
  for (let i = 0; ; i++) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(240_000) });
    const m = meter.getStore();
    if (m) m.requests++;
    if (res.ok && m) {
      const j = await res.clone().json().catch(() => null);
      const u = j?.usage;
      if (u) { m.inTokens += u.prompt_tokens || 0; m.outTokens += u.completion_tokens || 0; }
      m.raw.push(String(j?.choices?.[0]?.message?.content ?? "") + (j?.choices?.[0]?.finish_reason ? ` [finish: ${j.choices[0].finish_reason}]` : ""));
    }
    if (res.status === 429) {
      if (m) m.rl++;
      if (i < 2) { await new Promise((r) => setTimeout(r, 5000 * (i + 1))); continue; }
    }
    return res;
  }
};

// The same `claude -p` / `codex exec` call memory.ts makes, plus the effort flag, keeping each CLI's
// own usage report: claude's JSON result, codex's --json events (whose last agent message is the reply).
const makeRun = (effort) => (command, args, input, e) =>
  new Promise((resolve, reject) => {
    if (command !== "claude" && command !== "codex") return reject(new Error(`bench: refusing ${command}`));
    const codex = command === "codex";
    // codex exec reads the prompt from "-" (stdin); flags go before it.
    const extra = codex ? ["--json", "--ignore-user-config", ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : [])] : effort ? ["--effort", effort] : [];
    const full = codex ? [...args.slice(0, -1), ...extra, args[args.length - 1]] : [...args, ...extra];
    const child = spawn(command, full, { env: e, cwd: os.tmpdir(), windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), 15 * 60_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (x) => (clearTimeout(timer), reject(x)));
    child.on("close", (code) => {
      clearTimeout(timer);
      const m = meter.getStore();
      let reply = out;
      if (m) m.requests++;
      if (codex) {
        let text;
        for (const line of out.split(/\r?\n/)) {
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          const item = ev.item || ev.msg || {};
          if ((item.type === "agent_message" || item.item_type === "agent_message" || item.type === "assistant_message") && typeof (item.text ?? item.message) === "string") text = item.text ?? item.message;
          const u = ev.usage || (ev.type === "token_count" ? ev.info?.total_token_usage : undefined);
          if (u && m) {
            m.inTokens = u.input_tokens || m.inTokens;
            m.outTokens = u.output_tokens || m.outTokens;
            m.thinkingTokens = u.reasoning_output_tokens || m.thinkingTokens;
          }
        }
        if (text != null) reply = text;
      } else {
        try {
          const j = JSON.parse(out);
          const u = j.usage || {};
          if (m) {
            m.inTokens += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
            m.outTokens += u.output_tokens || 0;
            m.thinkingTokens += u.output_tokens_details?.thinking_tokens || 0;
            m.apiEquivUsd += j.total_cost_usd || 0;
          }
          if (m && typeof j.result === "string") m.raw.push(j.result);
        } catch {}
      }
      if (m && codex) m.raw.push(reply);
      if (code === 0) resolve(reply);
      else reject(new Error(err.trim().split(/\r?\n/).slice(-3).join("\n") || out.slice(0, 300) || `${command} exited with ${code}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });

const pick = (r) => ({ id: r.id, level: r.level, status: r.status, kind: r.kind, title: r.title, claim: r.claim, why: r.why, howToApply: r.howToApply, facts: r.facts, files: r.files, confidence: r.confidence, sources: r.sources, supersededBy: r.supersededBy, reason: r.reason, consolidated: r.level === "observation" ? !!r.consolidatedAt : undefined });

async function one(job, route, env, run, c, i) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-bench-"));
  const settings = { enabled: true, distill: route, consolidate: route, weeklyBudgetUsd: 1000 };
  const pm = new lib.PassiveMemory(dataDir, { settings: () => settings, env: () => env, fetch: fetcher, run, now: () => NOW });
  const m = { requests: 0, rl: 0, inTokens: 0, outTokens: 0, thinkingTokens: 0, apiEquivUsd: 0, raw: [] };
  const t0 = Date.now();
  let error;
  let applied;
  await meter.run(m, async () => {
    try {
      if (job === "distill") {
        await pm.distill({ sessionId: `bench-${i}`, project: C.FOLDER, agentId: "claude", buffer: c.text, turns: 1, due: 0, attempts: 0 });
        if (pm.state.lastError) error = pm.state.lastError.text;
      } else {
        pm.store.put(...c.facts, ...c.observations);
        applied = await pm.consolidateFolder(C.FOLDER);
      }
    } catch (e) {
      error = String(e.message || e).slice(0, 400);
    }
  });
  const ms = Date.now() - t0;
  const calls = pm.state.calls.map((x) => ({ ok: x.ok, ms: x.ms, costUsd: x.costUsd }));
  const records = [...pm.store.records.values()].map(pick);
  pm.stop();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  const out = job === "distill" ? records.filter((r) => r.level === "observation") : records;
  return { caseId: i, name: c.name, ms, calls, costUsd: calls.reduce((a, x) => a + x.costUsd, 0), error, applied, out, ...m };
}

/** Runs one job's cases on one route (and effort) and returns { job, route, effort, results }. */
async function runJob(job, route, effort, opts = {}) {
  const env = makeEnv(route);
  const run = makeRun(effort);
  const cases = job === "distill" ? C.distill : C.consolidate;
  const only = opts.only ?? null;
  const prev = opts.prev ?? [];
  const todo = cases.map((c, i) => [c, i]).filter(([, i]) => !only || only.includes(i));
  const results = prev.filter((r) => !todo.some(([, i]) => i === r.caseId));
  const conc = opts.conc ?? Number(process.env.CONC || 3);
  let next = 0;
  await Promise.all(Array.from({ length: conc }, async () => { while (next < todo.length) { const [c, i] = todo[next++]; results.push(await one(job, route, env, run, c, i)); } }));
  results.sort((a, b) => a.caseId - b.caseId);
  const set = { job, route, effort: effort || null, results };
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const errs = results.filter((r) => r.error).length;
  const cost = results.reduce((a, r) => a + r.costUsd, 0);
  console.log(`${job} ${route}${effort ? ` @${effort}` : ""}: ${results.length} cases, ${errs} errors, 429s ${results.reduce((a, r) => a + r.rl, 0)}, median ${ms[ms.length >> 1]} ms, p90 ${ms[Math.floor(ms.length * 0.9)]} ms, cost $${cost.toFixed(5)}, out tokens ${results.reduce((a, r) => a + r.outTokens, 0)}`);
  for (const r of results) if (r.error) console.log(`  #${r.caseId} ${r.name}: ${r.error.slice(0, 160)}`);
  return set;
}

module.exports = { runJob, outDir };

if (require.main === module)
  (async () => {
    const [job, route, effort] = process.argv.slice(2);
    if (!["distill", "consolidate"].includes(job) || !route) throw new Error("usage: memory-run.cjs <distill|consolidate> <route> [effort]");
    const only = process.env.CASES ? process.env.CASES.split(",").map(Number) : null;
    const file = path.join(outDir, `${job}__${route.replace(/[^a-z0-9.-]+/gi, "_")}${effort ? `__${effort}` : ""}.json`);
    const prev = only && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).results : [];
    const set = await runJob(job, route, effort, { only, prev });
    fs.writeFileSync(file, JSON.stringify(set, null, 1));
  })();
