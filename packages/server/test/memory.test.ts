import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { MemoryRecord, MemorySettings, SessionSummary, TranscriptItem } from "@somnio/protocol";

import type { Fetch } from "../src/helper-models.js";
import { callModel, DISTILL_FREE, DISTILL_REMOTE, excerpt, folderKey, memoryRoutes, routeLabel, MemoryStore, MemoryTools, parseJsonReply, PassiveMemory, redact } from "../src/memory.js";
import { frontMatter, importMemctl, noteToRecord } from "../src/memory-import.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-memory-"));
const ENV = { OPENROUTER_API_KEY: "x", PATH: "" };

/** A fake OpenRouter: answers with whatever `reply` returns for the prompt, and a price. */
function fakeOpenRouter(reply: (prompt: string, model: string) => unknown, cost = 0.001) {
  const calls: { model: string; prompt: string }[] = [];
  const fetcher: Fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const prompt = body.messages[0].content as string;
    calls.push({ model: body.model, prompt });
    const content = JSON.stringify(reply(prompt, body.model));
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }], usage: { cost, prompt_tokens: 100, completion_tokens: 20 } }) };
  };
  return { fetcher, calls };
}

const summary = (p: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id: "s1", agentId: "claude", title: "t", cwd: "/work/app", status: "idle", live: true, origin: "somnio", kind: "top", createdAt: 0, updatedAt: 0, ...p }) as SessionSummary;

const turn = (n: number, text = "decided to use pnpm"): TranscriptItem[] => [
  { type: "user", id: `u${n}`, text: `prompt ${n}: ${text}` },
  { type: "tool", id: `t${n}`, name: "Edit", title: "Edit package.json", kind: "edit", status: "done", diff: [{ path: "package.json", newText: "{}" }] },
  { type: "assistant", id: `a${n}`, text: `Done ${n}.` },
];

function engine(settings: MemorySettings, fetcher: Fetch, now = { t: 1_800_000_000_000 }) {
  const dir = tmp();
  // Most tests count calls on one paid route; the free distiller has its own test.
  const s = { free: false, ...settings };
  const mem = new PassiveMemory(dir, { settings: () => s, env: () => ENV, fetch: fetcher, now: () => now.t });
  return { mem, dir, s, now };
}

let mems: PassiveMemory[] = [];
afterEach(() => {
  for (const m of mems) m.stop();
  mems = [];
});

