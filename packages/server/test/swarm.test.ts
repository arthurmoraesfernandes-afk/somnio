import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, SwarmRun, TranscriptItem } from "@somnio/protocol";

import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { defaultWorkers, parseList, parseSeat, splitNext, swarmRecipes } from "../src/swarm.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup(env: Record<string, string> = {}, swarm: Record<string, unknown> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-swarm-"));
  const store = new Store(dataDir);
  store.saveSettings({ scanHistory: false, systemPrompt: "native", review: { enabled: false }, swarm: { workers: [{ agentId: "alpha", model: "fake-small" }, { agentId: "beta" }], synth: { agentId: "beta", model: "fake-large" }, ...swarm } });
  const fake = (id: string): AgentProfile => ({ id, name: id[0]!.toUpperCase() + id.slice(1), driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env, enabled: true });
  store.saveAgent(fake("alpha"));
  store.saveAgent(fake("beta"));
  store.flush();
  server = await startServer({ dataDir, port: 0 });
  return { m: server.manager, sw: server.swarm, cwd: fs.mkdtempSync(path.join(os.tmpdir(), "somnio-swarm-cwd-")) };
}

const finished = (r: SwarmRun) => ["done", "error", "stopped"].includes(r.state);

describe("swarm helpers", () => {
  it("parses lists, NEXT lines and seats", () => {
    expect(parseList("Here:\n- a\n- b\n* c\n1. d\n- a", 10)).toEqual(["a", "b", "c", "d"]);
    expect(parseList("x\ny", 1)).toEqual(["x"]);
    expect(splitNext("Report\n**NEXT:** why?\nNEXT: how?\nend")).toEqual({ body: "Report\nend", next: ["why?", "how?"] });
    expect(parseSeat("codex:gpt-6-luna")).toEqual({ agentId: "codex", model: "gpt-6-luna" });
    expect(parseSeat("claude")).toEqual({ agentId: "claude" });
  });

  it("merges recipe edits and picks cheap defaults", () => {
    const r = swarmRecipes({ recipes: [{ id: "research", name: "R", description: "", pattern: "research", worker: "w {task}", rounds: 1 }, { id: "mine", name: "Mine", description: "", pattern: "map", worker: "{item}" }] });
    expect(r.find((x) => x.id === "research")).toMatchObject({ name: "R", rounds: 1, builtin: true });
    expect(r.find((x) => x.id === "mine")).toMatchObject({ builtin: false });
    const agents = ["gemini", "codex", "claude", "goose"].map((id) => ({ id, name: id, driver: "acp", command: id, enabled: id !== "goose" }) as AgentProfile);
    expect(defaultWorkers(agents)).toEqual([{ agentId: "claude", model: "haiku" }, { agentId: "codex", model: "gpt-6-luna" }, { agentId: "gemini" }]);
  });
});

