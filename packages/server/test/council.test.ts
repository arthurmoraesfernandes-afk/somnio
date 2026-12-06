import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, CouncilRun, CouncilSettings, TranscriptItem } from "@somnio/protocol";

import { Council, combine, firstPrompt, lineup, parseAnswer, parseDissent, reviewPrompt, type CouncilHost, type SeatRunner } from "../src/council.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const fake = (id: string, verdict: string, dissent?: string): AgentProfile => ({
  id,
  name: id[0]!.toUpperCase() + id.slice(1),
  driver: "acp",
  command: process.execPath,
  args: [path.join(fixtures, "fake-acp.mjs")],
  env: { FAKE_COUNCIL: verdict, ...(dissent ? { FAKE_COUNCIL_DISSENT: dissent } : {}) },
  enabled: true,
});

async function setup(council: CouncilSettings, agents: AgentProfile[]) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-council-"));
  const store = new Store(dataDir);
  store.saveSettings({ scanHistory: false, council });
  for (const a of agents) store.saveAgent(a);
  store.flush();
  server = await startServer({ dataDir, port: 0 });
  return { m: server.manager, url: server.url, dataDir };
}

const users = (items: TranscriptItem[]) => items.filter((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user");

async function rpc<T>(url: string, method: string, params: unknown): Promise<T> {
  const { WebSocket } = await import("ws");
  const ws = new WebSocket(`${url.replace("http", "ws")}/ws`);
  await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
  ws.send(JSON.stringify({ id: 1, method, params }));
  const res: any = await new Promise((r) => ws.on("message", (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.id === 1) r(f);
  }));
  ws.close();
  if (res.error) throw new Error(res.error.message);
  return res.result;
}

describe("council", () => {
  it("drops a seat that asks for a sign-in and goes on with the rest", async () => {
    const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-council-login-")), "ok");
    const gamma = fake("gamma", "FAIL 1");
    gamma.env = { ...gamma.env, FAKE_ACP_LOGIN_FILE: loginFile, FAKE_ACP_LOGIN_ASK: "1" };
    // The member that can't sign in is the first one, so it would have chaired.
    const agents = [gamma, fake("alpha", "PASS 8"), fake("beta", "PASS 9")];
    const { url } = await setup({ enabled: true, members: agents.map((a) => ({ agentId: a.id })) }, agents);
    await rpc<CouncilRun>(url, "council.start", { use: "decision", subject: "Which cache?", cwd: os.tmpdir() });
    const run = await waitFor(async () => {
      const r = (await rpc<CouncilRun[]>(url, "council.list", {}))[0];
      return r?.status !== "running" ? r : undefined;
    }, 20000);
    expect(run.status).toBe("done");
    const first = run.rounds[0]!.passes[0]!.entries;
    expect(first[0]).toMatchObject({ status: "error", dropped: true });
    expect(first[0]!.error).toMatch(/sign-in/);
    // The chair goes to the first member that answered.
    expect(run.rounds[0]!.passes[2]!.entries[0]!.seat.agentId).toBe("alpha");
    expect(run.verdict).toBe("PASS");
    expect(run.summary).toBeTruthy();
  });

  it("drops a judge that never starts; the judge that answered decides", async () => {
    process.env.SOMNIO_SEAT_START_MS = "1500";
    try {
      const beta = fake("beta", "FAIL 1");
      beta.env = { ...beta.env, FAKE_ACP_HANG_INIT: "1" };
      const agents = [fake("alpha", "PASS 8"), beta];
      const { url } = await setup({ enabled: true, members: agents.map((a) => ({ agentId: a.id })) }, agents);
      await rpc<CouncilRun>(url, "council.start", { use: "plan", subject: "The plan", cwd: os.tmpdir() });
      const run = await waitFor(async () => {
        const r = (await rpc<CouncilRun[]>(url, "council.list", {}))[0];
        return r?.status !== "running" ? r : undefined;
      }, 20000);
      expect(run.mode).toBe("judges");
      expect(run.rounds[0]!.passes[0]!.entries[1]).toMatchObject({ status: "error", dropped: true });
      expect(run.rounds[0]!.passes[0]!.entries[1]!.error).toMatch(/did not start/);
      expect(run.verdict).toBe("PASS");
    } finally {
      delete process.env.SOMNIO_SEAT_START_MS;
    }
  });

  it("runs three passes across three vendors and sends the chair's outcome to the session", async () => {
    const agents = [fake("alpha", "NEEDS_IMPROVEMENT 6", "Alpha thinks the cache is wrong"), fake("beta", "PASS 8"), fake("gamma", "FAIL 3")];
    const { m, url } = await setup({ enabled: true, members: agents.map((a) => ({ agentId: a.id })) }, agents);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-council-cwd-"));
    const host = await m.create({ agentId: "alpha", cwd, prompt: "build it" });
    await waitFor(async () => (await m.open(host.id)).summary.status === "idle");

    const started = await rpc<CouncilRun>(url, "council.start", { use: "decision", sessionId: host.id, subject: "Which cache?" });
    expect(started).toMatchObject({ mode: "council", status: "running", use: "decision" });
    const run = await waitFor(async () => {
      const r = (await rpc<CouncilRun[]>(url, "council.list", { sessionId: host.id }))[0];
      return r?.status !== "running" ? r : undefined;
    }, 20000);
    expect(run.status).toBe("done");
    expect(run.rounds).toHaveLength(1);
    expect(run.rounds[0]!.passes.map((p) => p.kind)).toEqual(["opinions", "review", "synthesis"]);
    expect(run.rounds[0]!.passes[0]!.entries.map((e) => e.verdict)).toEqual(["NEEDS_IMPROVEMENT", "PASS", "FAIL"]);
    // The chair (the first member) decides; its dissent is kept word for word.
    expect(run.verdict).toBe("NEEDS_IMPROVEMENT");
    expect(run.score).toBe(6);
    expect(run.dissent).toBe('"Alpha thinks the cache is wrong"');
    const chair = run.rounds[0]!.passes[2]!.entries[0]!;
    expect(chair.sessionId).toBe(run.rounds[0]!.passes[0]!.entries[0]!.sessionId);

    // Seats are judge sessions nested under the host, hidden from the list.
    const seats = run.rounds[0]!.passes[0]!.entries.map((e) => e.sessionId!);
    for (const id of seats) expect((await m.open(id)).summary).toMatchObject({ role: "judge", council: run.id, nestedUnder: host.id });
    expect(m.page({ all: true }).sessions.map((s) => s.id).filter((id) => seats.includes(id))).toEqual([]);
    expect((await m.subagents(host.id)).map((s) => s.id).filter((id) => seats.includes(id))).toEqual([]);
    // Pass 2 showed each member the others' answers, anonymized.
    const review = users((await m.open(seats[1]!)).items)[1]!.text;
    expect(review).toContain("Response A:");
    expect(review).toContain("Response C:");
    expect(review).not.toContain("Response B:");

    const msg = await waitFor(async () => users((await m.open(host.id)).items).find((u) => u.from?.title === "Council"));
    expect(msg.text).toContain("Council (decision): NEEDS_IMPROVEMENT, 6/10.");
    expect(msg.text).toContain("Chair synthesis.");
  });

  it("falls back to judges with two vendors: both must pass", async () => {
    const agents = [fake("alpha", "PASS 9"), fake("beta", "NEEDS_IMPROVEMENT 5")];
    const { url } = await setup({ enabled: true, members: agents.map((a) => ({ agentId: a.id })), uses: { release: { deliver: false } } }, agents);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-council-cwd-"));
    await rpc(url, "council.start", { use: "release", cwd, subject: "v0.2.0" });
    const run = await waitFor(async () => {
      const r = (await rpc<CouncilRun[]>(url, "council.list", {}))[0];
      return r?.status !== "running" ? r : undefined;
    }, 20000);
    expect(run).toMatchObject({ mode: "judges", status: "done", verdict: "NEEDS_IMPROVEMENT", score: 7 });
    // No chair for judges: opinions, then each judge weighs the other's verdict.
    expect(run.rounds[0]!.passes.map((p) => p.kind)).toEqual(["opinions", "review"]);
  });

  it("is a tool every session can call", async () => {
    const agents = [fake("alpha", "PASS 9"), fake("beta", "PASS 7")];
    const { m } = await setup({ enabled: true, members: agents.map((a) => ({ agentId: a.id })), passes: 1 }, agents);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-council-cwd-"));
    const host = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(host.id)).summary.status === "idle");
    const names = m.mcpHost.tools(host.id).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["council", "council_result"]));
    const out = JSON.parse(await m.mcpHost.call(host.id, "council", { use: "custom", subject: "Is 2+2 4?", wait_seconds: 20 }) as string);
    expect(out).toMatchObject({ status: "done", mode: "judges", verdict: "PASS", score: 8 });
    expect(JSON.parse(await m.mcpHost.call(host.id, "council_result", { run_id: out.id }) as string).id).toBe(out.id);
    const seat = (await rpcList(m, host.id))[0]!;
    await expect(m.mcpHost.call(seat, "council", { use: "custom", subject: "x" })).rejects.toThrow(/Seats/);
  });

  it("refuses to run while off", async () => {
    const { url } = await setup({}, [fake("alpha", "PASS 9")]);
    await expect(rpc(url, "council.start", { use: "custom", cwd: os.tmpdir(), subject: "x" })).rejects.toThrow(/off/);
  });
});

