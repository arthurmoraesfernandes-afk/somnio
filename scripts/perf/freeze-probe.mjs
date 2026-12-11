// Headless freeze measurement on the user's machine: runs a Somnio server bundle against a COPY of
// the data dir (vendor homes linked read-through), replays what the UI asks at start and on the
// Settings pages, and logs every event-loop stall over 50 ms plus each process spawn's blocking time.
// usage (after `npm run build -w @somnio/server`): node scripts/perf/freeze-probe.mjs packages/server/dist/index.mjs <label> [serialModels=0|1] [seconds=80]
// Report: report-<label>.txt beside this script. Starts (but sends nothing to) Claude/Grok/Kimi/Antigravity sessions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const [bundle, label, serial = "0", secs = "80"] = process.argv.slice(2);
const out = path.join(path.dirname(process.argv[1]), `report-${label}.txt`);
const lines = [];
const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);
const log = (m) => { const l = `[${ms()}ms] ${m}`; lines.push(l); console.log(l); };

// Spawn blocking time (CreateProcess runs on the event loop thread).
const cp = require("node:child_process");
let spawnBlocked = 0, spawns = 0;
for (const k of ["spawn", "execFile"]) {
  const orig = cp[k];
  cp[k] = function (...a) { const s = performance.now(); const r = orig.apply(this, a); const d = performance.now() - s; spawnBlocked += d; spawns++; log(`SPAWN ${d.toFixed(0)}ms ${path.basename(String(a[0]))} ${Array.isArray(a[1]) ? a[1].slice(0, 2).join(" ").slice(0, 40) : ""}`); return r; };
}
require("node:module").syncBuiltinESMExports();

// Stall monitor.
let last = performance.now(), stalled = 0, worst = 0;
const stalls = [];
setInterval(() => { const n = performance.now(); const d = n - last - 10; if (d > 50) { stalls.push(d); stalled += d; worst = Math.max(worst, d); log(`STALL ${Math.round(d)}ms`); } last = n; }, 10);

// A copy of the data dir: config + history cache; vendor homes linked.
const real = path.join(os.homedir(), ".somnio");
const data = path.join(os.tmpdir(), `somnio-perf-${label}-${Date.now()}`);
fs.mkdirSync(data, { recursive: true });
const cfg = JSON.parse(fs.readFileSync(path.join(real, "config.json"), "utf8"));
cfg.settings = { ...(cfg.settings ?? {}), helpers: { ...(cfg.settings?.helpers ?? {}), enabled: false }, memory: { ...(cfg.settings?.memory ?? {}), enabled: false } };
fs.writeFileSync(path.join(data, "config.json"), JSON.stringify(cfg));
// PERF_STATE: a folder whose caches a run starts from and leaves its own in (a second launch).
const state = process.env.PERF_STATE;
if (state && fs.existsSync(path.join(state, "models-cache.json"))) fs.copyFileSync(path.join(state, "models-cache.json"), path.join(data, "models-cache.json"));
if (state && fs.existsSync(path.join(state, "history-cache.json"))) fs.copyFileSync(path.join(state, "history-cache.json"), path.join(data, "history-cache.json"));
else if (fs.existsSync(path.join(real, "history-cache.json"))) fs.copyFileSync(path.join(real, "history-cache.json"), path.join(data, "history-cache.json"));
if (fs.existsSync(path.join(real, "homes"))) fs.symlinkSync(path.join(real, "homes"), path.join(data, "homes"), "junction");
log(`data copy ready (${(fs.statSync(path.join(data, "history-cache.json"), { throwIfNoEntry: false })?.size ?? 0) / 1e6} MB cache)`);

const { startServer } = await import(new URL(`file:///${path.resolve(bundle).replace(/\\/g, "/")}`).href);
const s = await startServer({ port: 0, host: "127.0.0.1", token: "perf", dataDir: data });
log(`server up ${s.url}`);

const ws = new WebSocket(`${s.url.replace("http", "ws")}/ws?token=perf`);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const call = (method, params) => new Promise((r) => { const i = ++id; const st = performance.now(); pending.set(i, (m) => { log(`RPC ${method}${params?.id ? ` ${params.id}` : ""} ${Math.round(performance.now() - st)}ms${m.error ? " ERR" : ""}`); r(m.result); }); ws.send(JSON.stringify({ id: i, method, params })); });

// What the UI asks on a cold start.
const [, agents] = await Promise.all([call("server.info"), call("agents.list"), call("settings.get"), call("profile.homes")]);
const probes = await Promise.all([call("sessions.page", { subagents: false, all: false, limit: 40 }), call("home.get"), ...agents.map((a) => call("agents.probe", { id: a.id }))]);
const installed = agents.filter((a, i) => probes[i + 2]?.ok);
log(`installed: ${installed.map((a) => a.id).join(",")}`);
const cwd = os.homedir();
const first = installed[0];
const models = [call("agents.defaults", { id: first.id, cwd })];
if (serial === "1") { models.push(call("agents.models", { id: first.id, cwd })); let q = Promise.resolve(); for (const a of installed.slice(1)) { q = q.then(() => call("agents.models", { id: a.id, cwd })); models.push(q); } }
else for (const a of installed) models.push(call("agents.models", { id: a.id, cwd }));
await Promise.all(models);
log("startup calls done");
const startStall = stalled, startWorst = worst, startSpawn = spawnBlocked;

// Settings pages, one after another.
for (const a of agents) {
  const st = performance.now();
  await Promise.all([call("agents.probe", { id: a.id }), call("agents.models", { id: a.id }), call("vendorSettings.get", { id: a.id }).catch(() => undefined)]);
  log(`settings page ${a.id} ${Math.round(performance.now() - st)}ms`);
}
const setStall = stalled - startStall;
// Starting sessions (no prompt is sent): the driver launches its CLI.
const before = stalled;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-perf-cwd-"));
for (const a of installed.filter((x) => ["claude", "grok", "kimi", "antigravity"].includes(x.id))) {
  const st = stalled;
  const sum = await call("sessions.create", { agentId: a.id, cwd: scratch });
  await new Promise((r) => setTimeout(r, 8000));
  if (sum?.id) await call("sessions.close", { id: sum.id });
  log(`session start ${a.id}: blocked ${Math.round(stalled - st)}ms`);
}
const sessStall = stalled - before;
await new Promise((r) => setTimeout(r, Math.max(0, Number(secs) * 1000 - ms())));
lines.push("", `SUMMARY ${label}: startup blocked ${Math.round(startStall)}ms (worst ${Math.round(startWorst)}ms, spawns ${Math.round(startSpawn)}ms); settings walk blocked ${Math.round(setStall)}ms; session starts blocked ${Math.round(sessStall)}ms; whole run blocked ${Math.round(stalled)}ms in ${stalls.length} stalls, worst ${Math.round(worst)}ms; ${spawns} spawns blocking ${Math.round(spawnBlocked)}ms`);
console.log(lines.at(-1));
fs.writeFileSync(out, lines.join("\n"));
await s.close().catch(() => undefined);
// Only the copied files go (the copied config holds keys); the homes link is left alone.
if (state) {
  fs.mkdirSync(state, { recursive: true });
  for (const f of ["history-cache.json", "models-cache.json"]) if (fs.existsSync(path.join(data, f))) fs.copyFileSync(path.join(data, f), path.join(state, f));
}
for (const f of ["config.json", "history-cache.json", "models-cache.json"]) fs.rmSync(path.join(data, f), { force: true });
process.exit(0);