describe("passive memory: pieces", () => {
  it("redacts credentials", () => {
    const out = redact("key sk-or-v1-abcdefghijklmnopqrstuv and ghp_abcdefghijklmnopqrstuvwxyz123 Bearer abcdefghijklmnopqrstuvwxyz.123 api_key=supersecretvalue");
    expect(out).not.toMatch(/abcdefghijklmnop|supersecret/);
    expect(out).toContain("Bearer [REDACTED]");
    expect(out).toContain("api_key=[REDACTED]");
    const more = redact("DATABASE_URL=postgres://admin:hunter2pass@db/x DB_PASSWORD=letmein99 my value LONGSECRETVALUE1", ["LONGSECRETVALUE1"]);
    expect(more).not.toMatch(/hunter2|letmein|LONGSECRET/);
  });

  it("excerpts a turn: prompt, reply, tools and changed files; skips subagent internals", () => {
    const items: TranscriptItem[] = [
      ...turn(1),
      { type: "tool", id: "x", name: "Bash", title: "npm test", status: "error", output: "line1\nFAIL foo.test.ts" },
      { type: "assistant", id: "sub", text: "inside a subagent", parentToolId: "t1" },
    ];
    const ex = excerpt(items);
    expect(ex.turns).toBe(1);
    expect(ex.hasReply).toBe(true);
    expect(ex.text).toContain("USER: prompt 1");
    expect(ex.text).toContain("[files changed: package.json]");
    expect(ex.text).toContain("FAIL foo.test.ts");
    expect(ex.text).not.toContain("inside a subagent");
  });

  it("reads JSON out of fenced or chatty replies", () => {
    expect(parseJsonReply('Sure!\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonReply('<think>hmm {"no":0}</think> {"memories":[]}')).toEqual({ memories: [] });
    expect(parseJsonReply("nothing")).toBeNull();
  });

  it("picks routes: off-machine first under budget, local only past it", () => {
    expect(memoryRoutes("distill", undefined, ENV, false).map(routeLabel)).toEqual([`openrouter:${DISTILL_FREE.join(",")}`, `openrouter:${DISTILL_REMOTE}`]);
    // Free models cost nothing, so they keep distilling past the budget.
    expect(memoryRoutes("distill", undefined, ENV, true).map(routeLabel)).toEqual([`openrouter:${DISTILL_FREE.join(",")}`]);
    expect(memoryRoutes("distill", undefined, ENV, true, false)).toEqual([]);
    expect(memoryRoutes("distill", undefined, ENV, false, false).map(routeLabel)).toEqual([`openrouter:${DISTILL_REMOTE}`]);
    expect(memoryRoutes("distill", "codex:gpt-6-luna", ENV, true)).toEqual([{ via: "codex", model: "gpt-6-luna" }]);
    expect(memoryRoutes("consolidate", "openai/gpt-6.1-terra", ENV, false)).toEqual([{ via: "openrouter", model: "openai/gpt-6.1-terra" }]);
    expect(folderKey("C:\\Users\\Me\\App\\")).toBe("c:/users/me/app");
  });

  it("distills with reasoning off first, and retries minimal when a model answers empty", async () => {
    const bodies: any[] = [];
    const fetcher: Fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const content = body.reasoning.effort === "none" ? "" : '{"memories":[]}';
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }], usage: { cost: 0 } }) };
    };
    const res = await callModel({ via: "openrouter", model: DISTILL_FREE.join(",") }, "p", { maxTokens: 100 }, ENV, fetcher);
    expect(res.text).toBe('{"memories":[]}');
    expect(bodies.map((b) => b.reasoning.effort)).toEqual(["none", "minimal"]);
    expect(bodies[0].model ?? bodies[0].models).toEqual(DISTILL_FREE.length > 1 ? DISTILL_FREE : DISTILL_FREE[0]);
    await callModel({ via: "openrouter", model: "a/x:free, b/y:free" }, "p", { maxTokens: 100, thorough: true }, ENV, fetcher);
    expect(bodies[2]).toMatchObject({ models: ["a/x:free", "b/y:free"], reasoning: { effort: "medium" } });
  });

  it("keeps records on disk and compacts superseded lines", () => {
    const dir = tmp();
    const file = path.join(dir, "records.jsonl");
    const st = new MemoryStore(file);
    const rec = (id: string, title: string): MemoryRecord => ({ id, project: "/p", level: "fact", kind: "fact", title, claim: "c", confidence: 1, status: "active", createdAt: 1, updatedAt: 1 });
    st.put(rec("a", "pnpm workspaces"), rec("b", "vitest runner"));
    for (let i = 0; i < 600; i++) st.put(rec("a", `pnpm workspaces v${i}`));
    fs.appendFileSync(file, '{"id":"torn"');
    const again = new MemoryStore(file);
    expect(again.records.size).toBe(2);
    expect(again.get("a")!.title).toBe("pnpm workspaces v599");
    // Rewritten once the stale lines outgrew the live ones.
    expect(fs.readFileSync(file, "utf8").trim().split("\n").length).toBeLessThan(150);
    expect([...again.relevance("vitest").keys()]).toEqual(["b"]);
  });
});