async function rpcList(m: RunningServer["manager"], hostId: string): Promise<string[]> {
  return m.list().filter((s) => s.nestedUnder === hostId && s.role).map((s) => s.id);
}

describe("council lineup", () => {
  const p = (id: string, driver: AgentProfile["driver"] = "acp", extra: Partial<AgentProfile> = {}): AgentProfile => ({ id, name: id, driver, command: id, args: [], env: {}, enabled: true, builtin: true, ...extra });
  const claude = p("claude", "claude");
  const codex = p("codex", "codex");
  const gemini = p("gemini");
  const grok = p("grok");

  it("takes the strongest model of each available vendor, three vendors making a council", () => {
    const lu = lineup(undefined, undefined, [grok, gemini, codex, claude]);
    expect(lu.mode).toBe("council");
    expect(lu.members.map((m) => [m.agentId, m.model])).toEqual([
      ["claude", "claude-fable-5-2"],
      ["codex", "gpt-6.2-astra"],
      ["gemini", "gemini-4-neon"],
    ]);
    expect(lu.chair).toMatchObject({ agentId: "claude", model: "claude-fable-5-2" });
  });

  it("uses two judges with two vendors and one judge with one", () => {
    expect(lineup(undefined, undefined, [claude, grok])).toMatchObject({ mode: "judges", members: [{ agentId: "claude" }, { agentId: "grok", model: "grok-4.7" }] });
    const one = lineup(undefined, undefined, [codex]);
    expect(one).toMatchObject({ mode: "judges", members: [{ agentId: "codex", model: "gpt-6.2-astra" }] });
    expect(one.chair).toBeUndefined();
  });

  it("fills seats the ranking leaves with other available agents", () => {
    const opencode = p("opencode", "acp", { defaultModel: "openrouter/x" });
    const copilot = p("copilot");
    expect(lineup(undefined, undefined, [claude, opencode, copilot])).toMatchObject({ mode: "council", members: [{ agentId: "claude" }, { agentId: "opencode", model: "openrouter/x" }, { agentId: "copilot" }] });
  });

  it("keeps chosen members, a use's own first", () => {
    const lu = lineup({ members: [{ agentId: "claude" }, { agentId: "codex" }, { agentId: "grok" }], chair: { agentId: "codex", model: "x" } }, { members: [{ agentId: "gemini", model: "gemini-4-carbon" }] }, [claude, codex, gemini, grok]);
    expect(lu).toMatchObject({ mode: "judges", members: [{ agentId: "gemini", model: "gemini-4-carbon", label: "Gemini 4 Carbon" }] });
  });
});

