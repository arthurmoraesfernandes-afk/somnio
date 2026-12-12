// node scripts/helper-bench/run.cjs <route>  — runs every helper task on one route with Somnio's real
// code and prompts, writing helper-bench-out/<route>.json. See docs/helper-models-benchmark.md.
// Routes: "openrouter:<id>" (OPENROUTER_API_KEY), "claude:haiku" (signed-in Claude Code), "gemini:<model>".
// Node's fetch needs NODE_USE_ENV_PROXY=1 behind a proxy.
const fs = require("fs");
const path = require("path");
const os = require("os");

const root = path.join(__dirname, "../..");
const outDir = path.join(root, "helper-bench-out");
fs.mkdirSync(outDir, { recursive: true });
const libFile = path.join(outDir, "lib.cjs");
require(require.resolve("esbuild", { paths: [root] })).buildSync({ entryPoints: [path.join(__dirname, "entry.ts")], bundle: true, platform: "node", format: "cjs", outfile: libFile, logLevel: "warning", alias: { "@somnio/protocol": path.join(root, "packages/protocol/src/index.ts") } });
const lib = require(libFile);
const C = require("./cases.cjs");

const route = process.argv[2];
if (!route) throw new Error("usage: node scripts/helper-bench/run.cjs <route>");

const env = { ...process.env };
// Work tags must measure the route's own model, never a Decisions/Jev classifier picked from a key.
if (!route.startsWith("gemini:")) for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "TYPESAFE_API_KEY"]) delete env[k];
// Cloud sessions: sign Claude Code in from the token and keep it off the user's own config.
if (route.startsWith("claude:") && process.env.SOMNIO_CLAUDE_OAUTH_TOKEN) {
  env.CLAUDE_CODE_OAUTH_TOKEN = process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;
  env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cc-"));
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_API_KEY;
}

let rateLimited = 0;
// Per-call cost: ask OpenRouter for usage on every request and add its usage.cost and tokens to the
// job that made it (helpers retry with reasoning on, so one job can be several requests).
const { AsyncLocalStorage } = require("async_hooks");
const meter = new AsyncLocalStorage();
const fetcher = async (url, init) => {
  const openrouter = String(url).startsWith("https://openrouter.ai/");
  if (!openrouter && !route.startsWith("gemini:")) throw new Error(`bench: refusing ${String(url).split("?")[0]}`);
  if (openrouter && init?.body) init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), usage: { include: true } }) };
  for (let i = 0; ; i++) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
    const m = meter.getStore();
    if (m) m.requests++;
    if (res.status === 429 && m) m.rl++;
    if (openrouter && m && res.ok) {
      const u = (await res.clone().json().catch(() => null))?.usage;
      if (u) { m.costUsd += Number(u.cost) || 0; m.inTokens += u.prompt_tokens || 0; m.outTokens += u.completion_tokens || 0; }
    }
    if (res.status === 429 && i < 5) {
      rateLimited++;
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
      continue;
    }
    return res;
  }
};

const settings = { enabled: true, llm: route, preferPlan: false, classifier: "llm" };
const h = new lib.Helpers(() => settings, () => env, fetcher);

async function timed(task, caseId, fn) {
  const t0 = Date.now();
  const m = { requests: 0, rl: 0, costUsd: 0, inTokens: 0, outTokens: 0 };
  return meter.run(m, async () => {
    try {
      const out = await fn();
      return { task, caseId, out, ms: Date.now() - t0, ...m };
    } catch (e) {
      return { task, caseId, error: String(e.message || e).slice(0, 300), ms: Date.now() - t0, ...m };
    }
  });
}

(async () => {
  const jobs = [];
  C.prompts.forEach((p, i) => {
    jobs.push(() => timed("title", i, () => h.title(p.text)));
    jobs.push(() => timed("titleCodex", i, async () => { settings.titleStyle = "codex"; try { return await h.title(p.text); } finally { delete settings.titleStyle; } }));
    jobs.push(() => timed("topic", i, async () => (await h.classify(h.prompt("topic"), p.text, lib.TOPICS)).choice));
  });
  C.retitleCases.forEach((c, i) => jobs.push(() => timed("retitle", i, () => lib.auto.retitle(h, c.prompt))));
  C.conversations.forEach((c, i) => {
    jobs.push(() => timed("recap", i, () => lib.auto.recap(h, c.items)));
    jobs.push(() => timed("suggestion", i, () => lib.auto.suggestion(h, c.items)));
    jobs.push(() => timed("status", i, () => lib.auto.turnState(h, c.items, { state: "working", detail: "" })));
  });
  C.toolBatches.forEach((b, i) => jobs.push(() => timed("toolLabels", i, () => h.toolSummary(b))));
  C.progressCases.forEach((c, i) => jobs.push(() => timed("progress", i, () => lib.auto.progress(h, c.items, c.task, undefined))));
  C.prCases.forEach((c, i) => {
    jobs.push(() => timed("commit", i, () => lib.auto.prTexts(h, c.files, c.conversation, "commit")));
    jobs.push(() => timed("prTexts", i, () => lib.auto.prTexts(h, c.files, c.conversation, "prTexts")));
  });
  C.branchCases.forEach((b, i) => jobs.push(() => timed("branch", i, () => lib.auto.branchName(h, b))));
  // Passive Memory distill, through memory.ts's own call path.
  const m = /^(openrouter|claude|codex|gemini):(.+)$/.exec(route);
  const memRoute = m ? { via: m[1], model: m[2] === "haiku" ? "claude-haiku-5-5" : m[2] } : { via: "openrouter", model: route };
  C.distillCases.forEach((c, i) =>
    jobs.push(() =>
      timed("distill", i, async () => {
        const r = await lib.callModel(memRoute, lib.distillPrompt("C:\\Users\\Victor\\Somnio", c.text, Date.parse("2026-12-07")), { maxTokens: 1500 }, env, fetcher);
        const j = lib.parseJsonReply(r.text);
        if (!j || !Array.isArray(j.memories)) throw new Error(`bad JSON: ${r.text.slice(0, 200)}`);
        return { memories: j.memories, costUsd: r.costUsd };
      })
    )
  );

  const conc = Number(process.env.CONC || 3);
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: conc }, async () => { while (next < jobs.length) results.push(await jobs[next++]()); }));
  const file = path.join(outDir, route.replace(/[^a-z0-9.-]+/gi, "_") + ".json");
  fs.writeFileSync(file, JSON.stringify({ route, rateLimited, results }, null, 1));
  const errs = results.filter((r) => r.error).length;
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const cost = results.reduce((a, r) => a + (r.costUsd || 0), 0);
  console.log(`${route}: ${results.length} calls, ${errs} errors, 429 retries ${rateLimited}, median ${ms[ms.length >> 1]} ms, p90 ${ms[Math.floor(ms.length * 0.9)]} ms, cost $${cost.toFixed(5)}`);
})();