describe("passive memory: engine", () => {
  it("buffers turns, distills after a quiet spell, meters the cost", async () => {
    const { fetcher, calls } = fakeOpenRouter(() => ({ memories: [{ kind: "decision", title: "Use pnpm", claim: "The project uses pnpm, not npm.", why: "workspace speed", how_to_apply: "Run pnpm install.", facts: ["pnpm 10"], files: ["package.json"], confidence: 0.9 }] }), 0.002);
    const { mem, now } = engine({ enabled: true, distill: "openrouter:z-ai/glm-5.3-flash" }, fetcher);
    mems.push(mem);
    const items = turn(1);
    mem.turnEnded(summary(), items);
    expect(mem.status().pending).toBe(1);
    // A second turn joins the same buffer; nothing is sent while the session is active.
    items.push(...turn(2, "and vitest"));
    mem.turnEnded(summary(), items);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.length).toBe(0);
    now.t += 3 * 60_000;
    mem.refresh();
    await waitFor(() => mem.status().observations === 1);
    expect(calls.length).toBe(1);
    expect(calls[0]!.model).toBe("z-ai/glm-5.3-flash");
    expect(calls[0]!.prompt).toContain("prompt 1");
    expect(calls[0]!.prompt).toContain("prompt 2: and vitest");
    const st = mem.status();
    expect(st.pending).toBe(0);
    expect(st.weekCostUsd).toBeCloseTo(0.002);
    // Captured turns aren't captured again.
    mem.turnEnded(summary(), items);
    expect(mem.status().pending).toBe(0);
  });

  it("starts a session it never saw at its current turn, and drops buffers of folders excluded meanwhile", async () => {
    const { fetcher, calls } = fakeOpenRouter(() => ({ memories: [] }));
    const { mem, s, now } = engine({ enabled: true }, fetcher);
    mems.push(mem);
    mem.turnEnded(summary(), [...turn(1, "OLD-BEFORE-OPT-IN"), ...turn(2, "fresh")]);
    s.exclude = ["/work/app"];
    now.t += 3 * 60_000;
    mem.refresh();
    await waitFor(() => mem.status().pending === 0);
    expect(calls.length).toBe(0);
    s.exclude = [];
    mem.turnEnded(summary({ id: "s9" }), [...turn(1, "OLD-BEFORE-OPT-IN"), ...turn(2, "fresh")]);
    now.t += 3 * 60_000;
    mem.refresh();
    await waitFor(() => calls.length === 1);
    expect(calls[0]!.prompt).toContain("fresh");
    expect(calls[0]!.prompt).not.toContain("OLD-BEFORE-OPT-IN");
  });

  it("falls back when a model answers JSON of the wrong shape", async () => {
    const { fetcher, calls } = fakeOpenRouter(() => ({ memories: [{}] }));
    const { mem, now } = engine({ enabled: true }, fetcher);
    mems.push(mem);
    mem.turnEnded(summary(), turn(1));
    now.t += 3 * 60_000;
    mem.refresh();
    await waitFor(() => mem.status().lastError);
    expect(calls.length).toBe(1);
    // The turn is kept for a retry, not dropped.
    expect(mem.status().pending).toBe(1);
  });

  it("skips subagents, side chats, excluded folders and turns without a reply", () => {
    const { fetcher } = fakeOpenRouter(() => ({ memories: [] }));
    const { mem } = engine({ enabled: true, exclude: ["/work/secret"] }, fetcher);
    mems.push(mem);
    mem.turnEnded(summary({ kind: "subagent" }), turn(1));
    mem.turnEnded(summary({ id: "s2", side: true } as Partial<SessionSummary>), turn(1));
    mem.turnEnded(summary({ id: "s3", cwd: "/work/secret/sub" }), turn(1));
    mem.turnEnded(summary({ id: "s4" }), [{ type: "user", id: "u", text: "hi" }]);
    expect(mem.status().pending).toBe(0);
  });

  it("stops paying past the weekly budget", async () => {
    const { fetcher, calls } = fakeOpenRouter(() => ({ memories: [] }), 0.6);
    const { mem, now } = engine({ enabled: true, weeklyBudgetUsd: 1 }, fetcher);
    mems.push(mem);
    for (const id of ["a", "b", "c"]) {
      mem.turnEnded(summary({ id }), turn(1));
      now.t += 3 * 60_000;
      mem.refresh();
      await waitFor(() => !mem.status().busy && (mem.status().pending === 0 || mem.status().lastError));
    }
    // Two calls ($1.20) spend the budget; the third has no route (no local CLI here) and waits.
    expect(calls.length).toBe(2);
    expect(mem.status().distill).toEqual([]);
    expect(mem.status().lastError?.text).toMatch(/budget/);
  });

  it("consolidates: adds, updates and retires facts, citing only real sources", async () => {
    const { fetcher } = fakeOpenRouter(() => ({}));
    const { mem, now } = engine({ enabled: true }, fetcher);
    mems.push(mem);
    const base = { project: "/work/app", kind: "fact" as const, confidence: 0.9, status: "active" as const, createdAt: now.t, updatedAt: now.t };
    const old: MemoryRecord = { ...base, id: "f_old", level: "fact", title: "Tests use jest", claim: "jest" };
    const gone: MemoryRecord = { ...base, id: "f_gone", level: "fact", title: "Deploy via FTP", claim: "ftp" };
    const o1: MemoryRecord = { ...base, id: "o1", level: "observation", title: "Switched to vitest", claim: "vitest now", confidence: 0.7 };
    const o2: MemoryRecord = { ...base, id: "o2", level: "observation", title: "Deploys through CI", claim: "ci" };
    const o3: MemoryRecord = { ...base, id: "o3", level: "observation", title: "Uses pnpm", claim: "pnpm" };
    mem.store.put(old, gone, o1, o2, o3);
    const res = mem.apply("/work/app", [o1, o2, o3], [old, gone], {
      ops: [
        { op: "update", target: "f_old", kind: "fact", title: "Tests use vitest", claim: "vitest replaced jest", confidence: 0.95, sources: ["o1"] },
        { op: "retire", target: "f_gone", reason: "CI deploys now", sources: ["o2"] },
        { op: "add", kind: "fact", title: "Uses pnpm", claim: "pnpm", sources: ["o3", "made-up"] },
        { op: "add", title: "Invented", claim: "no sources", sources: ["nope"] },
        { op: "update", target: "f_unknown", title: "x", claim: "y", sources: ["o1"] },
      ],
    }, "test");
    expect(res).toEqual({ added: 1, updated: 1, retired: 1, marked: 3 });
    expect(mem.store.get("f_old")!.status).toBe("superseded");
    const next = mem.store.get(mem.store.get("f_old")!.supersededBy!)!;
    expect(next.title).toBe("Tests use vitest");
    // Never more confident than the weakest source.
    expect(next.confidence).toBe(0.7);
    expect(mem.store.get("f_gone")!.status).toBe("retracted");
    expect([...mem.store.records.values()].filter((r) => r.title === "Invented")).toEqual([]);
    expect(["o1", "o2", "o3"].every((id) => mem.store.get(id)!.consolidatedAt)).toBe(true);
  });

  it("doesn't bring back a memory forgotten during consolidation, and leaves uncited ones for later", () => {
    const { fetcher } = fakeOpenRouter(() => ({}));
    const { mem, now } = engine({ enabled: true }, fetcher);
    mems.push(mem);
    const base = { project: "/work/app", kind: "fact" as const, confidence: 0.9, status: "active" as const, createdAt: now.t, updatedAt: now.t, level: "observation" as const };
    const a: MemoryRecord = { ...base, id: "a", title: "A", claim: "a" };
    const b: MemoryRecord = { ...base, id: "b", title: "B", claim: "b" };
    const c: MemoryRecord = { ...base, id: "c", title: "C", claim: "c" };
    mem.store.put(a, b, c);
    mem.forget("a");
    const r = mem.apply("/work/app", [a, b, c], [], { ops: [{ op: "add", title: "From A", claim: "a", sources: ["a", "c"] }, { op: "add", title: "From B", claim: "b", sources: ["b"] }] }, "test");
    expect(r.added).toBe(1);
    expect(mem.store.get("a")!.status).toBe("retracted");
    expect(mem.store.get("b")!.consolidatedAt).toBeTruthy();
    expect(mem.store.get("c")!.consolidatedAt).toBeUndefined();
  });

  it("runs consolidation through the model once enough observations wait", async () => {
    let n = 0;
    const { fetcher, calls } = fakeOpenRouter((prompt) => {
      if (prompt.includes("memory distiller")) return { memories: [{ kind: "fact", title: `Fact ${++n}`, claim: `claim ${n}`, confidence: 0.8 }] };
      const ids = [...prompt.matchAll(/"id":"(m_[^"]+)"/g)].map((m) => m[1]);
      return { ops: [{ op: "add", kind: "fact", title: "Merged", claim: "all of them", confidence: 0.8, sources: ids }] };
    });
    const { mem, now } = engine({ enabled: true, consolidateEvery: 3, consolidate: "openrouter:openai/gpt-6.1-terra" }, fetcher);
    mems.push(mem);
    for (const id of ["a", "b", "c"]) {
      mem.turnEnded(summary({ id }), turn(1));
      now.t += 3 * 60_000;
      mem.refresh();
      await waitFor(() => !mem.status().busy && mem.status().pending === 0);
    }
    await waitFor(() => mem.status().facts === 1);
    expect(calls.at(-1)!.model).toBe("openai/gpt-6.1-terra");
    expect(calls.at(-1)!.prompt).toContain("thoroughly");
  });

  it("injects the folder's best memories within budget, preferences from anywhere", () => {
    const { fetcher } = fakeOpenRouter(() => ({}));
    const { mem, s, now } = engine({ enabled: true, injectTokens: 100 }, fetcher);
    mems.push(mem);
    const base = { confidence: 0.9, status: "active" as const, createdAt: now.t, updatedAt: now.t };
    mem.store.put(
      { ...base, id: "f1", project: "/work/app", level: "fact", kind: "procedure", title: "Release with npm run release", claim: "Tags are pushed from the PC." },
      { ...base, id: "f2", project: "/work/other", level: "fact", kind: "fact", title: "Other project fact", claim: "nope" },
      { ...base, id: "p1", project: "/work/other", level: "fact", kind: "preference", title: "Arthur merges himself", claim: "Never ask for merge approval." },
      { ...base, id: "o_done", project: "/work/app", level: "observation", kind: "fact", title: "Consolidated observation", claim: "x", consolidatedAt: now.t },
      { ...base, id: "f3", project: "/work/app", level: "fact", kind: "fact", title: "x".repeat(300), claim: "too long for the budget" }
    );
    const block = mem.inject("/work/app/src", "how do we release?")!;
    expect(block).toContain("<passive-memory>");
    expect(block).toContain("f1]");
    expect(block).toContain("p1]");
    expect(block).not.toContain("f2]");
    expect(block).not.toContain("o_done");
    expect(block).not.toContain("too long");
    s.inject = false;
    expect(mem.inject("/work/app", "release")).toBeUndefined();
  });

  it("searches, forgets and serves the MCP tools", async () => {
    const { fetcher } = fakeOpenRouter(() => ({}));
    const { mem, s } = engine({ enabled: true }, fetcher);
    mems.push(mem);
    const tools = new MemoryTools(mem, () => summary());
    expect(tools.tools().map((t) => t.name)).toEqual(["memory_search", "memory_remember", "memory_forget"]);
    const kept = await tools.call("s1", "memory_remember", { kind: "preference", title: "Prefers pnpm", claim: "Use pnpm for installs." });
    const id = /Kept as (\S+)\./.exec(kept)![1]!;
    expect(await tools.call("s1", "memory_search", { query: "pnpm installs" })).toContain(id);
    expect(mem.search("pnpm", { cwd: "/elsewhere" })[0]?.record.id).toBe(id);
    await tools.call("s1", "memory_forget", { id, reason: "wrong" });
    expect(await tools.call("s1", "memory_search", { query: "pnpm" })).toBe("No memories match.");
    expect(mem.search("pnpm", { includeRetired: true })[0]?.record.reason).toBe("wrong");
    s.enabled = false;
    expect(tools.tools()).toEqual([]);
  });

  it("survives a restart with pending turns", async () => {
    const { fetcher, calls } = fakeOpenRouter(() => ({ memories: [] }));
    const { mem, dir, s, now } = engine({ enabled: true }, fetcher);
    mem.turnEnded(summary(), turn(1));
    mem.stop();
    now.t += 5 * 60_000;
    const again = new PassiveMemory(dir, { settings: () => s, env: () => ENV, fetch: fetcher, now: () => now.t });
    mems.push(again);
    await waitFor(() => calls.length === 1 && again.status().pending === 0);
  });
});