describe("council helpers", () => {
  it("parses verdicts, scores and dissent", () => {
    expect(parseAnswer("blah\n**VERDICT:** NEEDS IMPROVEMENT\nSCORE: 7.5/10")).toEqual({ verdict: "NEEDS_IMPROVEMENT", score: 7.5 });
    expect(parseAnswer("VERDICT: PASS-WITH-FIXES\nSCORE: 12")).toEqual({ verdict: "NEEDS_IMPROVEMENT", score: 10 });
    expect(parseAnswer("nothing")).toEqual({});
    expect(parseDissent("x\nDISSENT:\nB says no.\nVERDICT: PASS")).toBe("B says no.");
    expect(parseDissent("DISSENT: none\nVERDICT: PASS")).toBeUndefined();
    expect(parseDissent("**DISSENT:** none\n**VERDICT:** PASS\n**SCORE:** 9")).toBeUndefined();
  });

  it("combines: judges take the worst, a council the median", () => {
    const e = (verdict: any, score: number) => ({ seat: { agentId: "a" }, label: "a", status: "done" as const, verdict, score });
    expect(combine("judges", [e("PASS", 9), e("FAIL", 2)])).toEqual({ verdict: "FAIL", score: 5.5 });
    // A judge without a verdict keeps the pair from passing.
    expect(combine("judges", [e("PASS", 9), { seat: { agentId: "b" }, label: "b", status: "error" as const }]).verdict).toBe("NEEDS_IMPROVEMENT");
    expect(combine("judges", [e("PASS", 9), { seat: { agentId: "b" }, label: "b", status: "error" as const, dropped: true }]).verdict).toBe("PASS");
    expect(combine("council", [e("PASS", 9), e("FAIL", 2), e("NEEDS_IMPROVEMENT", 6)])).toEqual({ verdict: "NEEDS_IMPROVEMENT", score: 5.7 });
  });

  it("asks one judge for a pre-mortem and a council for a ranking", () => {
    const e = (text: string) => ({ seat: { agentId: "a" }, label: "a", status: "done" as const, text });
    expect(reviewPrompt({ mode: "judges", own: 0, entries: [e("x")], anonymize: true })).toContain("Pre-mortem");
    expect(reviewPrompt({ mode: "council", own: 0, entries: [e("x"), e("y")], anonymize: true })).toContain("Rank all responses");
    expect(firstPrompt({ use: "plan", brief: "B", mode: "council", size: 3, subject: "S", cwd: "/w" })).toContain("council of 3");
  });
});