describe("swarm runs", () => {
  it("researches one question on every worker model and digests it, as seats nested under the caller", async () => {
    const { m, sw, cwd } = await setup();
    const parent = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(parent.id)).summary.status === "idle");
    const out = await m.mcpHost.call(parent.id, "swarm", { task: "What is a prism?", recipe: "research", rounds: 1 });
    expect(out).toMatch(/Started swarm sw_/);
    const run = await waitFor(() => { const r = sw.list(parent.id)[0]; return r && finished(r) ? r : undefined; }, 20000);
    expect(run.state).toBe("done");
    expect(run.tasks.map((t) => [t.agentId, t.model, t.state])).toEqual([["alpha", "fake-small", "done"], ["beta", undefined, "done"]]);
    expect(run.tasks[0]!.text).toContain("What is a prism?");
    expect(run.result).toBe("Digest of 2 answers");
    // Seats carry their role and run, nest under the caller and stay out of the list.
    const seats = m.list().filter((s) => s.swarm === run.id);
    expect(seats.map((s) => s.role).sort()).toEqual(["synthesizer", "worker", "worker"]);
    expect(seats.every((s) => s.nestedUnder === parent.id)).toBe(true);
    // The digest comes back to the caller as a turn.
    const back = await waitFor(async () => (await m.open(parent.id)).items.find((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user" && i.text.includes("<somnio-swarm-result")), 10000);
    expect(back.text).toContain("Digest of 2 answers");
  });

  it("plans shards for a sweep, spreads them over the pool, and loops on NEXT lines", async () => {
    const { m, sw, cwd } = await setup({ FAKE_ACP_PLAN: "src,docs,test", FAKE_ACP_SWARM_NEXT: "extras" });
    const run0 = await sw.start({ task: "Find TODOs", recipe: "sweep", cwd, rounds: 2 });
    expect(run0.sessionId).toBeUndefined();
    const run = await waitFor(() => { const r = sw.get(run0.id); return finished(r) ? r : undefined; }, 15000).catch((e) => { console.log(JSON.stringify(sw.get(run0.id), null, 1)); throw e; });
    expect(run.state).toBe("done");
    expect(run.planner?.state).toBe("done");
    expect(run.tasks.map((t) => [t.round, t.item, t.agentId])).toEqual([[1, "src", "alpha"], [1, "docs", "beta"], [1, "test", "alpha"], [2, "extras", "alpha"]]);
    expect(run.result).toBe("Revised of 1 answers");
    // The one synthesizer seat took both rounds.
    expect(m.list().filter((s) => s.swarm === run.id && s.role === "synthesizer")).toHaveLength(1);
  });

  it("caps tasks, runs explicit items without a planner, and stops", async () => {
    const { sw, cwd } = await setup({ FAKE_ACP_SWARM_SLOW: "4000" }, { maxTasks: 3, concurrency: 1 });
    await expect(sw.start({ task: "touch", recipe: "map", cwd, items: ["a", "b", "c", "d", "e"] })).rejects.toThrow(/at most 3/);
    const run = await sw.start({ task: "touch", recipe: "map", cwd, items: ["a", "b", "c"] });
    await waitFor(() => sw.get(run.id).tasks.some((t) => t.state === "running"), 10000);
    expect(sw.get(run.id).tasks.map((t) => t.item)).toEqual(["a", "b", "c"]);
    expect(sw.get(run.id).planner).toBeUndefined();
    sw.stop(run.id);
    const r = sw.get(run.id);
    expect(r.state).toBe("stopped");
    expect(r.tasks.every((t) => t.state === "stopped")).toBe(true);
  });

  it("shows a worker waiting on a permission prompt, with its seat linked while it runs", async () => {
    const { m, sw, cwd } = await setup();
    // The fake agent asks permission before its "tool".
    const run = await sw.start({ task: "run the tool", recipe: "map", cwd, items: ["one"] });
    const t = await waitFor(() => sw.get(run.id).tasks.find((x) => x.awaiting), 10000);
    expect(t.state).toBe("running");
    expect(m.summaryOf(t.seatId!)?.status).toBe("awaiting");
    sw.stop(run.id);
  });

    it("fails a run whose workers all fail, without a digest", async () => {
    const { sw, cwd } = await setup();
    const run = await sw.start({ task: "x", recipe: "research", cwd, workers: [{ agentId: "ghost" }] });
    const r = await waitFor(() => { const x = sw.get(run.id); return finished(x) ? x : undefined; }, 10000);
    expect(r.state).toBe("error");
    expect(r.error).toMatch(/No worker answered/);
    expect(r.synth).toBeUndefined();
  });

    it("refuses swarms from seats and when off", async () => {
    const { m, sw, cwd } = await setup({}, { enabled: false });
    await expect(sw.start({ task: "x", cwd })).rejects.toThrow(/off/);
    const seat = await m.startSeat({ agentId: "alpha", cwd, prompt: "hi", title: "w", role: "worker" });
    await expect(m.mcpHost.call(seat.id, "swarm", { task: "x" })).rejects.toThrow(/seats can't/);
  });
});