describe("passive memory: memctl import", () => {
  const note = (fm: string, body = "Body line.") => `---\n${fm}\n---\n\n${body}\n`;

  it("parses memctl front matter", () => {
    const { fm, body } = frontMatter(note('record_title: "A \\"quoted\\" title"\nseq: 3\nverified: false\nfacts:\n  - "one"\n  - two\ncaptured_by:\n  agent_id: null\nempty: []'));
    expect(fm).toMatchObject({ record_title: 'A "quoted" title', seq: 3, verified: false, facts: ["one", "two"], empty: [] });
    expect(body.trim()).toBe("Body line.");
  });

  it("keeps knowledge notes, skips raw captures and retired records", () => {
    const f = "/x/n.md";
    const distilled = noteToRecord(f, note('record_title: "Use pnpm"\ntype: "distilled"\nproject: "C:\\\\Users\\\\V\\\\App"\nclaim: "pnpm it is"\nwhy: "speed"\nconfidence: 0.8\nts: 1750000000000\nsession_id: "s"\nseq: 1'))!;
    expect(distilled).toMatchObject({ level: "observation", title: "Use pnpm", claim: "pnpm it is", why: "speed", project: "C:\\Users\\V\\App", confidence: 0.8, createdAt: 1750000000000 });
    expect(distilled.consolidatedAt).toBe(1750000000000);
    const fact = noteToRecord(f, note('record_title: "Owner merges"\ntype: fact\ncategory: preference\nproject: /p\nclaim: "never ask"'))!;
    expect(fact).toMatchObject({ level: "fact", kind: "preference" });
    expect(noteToRecord(f, note('type: "turn_stop"\nproject: /p\nrecord_title: x'))).toBeNull();
    expect(noteToRecord(f, note('type: fact\nstatus: superseded\nproject: /p\nrecord_title: x\nclaim: y'))).toBeNull();
    expect(noteToRecord(f, note('type: decision\nproject: "(unknown)"\nrecord_title: x'))).toBeNull();
  });

  it("imports a store once", async () => {
    const root = tmp();
    const dir = path.join(root, "bm-projects", "abc", "memctl", "sess");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "1-distilled-a.md"), note('record_title: "Gate is npm run check"\ntype: distilled\nproject: /p\nclaim: "run it"\nsession_id: sess\nseq: 1\npermalink: memctl/sess/1-distilled-a'));
    fs.writeFileSync(path.join(dir, "2-turn_stop-b.md"), note("type: turn_stop\nproject: /p"));
    const { fetcher } = fakeOpenRouter(() => ({}));
    const { mem } = engine({ enabled: true }, fetcher);
    mems.push(mem);
    expect(await importMemctl(mem, root)).toEqual({ imported: 1, skipped: 1 });
    expect(await importMemctl(mem, root)).toEqual({ imported: 0, skipped: 2 });
    expect(mem.search("gate check", { cwd: "/p" })[0]?.record.title).toBe("Gate is npm run check");
    await expect(importMemctl(mem, path.join(root, "missing"))).rejects.toThrow(/No memctl store/);
  });
});