describe("council triggers and hill climbing", () => {
  function harness(opts: { settings: CouncilSettings; answers: (prompt: string, seat: string) => string; items?: TranscriptItem[] }) {
    const delivered: string[] = [];
    const revised: string[] = [];
    let seq = 0;
    const runs: CouncilRun[] = [];
    const agents = ["claude", "codex", "gemini"].map((id): AgentProfile => ({ id, name: id, driver: id === "claude" ? "claude" : id === "codex" ? "codex" : "acp", command: id, args: [], env: {}, enabled: true, builtin: true }));
    const host: CouncilHost = {
      agents: () => agents,
      available: async () => agents,
      settings: () => opts.settings,
      summary: (id) => (id === "s1" ? ({ id: "s1", cwd: "/w" } as any) : undefined),
      items: async () => opts.items ?? [{ type: "assistant", id: "a1", text: "done" }],
      deliver: async (_f, _t, text) => void delivered.push(text),
      turnEnd: async () => undefined,
      revisePlan: (_s, req, text) => void revised.push(`${req}:${text}`),
      emit: (_e, run) => void (runs.includes(run) || runs.push(run)),
      emitRemoved: () => undefined,
    };
    const seats: SeatRunner = {
      run: async (o) => ({ sessionId: `seat${++seq}`, text: opts.answers(o.prompt, o.agentId) }),
      follow: async (id, prompt) => ({ text: opts.answers(prompt, id) }),
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-council-unit-"));
    return { council: new Council(dir, host, seats), delivered, revised, runs };
  }

  it("climbs until the score plateaus", async () => {
    let round = 0;
    const scores = [5, 7, 7.2];
    const { council, delivered } = harness({
      settings: { enabled: true, passes: 1, uses: { hillclimb: { rounds: 5, target: 9 } } },
      answers: (prompt) => {
        const m = /This is round (\d)/.exec(prompt);
        round = m ? Number(m[1]) : 1;
        return `VERDICT: NEEDS_IMPROVEMENT\nSCORE: ${scores[round - 1]}`;
      },
    });
    const run = await council.start({ use: "hillclimb", sessionId: "s1" });
    await waitFor(() => run.status !== "running");
    expect(run.status).toBe("done");
    // 5 -> 7 climbs; 7 -> 7.2 gains under 0.5: stop.
    expect(run.rounds.map((r) => r.score)).toEqual([5, 7, 7.2]);
    expect(delivered).toHaveLength(3);
    expect(delivered[0]).toContain("will judge the work again");
    expect(delivered[2]).not.toContain("will judge the work again");
  });

  it("judges a plan waiting for approval and sends it back unless it passes", async () => {
    const plan: TranscriptItem = { type: "permission", id: "p1", request: { requestId: "r1", title: "Approve this plan?", toolName: "ExitPlanMode", detail: "1. do it", options: [] } };
    const { council, revised, runs } = harness({ settings: { enabled: true, passes: 1 }, items: [plan], answers: () => "VERDICT: FAIL\nSCORE: 2" });
    council.onItem("s1", plan);
    council.onItem("s1", plan);
    await waitFor(() => runs[0]?.status === "done");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.subject).toContain("1. do it");
    expect(revised).toHaveLength(1);
    expect(revised[0]).toMatch(/^r1:Council \(plan\): FAIL/);
  });

  it("calls a tension council after the configured failing reviews", async () => {
    const { council, runs } = harness({ settings: { enabled: true, passes: 1, tensionAfter: 3 }, answers: () => "VERDICT: PASS\nSCORE: 9" });
    council.onTension({ sessionId: "s1", rounds: 2, findings: "x" });
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toHaveLength(0);
    council.onTension({ sessionId: "s1", rounds: 3, findings: "a.ts:1 critical" });
    await waitFor(() => runs[0]?.status === "done");
    expect(runs[0]).toMatchObject({ use: "tension", trigger: "auto" });
    expect(runs[0]!.subject).toContain("a.ts:1 critical");
  });

  it("calls a tension council once a session's review streak reaches the threshold", async () => {
    const { council, runs } = harness({ settings: { enabled: true, passes: 1, tensionAfter: 2 }, answers: () => "VERDICT: PASS\nSCORE: 9" });
    const s = (streak: number, state = "changes") => ({ id: "s1", review: { streak, state, base: "b", runs: [{ kind: "correctness", agentId: "codex", seatId: "r1", state: "done", verdict: "FAIL", critical: 1 }] } }) as any;
    council.onReview(s(1));
    council.onReview(s(2, "reviewing"));
    await new Promise((r) => setTimeout(r, 30));
    expect(runs).toHaveLength(0);
    council.onReview(s(2));
    council.onReview(s(2));
    await waitFor(() => runs[0]?.status === "done");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.subject).toContain("correctness (FAIL):\ndone");
  });
});
