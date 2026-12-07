// Turns the requests captured by context-probe.mjs into a per-agent comparison.
// Usage: node scripts/context-probe-report.mjs <dir>   (reads <dir>/captured.json, writes <dir>/report.md + <dir>/<agent>/*)
import fs from "node:fs";
import path from "node:path";

const tok = (s) => Math.round((typeof s === "string" ? s : JSON.stringify(s ?? "")).length / 4);
const text = (v) => (typeof v === "string" ? v : Array.isArray(v) ? v.map((p) => (typeof p === "string" ? p : p?.text ?? p?.content ?? "")).filter((x) => typeof x === "string").join("\n") : v?.text ?? "");

/** One request in a vendor-neutral shape: system text, tools [{name, size}], messages [{role, text}]. */
export function normalize(body) {
  if (!body || typeof body !== "object") return null;
  if (body.contents || body.systemInstruction || body.request?.contents) {
    const b = body.request ?? body;
    const tools = (b.tools ?? []).flatMap((t) => t.functionDeclarations ?? []).map((f) => ({ name: f.name, size: tok(f) }));
    return { format: "gemini", model: body.model ?? b.model, system: text(b.systemInstruction?.parts ?? []), tools, messages: (b.contents ?? []).map((c) => ({ role: c.role, text: text(c.parts ?? []) })) };
  }
  if (body.input !== undefined || body.instructions !== undefined) {
    // Codex sends its tools as an `additional_tools` input item (namespaces of functions) rather than `tools`.
    const flat = (list) => list.flatMap((t) => (t.type === "namespace" ? flat(t.tools ?? []).map((x) => ({ ...x, name: t.name === "functions" ? x.name : `${t.name}${x.name}` })) : [t]));
    const input = Array.isArray(body.input) ? body.input : [{ role: "user", content: body.input }];
    const all = [...(body.tools ?? []), ...input.filter((i) => i.type === "additional_tools").flatMap((i) => i.tools ?? [])];
    const tools = flat(all).map((t) => ({ name: t.name ?? t.type, size: tok(t) }));
    const msgs = input.filter((i) => i.type === "message" || (i.role && i.type !== "additional_tools")).map((i) => ({ role: i.role, text: text(i.content) }));
    // Grok sends its prompt as a system message, Codex as developer messages: both count as system text.
    const sys = [body.instructions ?? "", ...msgs.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.text)].filter(Boolean).join("\n\n");
    return { format: "responses", model: body.model, system: sys, tools, messages: msgs.filter((m) => m.role !== "system" && m.role !== "developer") };
  }
  if (Array.isArray(body.messages)) {
    const tools = (body.tools ?? []).map((t) => ({ name: t.function?.name ?? t.name, size: tok(t) }));
    const sys = body.system !== undefined ? text(body.system) : body.messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n\n");
    const msgs = body.messages.filter((m) => body.system !== undefined || m.role !== "system").map((m) => ({ role: m.role, text: text(m.content) }));
    return { format: body.system !== undefined ? "anthropic" : "chat", model: body.model, system: sys, tools, messages: msgs };
  }
  return null;
}

const MARKERS = ["AGENTS", "CLAUDE", "GEMINI"];
export function kindOf(name) {
  if (/^mcp__somnio__|^mcp_somnio_|^somnio[_:]/.test(name)) return "somnio";
  if (/^mcp__|__/.test(name)) return "mcp";
  return "native";
}

export function report(dir) {
  const captured = JSON.parse(fs.readFileSync(path.join(dir, "captured.json"), "utf8"));
  const runs = fs.existsSync(path.join(dir, "runs.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "runs.json"), "utf8")) : {};
  const byAgent = {};
  for (const r of captured) (byAgent[r.agent] ??= []).push(r);
  const rows = [];
  for (const [agent, reqs] of Object.entries(byAgent)) {
    const norm = reqs.map((r) => ({ r, n: normalize(r.body) })).filter((x) => x.n);
    if (!norm.length) continue;
    // The agent's main turn: the request carrying the most tools (ties: the longest).
    const main = norm.slice().sort((a, b) => b.n.tools.length - a.n.tools.length || JSON.stringify(b.r.body).length - JSON.stringify(a.r.body).length)[0];
    const n = main.n;
    const all = JSON.stringify(main.r.body);
    const kinds = { native: [], somnio: [], mcp: [] };
    for (const t of n.tools) kinds[kindOf(t.name)].push(t);
    const prompt = n.messages.findLast?.((m) => m.role === "user" && /pong/.test(m.text));
    const injected = n.messages.filter((m) => m !== prompt).map((m) => ({ role: m.role, tokens: tok(m.text), head: m.text.slice(0, 120).replace(/\s+/g, " ") }));
    const row = {
      agent, model: n.model, format: n.format, requests: reqs.length,
      systemTokens: tok(n.system), toolTokens: n.tools.reduce((a, t) => a + t.size, 0),
      native: kinds.native.length, somnio: kinds.somnio.length, mcp: kinds.mcp.length,
      files: MARKERS.filter((m) => all.includes(`PROBE-MARKER-${m}`)),
      somnioPrompt: /running inside the Somnio Desktop App/.test(all),
      totalTokens: tok(all), reportedContext: runs[agent]?.context?.used ?? null, status: runs[agent]?.status, reply: runs[agent]?.reply,
    };
    rows.push(row);
    const d = path.join(dir, agent);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "system.txt"), n.system);
    fs.writeFileSync(path.join(d, "tools.txt"), n.tools.map((t) => `${kindOf(t.name).padEnd(7)} ${String(t.size).padStart(6)}  ${t.name}`).join("\n") + "\n");
    fs.writeFileSync(path.join(d, "messages.txt"), n.messages.map((m) => `===== ${m.role} (${tok(m.text)} tok)\n${m.text}`).join("\n\n"));
    fs.writeFileSync(path.join(d, "request.json"), JSON.stringify(main.r.body, null, 1));
    fs.writeFileSync(path.join(d, "summary.json"), JSON.stringify({ ...row, injected, requestsSeen: norm.map((x) => ({ path: x.r.path, tools: x.n.tools.length, systemTokens: tok(x.n.system), messages: x.n.messages.length })) }, null, 1));
  }
  const head = "| agent | model | sys tok | tool tok | native | somnio | mcp | instruction files | Somnio prompt | total tok | reported |\n|---|---|---|---|---|---|---|---|---|---|---|";
  const md = [head, ...rows.map((r) => `| ${r.agent} | ${r.model} | ${r.systemTokens} | ${r.toolTokens} | ${r.native} | ${r.somnio} | ${r.mcp} | ${r.files.join(", ") || "none"} | ${r.somnioPrompt ? "yes" : "no"} | ${r.totalTokens} | ${r.reportedContext ?? ""} |`)].join("\n");
  fs.writeFileSync(path.join(dir, "report.md"), md + "\n");
  return { rows, md };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("context-probe-report.mjs")) {
  console.log(report(path.resolve(process.argv[2] ?? "context-probe-out")).md);
}