describe("passive memory: sessions", () => {
  let mgr: SessionManager | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
  });

  it("adds notes to the first prompt only and captures the turn", async () => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ memory: { enabled: true } });
    const { fetcher } = fakeOpenRouter(() => ({ memories: [] }));
    const mem = new PassiveMemory(store.dataDir, { settings: () => store.settings().memory, env: () => ENV, fetch: fetcher });
    mems.push(mem);
    const cwd = process.cwd();
    mem.store.put({ id: "f1", project: cwd, level: "fact", kind: "procedure", title: "Run npm run check before pushing", claim: "CI runs the same.", confidence: 0.9, status: "active", createdAt: Date.now(), updatedAt: Date.now() });
    mgr = new SessionManager(store);
    mgr.memory = mem;
    const s = await mgr.create({ agentId: "fake", cwd });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    const replies = async () => (await mgr!.open(s.id)).items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text);
    await mgr.send(s.id, "how do I push?");
    await waitFor(async () => (await replies()).length === 1);
    await mgr.send(s.id, "again");
    await waitFor(async () => (await replies()).length === 2);
    const [r1, r2] = await replies();
    expect(r1).toContain("<passive-memory>");
    expect(r1).toContain("Run npm run check before pushing");
    expect(r2).toBe("You said: again");
    await waitFor(() => mem.status().pending === 1);
  });
});
