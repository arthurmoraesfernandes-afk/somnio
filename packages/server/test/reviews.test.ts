import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, TranscriptItem } from "@somnio/protocol";

import { BUILTIN_KINDS, recommend } from "../src/reviewers.js";
import { CLOUD_BRIEF_LIMIT, fullBrief, readChange, Reviews, remoteToChange } from "../src/reviews.js";
import { personAsk } from "../src/sessions.js";
import { countFindings, defaultSeat, parseVerdict, worstVerdict } from "../src/seats.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { fixtures, waitFor } from "./helpers.js";

// vitest.config.ts turns reviews off for every other test file.
delete process.env.SOMNIO_REVIEWS;

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-review-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  g("add", ".");
  g("commit", "-qm", "init");
  return dir;
}

async function setup(review: Record<string, unknown> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-reviews-"));
  const verdictFile = path.join(dataDir, "verdict.txt");
  const store = new Store(dataDir);
  // The built-in agents (claude, codex...) are configured too: reviews pick the fakes explicitly.
  store.saveSettings({ scanHistory: false, review: { seat: { agentId: "beta" }, ...review } });
  const fake = (id: string): AgentProfile => ({ id, name: id[0]!.toUpperCase() + id.slice(1), driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: { FAKE_ACP_VERDICT_FILE: verdictFile }, enabled: true });
  // The author takes a moment per turn, so a test can edit files while the turn runs.
  store.saveAgent({ ...fake("alpha"), env: { ...fake("alpha").env, FAKE_ACP_SLOW_PROMPT: "400" } });
  store.saveAgent(fake("beta"));
  store.flush();
  server = await startServer({ dataDir, port: 0 });
  return { m: server.manager, verdictFile };
}

/**
 * Write a file in a repository the server's git may be reading at that moment. On Windows git maps the
 * files it hashes, and truncating a mapped file fails (UNKNOWN, or EBUSY/EPERM) until git lets go.
 */
async function write(file: string, body: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return fs.writeFileSync(file, body);
    } catch (e) {
      if (i >= 100 || !["UNKNOWN", "EBUSY", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** Resolves once the latest user message containing `needle` was answered and the session is idle again. */
async function replied(m: RunningServer["manager"], id: string, needle: string, timeout = 15000): Promise<void> {
  await waitFor(async () => {
    const o = await m.open(id);
    let at = -1;
    o.items.forEach((i, n) => i.type === "user" && i.text.includes(needle) && (at = n));
    return at >= 0 && o.summary.status === "idle" && o.items.slice(at + 1).some((i) => i.type === "assistant");
  }, timeout);
}

/** A turn in which the agent edits files itself (a tool call, then the writes). */
const editTurn = (m: RunningServer["manager"], id: string, files: Record<string, string>) => m.send(id, `write:${JSON.stringify(files)}`);

/** One RPC call to the running server, as the app makes it. */
async function rpc<T>(method: string, params: unknown): Promise<T> {
  const { WebSocket } = await import("ws");
  const ws = new WebSocket(`${server!.url.replace("http", "ws")}/ws`);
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

const users = (items: TranscriptItem[]) => items.filter((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user");

describe("review before ready", () => {
  it("reviews a turn's changes on another agent, sends findings back, and re-reviews the fix with the same seat", async () => {
    const { m, verdictFile } = await setup({ trigger: "changes" });
    const cwd = repo();
    fs.writeFileSync(verdictFile, "FAIL\n- a.txt:1 · critical · drops the second line · any edit · keep it");
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    // Edits already in the folder before a turn are not this turn's: no review.
    await write(path.join(cwd, "stray.txt"), "left over\n");
    await m.send(a.id, "just a question");
    await waitFor(async () => (await m.open(a.id)).items.some((i) => i.type === "assistant" && i.text.includes("just a question")) && (await m.open(a.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 300));
    expect((await m.open(a.id)).summary.review?.state).toBeUndefined();
    await editTurn(m, a.id, { "a.txt": "one\ntwo\n", "new.txt": "fresh\n" });

    // The author gets the findings as a message from the reviewer seat.
    const findings = await waitFor(async () => users((await m.open(a.id)).items).find((u) => u.text.includes("## Correctness")), 15000).catch(async (e) => {
      console.log(JSON.stringify((await m.open(a.id)).summary, null, 1), JSON.stringify((await m.open(a.id)).items.map((i: any) => [i.type, i.text?.slice(0, 200)])));
      throw e;
    });
    // Shown like a nested session's report: folded, from the reviewer seat.
    expect(findings.from).toMatchObject({ kind: "event", title: expect.stringMatching(/^Review/) });
    const after = (await m.open(a.id)).summary;
    expect(after.review).toMatchObject({ state: "changes", verdict: "FAIL", round: 1, streak: 1 });
    const run = after.review!.runs![0]!;
    expect(run).toMatchObject({ kind: "correctness", agentId: "beta", verdict: "FAIL", critical: 1 });
    expect(findings.from?.sessionId).toBe(run.seatId);
    // The agent got the framed findings; the transcript shows them plainly.
    expect(findings.text).not.toContain("<somnio-review-findings");
    const echoed = await waitFor(async () => (await m.open(a.id)).items.find((i) => i.type === "assistant" && i.text.includes("<somnio-review-findings")));
    expect(echoed).toBeTruthy();
    const seat = (await m.open(run.seatId!)).summary;
    expect(seat).toMatchObject({ role: "reviewer", nestedUnder: a.id, agentId: "beta", title: "Review · Correctness" });
    expect(seat.wakeParent).toBeUndefined();
    // The brief carried the manifest: changed and new files.
    const brief = users((await m.open(run.seatId!)).items)[0]!.text;
    expect(brief).toContain("- a.txt");
    expect(brief).toContain("- new.txt");
    expect(brief).toContain("+two");

    // The author's reply to the findings changed nothing: no new review.
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 300));
    expect((await m.open(a.id)).summary.review?.round).toBe(1);

    // A fix: the same seat re-reviews the delta and passes it.
    fs.writeFileSync(verdictFile, "PASS");
    await write(path.join(cwd, "a.txt"), "one\ntwo\nthree\n");
    await m.send(a.id, "fixed");
    const passed = await waitFor(async () => ((await m.open(a.id)).summary.review?.state === "passed" ? (await m.open(a.id)).summary : undefined), 15000);
    expect(passed.review).toMatchObject({ verdict: "PASS", round: 2, streak: 0 });
    expect(passed.review!.runs![0]!.seatId).toBe(run.seatId);
    const seatItems = (await m.open(run.seatId!)).items;
    const last = [...seatItems].reverse().find((i) => i.type === "assistant") as any;
    expect(last.text).toContain("round=2 delta=true");
    // Seats stay out of the session list.
    expect(m.page({ all: true }).sessions.map((s) => s.id)).not.toContain(run.seatId);
  });

  it("hands the tension on after the round limit and lets an agent call ready", async () => {
    const { m, verdictFile } = await setup({ maxRounds: 1, trigger: "ready" });
    const cwd = repo();
    fs.writeFileSync(verdictFile, "PASS-WITH-FIXES\n- a.txt:1 · important · x · y · z");
    const tension: any[] = [];
    m.on("event", (e: string, d: unknown) => e === "review.tension" && tension.push(d));
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await write(path.join(cwd, "a.txt"), "changed\n");
    // trigger "ready": a turn with changes alone does not review.
    await m.send(a.id, "hello");
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "assistant"));
    await new Promise((r) => setTimeout(r, 300));
    expect((await m.open(a.id)).summary.review?.state).toBeUndefined();

    const kinds = JSON.parse(await m.mcpHost.call(a.id, "review_kinds", {}));
    expect(kinds.kinds.map((k: any) => k.id)).toContain("correctness");
    expect(kinds.kinds.length).toBe(BUILTIN_KINDS.length);
    await expect(m.mcpHost.call(a.id, "ready", { kinds: ["nope"] })).rejects.toThrow(/Unknown reviewer kinds/);
    expect(await m.mcpHost.call(a.id, "ready", { kinds: ["tests"] })).toContain("A review started");
    const stopped = await waitFor(async () => ((await m.open(a.id)).summary.review?.state === "stopped" ? (await m.open(a.id)).summary : undefined), 15000);
    // Correctness reads every review, whatever else was asked for.
    expect(stopped.review!.runs!.map((r) => r.kind)).toEqual(["correctness", "tests"]);
    await waitFor(() => tension.length === 1);
    expect(tension[0]).toMatchObject({ sessionId: a.id, rounds: 1 });
    expect(tension[0].findings).toContain("PASS-WITH-FIXES");
    const status = JSON.parse(await m.mcpHost.call(a.id, "review_status", {}));
    expect(status).toMatchObject({ reviewed: true, state: "stopped", verdict: "PASS-WITH-FIXES" });
    expect(status.reviewers[0].findings).toContain("important");
    // Seats themselves are never reviewed.
    expect(await m.mcpHost.call(stopped.review!.runs![0]!.seatId!, "ready", {})).toMatch(/not reviewed/);
  });
});

describe("the review tool runs reviewers as subagents", () => {
  it("reviews a nested session that calls ready on the named agent and model, nests the reviewer under it, and returns the verdict", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    const cwd = repo();
    fs.writeFileSync(verdictFile, "PASS");
    const lead = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    // A thread: nested under the lead, so not reviewed automatically (settings.nested is off).
    const thread = await m.create({ agentId: "alpha", cwd, nestedUnder: lead.id });
    await waitFor(async () => (await m.open(thread.id)).summary.status === "idle");
    await editTurn(m, thread.id, { "a.txt": "one\ntwo\n" });
    await waitFor(async () => (await m.open(thread.id)).summary.status === "idle" && (await m.open(thread.id)).items.some((i) => i.type === "tool"));

    await expect(m.mcpHost.call(thread.id, "ready", { agent: "nobody" })).rejects.toThrow(/Unknown agent "nobody"/);
    expect(await m.mcpHost.call(thread.id, "ready", { agent: "Beta", model: "fake-large" })).toMatch(/subagents of this session/);
    const passed = await waitFor(async () => ((await m.open(thread.id)).summary.review?.state === "passed" ? (await m.open(thread.id)).summary : undefined), 15000);
    const run = passed.review!.runs![0]!;
    expect(run).toMatchObject({ agentId: "beta", model: "fake-large", verdict: "PASS" });
    // The named reviewer is kept for this session's later rounds; the session is reviewed from now on.
    expect(passed.review).toMatchObject({ on: true, seat: { agentId: "beta", model: "fake-large" } });
    const seat = (await m.open(run.seatId!)).summary;
    expect(seat).toMatchObject({ role: "reviewer", nestedUnder: thread.id, agentId: "beta" });
    // The thread's change was its own turn's edit, measured from where it started.
    expect(users((await m.open(run.seatId!)).items)[0]!.text).toContain("+two");

    // Under the thread's Subagents, and under the lead's as the thread's subagent.
    const own = await m.subagents(thread.id);
    expect(own.find((x) => x.id === run.seatId)).toMatchObject({ kind: "nested", role: "reviewer", agentId: "beta" });
    expect(own.find((x) => x.id === run.seatId)!.under).toBeUndefined();
    const fromLead = await m.subagents(lead.id);
    expect(fromLead.find((x) => x.id === thread.id)).toBeTruthy();
    expect(fromLead.find((x) => x.id === run.seatId)).toMatchObject({ role: "reviewer", under: thread.id });
    // Never a top-level sidebar session.
    expect(m.page({ all: true }).sessions.map((x) => x.id)).not.toContain(run.seatId);

    // The verdict comes back to the caller as a message from the reviewer.
    const verdict = await waitFor(async () => users((await m.open(thread.id)).items).find((u) => u.text.includes("verdict PASS")), 15000);
    expect(verdict.from).toMatchObject({ kind: "event", sessionId: run.seatId });
    const echoed = await waitFor(async () => (await m.open(thread.id)).items.find((i) => i.type === "assistant" && i.text.includes("<somnio-review-verdict")));
    expect(echoed).toBeTruthy();
    // The lead itself was never reviewed.
    expect((await m.open(lead.id)).summary.review?.state).toBeUndefined();
  }, 40000);

  it("stops after one failed fix round instead of waking the author into another", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    const cwd = repo();
    fs.writeFileSync(verdictFile, "FAIL\n- a.txt:1 · critical · x · y · z");
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    await m.mcpHost.call(a.id, "ready", {});
    await waitFor(async () => (await m.open(a.id)).summary.review?.state === "changes", 15000);
    // The fix round's reviewer has nothing to say: the round fails, and the author hears it once.
    fs.writeFileSync(verdictFile, "NO CHANGES");
    // The findings woke the author: the fix turn goes once that turn has ended.
    await replied(m, a.id, "## Correctness");
    await editTurn(m, a.id, { "a.txt": "three\n" });
    await waitFor(async () => (await m.open(a.id)).summary.review?.state === "failed", 15000);
    // The news woke the author; that turn changed nothing, so no other round runs or reports.
    await replied(m, a.id, "could not run");
    await new Promise((r) => setTimeout(r, 1500));
    const after = await m.open(a.id);
    expect(users(after.items).filter((u) => u.text.includes("could not run"))).toHaveLength(1);
    expect(after.summary.review).toMatchObject({ state: "failed", round: 2 });
  }, 40000);

  it("sends the verdict to an agent that calls ready while an automatic review runs", async () => {
    const { m, verdictFile } = await setup({ trigger: "changes" });
    // The round's reviewer starts only once the test lets it: ready always meets the round still running,
    // however long the git reads before it take.
    let letSeatStart!: () => void;
    const seatMayStart = new Promise<void>((r) => (letSeatStart = r));
    const startSeat = m.startSeat.bind(m);
    m.startSeat = async (p) => (await seatMayStart, startSeat(p));
    fs.writeFileSync(verdictFile, "PASS");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.review?.state === "reviewing", 15000);
    // An automatic first round sends nothing by itself; asking meanwhile does.
    expect(await m.mcpHost.call(a.id, "ready", {})).toMatch(/its verdict comes back here/);
    letSeatStart();
    await waitFor(async () => (await m.open(a.id)).summary.review?.state === "passed", 15000);
    await waitFor(async () => users((await m.open(a.id)).items).some((u) => u.text.includes("verdict PASS")), 15000);
    await replied(m, a.id, "verdict PASS");
    await new Promise((r) => setTimeout(r, 1000));
    expect(users((await m.open(a.id)).items).filter((u) => u.text.includes("verdict PASS"))).toHaveLength(1);
  }, 40000);

  it("carries the findings in the verdict, and never reads an empty answer as findings", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    const store = (m as any).store as Store;
    // Only the fakes review: an empty answer may not hand over to a real CLI.
    for (const x of store.agents()) if (!["alpha", "beta"].includes(x.id)) store.saveAgent({ ...x, enabled: false });
    const cwd = repo();
    fs.writeFileSync(verdictFile, "PASS-WITH-FIXES\n- a.txt:1 · important · drops the newline · any edit · keep it");
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    await m.mcpHost.call(a.id, "ready", {});
    const msg = await waitFor(async () => users((await m.open(a.id)).items).find((u) => u.text.includes("PASS-WITH-FIXES")), 15000);
    expect(msg.text).toContain("drops the newline");
    const status = JSON.parse(await m.mcpHost.call(a.id, "review_status", {}));
    expect(status).toMatchObject({ state: "changes", verdict: "PASS-WITH-FIXES" });
    expect(status.reviewers[0].findings).toContain("drops the newline");

    // A reviewer whose answer comes back empty: no verdict, the review could not run.
    fs.writeFileSync(verdictFile, "(silent)");
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "three\n" });
    await waitFor(async () => (await m.open(a.id)).summary.review?.state === "failed", 20000);
    const run = (await m.open(a.id)).summary.review!.runs![0]!;
    expect(run).toMatchObject({ state: "error", error: "The reviewer's answer came back empty" });
    expect(run.verdict).toBeUndefined();
    const told = await waitFor(async () => users((await m.open(a.id)).items).find((u) => u.text.includes("came back empty")), 15000);
    expect(told.text).toContain("could not run");
  }, 40000);

  it("never passes a review whose reviewers fail to start or answer nothing", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    const store = (m as any).store as Store;
    for (const x of store.agents()) if (!["alpha", "broken"].includes(x.id)) store.saveAgent({ ...x, enabled: false });
    store.saveAgent({ id: "broken", name: "Broken", driver: "acp", command: process.execPath, args: ["-e", "process.exit(3)"], env: {}, enabled: true });
    // The only other seat (the author's own agent) answers nothing.
    fs.writeFileSync(verdictFile, "(silent)");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    expect(await m.mcpHost.call(a.id, "ready", { agent: "broken" })).toMatch(/A review started/);
    const done = await waitFor(async () => ((await m.open(a.id)).summary.review?.state === "failed" ? (await m.open(a.id)).summary : undefined), 30000);
    expect(done.review!.verdict).toBeUndefined();
    expect(done.review!.runs!.every((r) => r.state === "error" && !r.verdict)).toBe(true);
    const told = await waitFor(async () => users((await m.open(a.id)).items).find((u) => u.text.includes("could not run")), 15000);
    expect(told.text).not.toMatch(/verdict PASS/);
  }, 60000);

  it("adds correctness on top of the kinds asked for, never in their place", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    fs.writeFileSync(verdictFile, "PASS");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    await m.mcpHost.call(a.id, "ready", { kinds: ["security", "tests", "ui"] });
    const done = await waitFor(async () => ((await m.open(a.id)).summary.review?.state === "passed" ? (await m.open(a.id)).summary : undefined), 20000);
    expect(done.review!.runs!.map((r) => r.kind)).toEqual(["correctness", "security", "tests", "ui"]);
    // A fix round after findings re-runs all four.
    fs.writeFileSync(verdictFile, "FAIL\n- a.txt:1 · critical · x · y · z");
    await waitFor(async () => {
      const o = await m.open(a.id);
      const at = o.items.findIndex((i) => i.type === "user" && i.text.includes("verdict PASS"));
      return at >= 0 && o.summary.status === "idle" && o.items.slice(at + 1).some((i) => i.type === "assistant");
    }, 15000);
    await editTurn(m, a.id, { "a.txt": "two and a half\n" });
    await waitFor(async () => {
      const o = await m.open(a.id);
      const at = o.items.findIndex((i) => i.type === "user" && i.text.includes("two and a half"));
      return at >= 0 && o.summary.status === "idle" && o.items.slice(at + 1).some((i) => i.type === "assistant");
    }, 15000);
    await m.mcpHost.call(a.id, "ready", { kinds: ["security", "tests", "ui"] });
    await waitFor(async () => (await m.open(a.id)).summary.review?.state === "changes", 20000);
    fs.writeFileSync(verdictFile, "PASS");
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two and three quarters\n" });
    const fixed = await waitFor(async () => {
      const r = (await m.open(a.id)).summary.review;
      return r?.state === "passed" && (r.round ?? 0) >= 2 ? r : undefined;
    }, 20000);
    expect(fixed.runs!.map((r) => r.kind)).toEqual(["correctness", "security", "tests", "ui"]);
    await waitFor(async () => {
      const o = await m.open(a.id);
      return o.summary.status === "idle" && users(o.items).filter((u) => u.text.includes("verdict PASS")).length >= 2;
    }, 15000);
    await waitFor(async () => {
      const o = await m.open(a.id);
      const ups = o.items.map((i, n) => (i.type === "user" && i.text.includes("verdict PASS") ? n : -1)).filter((n) => n >= 0);
      return o.summary.status === "idle" && o.items.slice(ups.at(-1)! + 1).some((i) => i.type === "assistant");
    }, 15000);
    // A guard kind alone: correctness is its second lens, no third seat.
    // (The pass woke the author: its turn ends first.)
    await waitFor(async () => users((await m.open(a.id)).items).some((u) => u.text.includes("verdict PASS")), 15000);
    await waitFor(async () => {
      const o = await m.open(a.id);
      const at = o.items.findIndex((i) => i.type === "user" && i.text.includes("verdict PASS"));
      return o.summary.status === "idle" && o.items.slice(at + 1).some((i) => i.type === "assistant");
    }, 15000);
    await editTurn(m, a.id, { "a.txt": "three\n" });
    await waitFor(async () => {
      const o = await m.open(a.id);
      const at = o.items.findIndex((i) => i.type === "user" && i.text.includes("three"));
      return at >= 0 && o.summary.status === "idle" && o.items.slice(at + 1).some((i) => i.type === "assistant");
    }, 15000);
    await m.mcpHost.call(a.id, "ready", { kinds: ["security"] });
    const guard = await waitFor(async () => {
      const r = (await m.open(a.id)).summary.review;
      return r?.state === "passed" && r.runs?.length === 2 ? r : undefined;
    }, 20000);
    expect(guard.runs!.map((r) => r.kind)).toEqual(["correctness", "security"]);
  }, 60000);

  it("retries a review that could not run once, then only with another reviewer", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    const store = (m as any).store as Store;
    for (const x of store.agents()) if (!["alpha", "beta"].includes(x.id)) store.saveAgent({ ...x, enabled: false });
    fs.writeFileSync(verdictFile, "NO CHANGES");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    const failedTimes = async (n: number) => {
      await waitFor(async () => (await m.open(a.id)).summary.review?.failures === n, 20000);
      await waitFor(async () => users((await m.open(a.id)).items).filter((u) => u.text.includes("could not run")).length >= n, 15000);
      await waitFor(async () => (await m.open(a.id)).summary.status === "idle", 15000);
    };
    expect(await m.mcpHost.call(a.id, "ready", {})).toMatch(/A review started/);
    await failedTimes(1);
    expect(users((await m.open(a.id)).items).at(-1)!.text).toContain("retry once");
    expect(await m.mcpHost.call(a.id, "ready", {})).toMatch(/A review started/);
    await failedTimes(2);
    expect(users((await m.open(a.id)).items).filter((u) => u.text.includes("could not run")).at(-1)!.text).toContain("twice in a row");
    // The same reviewers again: refused, nothing starts.
    expect(await m.mcpHost.call(a.id, "ready", {})).toMatch(/The last 2 reviews could not run.*Name another reviewer/);
    expect((await m.open(a.id)).summary.review?.state).toBe("failed");
    // The person picking another reviewer in the app lifts it too.
    await rpc("reviews.assign", { id: a.id, seat: { agentId: "alpha" } });
    expect((await m.open(a.id)).summary.review?.failures).toBeUndefined();
    await rpc("reviews.assign", { id: a.id, seat: null });
    m.setReview(a.id, { ...(await m.open(a.id)).summary.review, failures: 2 });
    // Another reviewer setting is a new try.
    fs.writeFileSync(verdictFile, "PASS");
    expect(await m.mcpHost.call(a.id, "ready", { effort: "high" })).toMatch(/A review started/);
    const passed = await waitFor(async () => ((await m.open(a.id)).summary.review?.state === "passed" ? (await m.open(a.id)).summary.review : undefined), 20000);
    expect(passed.failures).toBeUndefined();
  }, 60000);

  it("decides ready on the record as it is when the round would start, never on one from before git answered", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    fs.writeFileSync(verdictFile, "PASS");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    // While the review request reads the change, another round passes this very change.
    const proto = Reviews.prototype as any;
    const { request, changeOf } = proto;
    let depth = 0;
    let passedMeanwhile = false;
    proto.request = async function (this: unknown, ...x: unknown[]) {
      depth++;
      try {
        return await request.apply(this, x);
      } finally {
        depth--;
      }
    };
    proto.changeOf = async function (this: unknown, ...x: unknown[]) {
      const ch = await changeOf.apply(this, x);
      if (depth && ch && !passedMeanwhile) {
        passedMeanwhile = true;
        m.setReview(a.id, { ...(await m.open(a.id)).summary.review, state: "passed", reviewed: ch.fingerprint });
      }
      return ch;
    };
    try {
      expect(await m.mcpHost.call(a.id, "ready", {})).toMatch(/already passed review/);
    } finally {
      Object.assign(proto, { request, changeOf });
    }
    expect(passedMeanwhile).toBe(true);
    expect((await m.open(a.id)).summary.review?.state).toBe("passed");
    expect((await m.open(a.id)).summary.review?.runs ?? []).toEqual([]);
  }, 30000);

  it("keeps the session's reviewer settings that ready does not name", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    fs.writeFileSync(verdictFile, "PASS");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    const settled = async (passes: number) => {
      // The review passed, its verdict reached the author, and the turn it woke has ended.
      await waitFor(async () => {
        const o = await m.open(a.id);
        const ups = o.items.map((i, n) => (i.type === "user" && i.text.includes("verdict PASS") ? n : -1)).filter((n) => n >= 0);
        return o.summary.review?.state === "passed" && ups.length >= passes && o.summary.status === "idle" && o.items.slice(ups.at(-1)! + 1).some((i) => i.type === "assistant");
      }, 30000);
    };
    await m.mcpHost.call(a.id, "ready", { agent: "beta", effort: "high" });
    expect((await m.open(a.id)).summary.review?.seat).toEqual({ agentId: "beta", effort: "high" });
    await settled(1);
    // Only a model: same agent, its effort kept.
    expect(await m.mcpHost.call(a.id, "ready", { model: "fake-large" })).toMatch(/A review started/);
    expect((await m.open(a.id)).summary.review?.seat).toEqual({ agentId: "beta", effort: "high", model: "fake-large" });
    await settled(2);
  }, 90000);

  it("tells the caller when its review could not run", async () => {
    const { m, verdictFile } = await setup({ trigger: "ready" });
    // A reviewer that found nothing to read: never a pass, so no verdict.
    fs.writeFileSync(verdictFile, "NO CHANGES");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle" && (await m.open(a.id)).items.some((i) => i.type === "tool"));
    expect(await m.mcpHost.call(a.id, "ready", {})).toMatch(/A review started/);
    await waitFor(async () => (await m.open(a.id)).summary.review?.state === "failed", 20000);
    const told = await waitFor(async () => users((await m.open(a.id)).items).find((u) => u.text.includes("could not run")), 15000);
    expect(told.text).toContain("Call ready again");
  }, 40000);
});

describe("reviewer seats that cannot run", () => {
  it("skips a missing CLI and hands over from a seat that fails to the next agent", async () => {
    const { m, verdictFile } = await setup({ trigger: "changes", seat: { agentId: "broken" }, fallback: { agentId: "missing" } });
    // Only the fakes take part.
    const store = (m as any).store as Store;
    for (const a of store.agents()) if (!["alpha", "beta"].includes(a.id)) store.saveAgent({ ...a, enabled: false });
    store.saveAgent({ id: "broken", name: "Broken", driver: "acp", command: process.execPath, args: ["-e", "process.exit(3)"], env: {}, enabled: true });
    store.saveAgent({ id: "missing", name: "Missing", driver: "acp", command: "/nonexistent/somnio-cli", args: [], env: {}, enabled: true });
    fs.writeFileSync(verdictFile, "PASS");
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await editTurn(m, a.id, { "a.txt": "two\n" });
    const done = await waitFor(async () => ((await m.open(a.id)).summary.review?.state === "passed" ? (await m.open(a.id)).summary : undefined), 20000);
    expect(done.review!.runs![0]).toMatchObject({ agentId: "beta", verdict: "PASS" });
  }, 40000);
});

describe("review briefs", () => {
  const kind = BUILTIN_KINDS.find((k) => k.id === "correctness")!;

  it("stay bounded for a cloud seat, whose first prompt goes on the command line", () => {
    const diff = `diff --git a/x b/x\n${"+line of code\n".repeat(10_000)}`;
    const ch = remoteToChange("/tmp", "octo/repo", { repo: "octo/repo", branch: "feat", base: "main", head: "abc", pr: 7, files: ["x"], diff });
    const big = fullBrief(kind, 1, ch, "do the thing ".repeat(2_000), "report ".repeat(3_000));
    expect(big.length).toBeGreaterThan(CLOUD_BRIEF_LIMIT);
    const brief = fullBrief(kind, 1, ch, "do the thing ".repeat(2_000), "report ".repeat(3_000), undefined, CLOUD_BRIEF_LIMIT);
    expect(brief.length).toBeLessThanOrEqual(CLOUD_BRIEF_LIMIT);
    expect(brief).toContain("diff clipped to fit the brief; read the rest from GitHub");
    expect(brief).toContain("refs/pull/7/head");
    expect(brief).toContain("+line of code");
    // A pull request with thousands of files and long instructions still fits.
    const many = remoteToChange("/tmp", "octo/repo", { repo: "octo/repo", branch: "feat", base: "main", files: Array.from({ length: 3000 }, (_, i) => `src/dir/file-${i}.ts`), diff });
    const huge = fullBrief(kind, 1, many, "t", "r", "x".repeat(20_000), CLOUD_BRIEF_LIMIT);
    expect(huge.length).toBeLessThanOrEqual(CLOUD_BRIEF_LIMIT);
    expect(huge).toContain("more files (read them from GitHub)");
    // A small brief is unchanged by the limit.
    const small = remoteToChange("/tmp", "octo/repo", { repo: "octo/repo", branch: "feat", base: "main", files: ["x"], diff: "+x" });
    expect(fullBrief(kind, 1, small, "t", "r", undefined, CLOUD_BRIEF_LIMIT)).toBe(fullBrief(kind, 1, small, "t", "r"));
  });

  it("quote the person's asks, not what a CLI injects as a user turn", () => {
    expect(personAsk("Fix the parser")).toBe("Fix the parser");
    expect(personAsk("<system-reminder>\nbe brief\n</system-reminder>\nFix the parser")).toBe("Fix the parser");
    expect(personAsk("<system-reminder>only a reminder</system-reminder>")).toBeNull();
    expect(personAsk("<task-notification>\n<task-id>x</task-id>\n</task-notification>")).toBeNull();
    expect(personAsk("[SYSTEM NOTIFICATION - NOT USER INPUT] done")).toBeNull();
    expect(personAsk("Another session sent:\n[Subagent hand-back] The report follows: all good")).toBeNull();
    expect(personAsk("<somnio-result>\n[1] ready (failed)\n</somnio-result>")).toBeNull();
    expect(personAsk("   ")).toBeNull();
    // A report the person pastes after their own words is still their ask.
    const pasted = `Please check this report from yesterday, it seems off.\n\n${"Context line.\n".repeat(40)}[Subagent hand-back] The report follows: all good`;
    expect(personAsk(pasted)).toBe(pasted);
  });

  it("take the task from the session's brief, skipping injected turns", async () => {
    const { m } = await setup();
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd, prompt: "Make the review tool nest its reviewers" });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    const rec = (m as any).sessions.get(a.id);
    rec.items.push({ type: "user", id: "u_inj", text: "<system-reminder>x</system-reminder>\n[Subagent hand-back] The report follows: Verdict: FAIL" });
    rec.items.push({ type: "user", id: "u_note", text: "<task-notification>done</task-notification>" });
    // A nested session's brief comes from its host; other sessions' messages and review events are not its task.
    const t = await m.create({ agentId: "alpha", cwd, nestedUnder: a.id, prompt: "Thread brief: fix the sidebar" }, { from: { sessionId: a.id, agentId: "alpha", title: "Lead" } } as any);
    await waitFor(async () => (await m.open(t.id)).summary.status === "idle");
    const trec = (m as any).sessions.get(t.id);
    trec.items.push({ type: "user", id: "u_peer", text: "Sibling says hi", from: { sessionId: "s_other", agentId: "beta", title: "Peer" } });
    trec.items.push({ type: "user", id: "u_evt", text: "## Correctness: FAIL", from: { sessionId: a.id, agentId: "", title: "Review", kind: "event" } });
    const threadTask = m.taskText(t.id);
    expect(threadTask).toContain("Thread brief: fix the sidebar");
    expect(threadTask).not.toContain("Sibling says hi");
    expect(threadTask).not.toContain("Correctness: FAIL");
    const task = m.taskText(a.id);
    expect(task).toContain("Make the review tool nest its reviewers");
    expect(task).not.toContain("hand-back");
    expect(task).not.toContain("task-notification");
  });
});

describe("review helpers", () => {
  it("parses verdicts and counts findings", () => {
    expect(parseVerdict("**Verdict:** PASS-WITH-FIXES (1 important)")).toBe("PASS-WITH-FIXES");
    expect(parseVerdict("1. Verdict: FAIL — 2 critical")).toBe("FAIL");
    expect(parseVerdict("\n\nPASS\nFindings: none")).toBe("PASS");
    expect(parseVerdict("NEEDS IMPROVEMENT")).toBe("NEEDS_IMPROVEMENT");
    expect(parseVerdict("Looks fine to me")).toBeUndefined();
    expect(parseVerdict("PASSING tests")).toBeUndefined();
    expect(countFindings("- src/a.ts:12 · critical · x\n- b.ts:3 · minor · y\ncritical words without a cite")).toEqual({ critical: 1, important: 0, minor: 1 });
    expect(worstVerdict(["PASS", "FAIL", "PASS-WITH-FIXES"])).toBe("FAIL");
    expect(worstVerdict([undefined])).toBeUndefined();
  });

  it("ranks reviewer kinds from changed paths and the task", () => {
    const ui = recommend(BUILTIN_KINDS, ["apps/web/src/components/Menu.tsx", "apps/web/src/styles.css"], "make the menu nicer");
    expect(ui[0]!.kind).toBe("ui");
    const sec = recommend(BUILTIN_KINDS, ["packages/server/src/auth.ts"], "check the token");
    expect(sec[0]!.kind).toBe("security");
    const deps = recommend(BUILTIN_KINDS, ["package.json", "package-lock.json"], "bump vitest");
    expect(deps[0]!.kind).toBe("dependencies");
    expect(recommend(BUILTIN_KINDS, [], "")[0]!.kind).toBe("correctness");
  });

  it("picks a reviewer from another vendor family than the author", () => {
    const p = (id: string, driver: AgentProfile["driver"], enabled = true): AgentProfile => ({ id, name: id, driver, command: id, args: [], env: {}, enabled });
    const agents = [p("claude", "claude"), p("codex", "codex"), p("gemini", "acp")];
    expect(defaultSeat("claude", agents)).toEqual({ agentId: "codex" });
    expect(defaultSeat("codex", agents)).toEqual({ agentId: "claude" });
    expect(defaultSeat("claude", [p("claude", "claude"), p("codex", "codex", false)])).toEqual({ agentId: "claude" });
    expect(defaultSeat("claude", [])).toBeUndefined();
  });

  it("reads a change against its base, new files included", async () => {
    const cwd = repo();
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd }).toString().trim();
    expect((await readChange(cwd, base))!.files).toEqual([]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "two\n");
    execFileSync("git", ["commit", "-qam", "edit"], { cwd });
    fs.writeFileSync(path.join(cwd, "b.txt"), "new\n");
    const ch = (await readChange(cwd, base))!;
    expect(ch.files.sort()).toEqual(["a.txt", "b.txt"]);
    expect(ch.diff).toContain("+two");
    expect(ch.diff).toContain("+new");
    const again = (await readChange(cwd, base))!;
    expect(again.fingerprint).toBe(ch.fingerprint);
    fs.writeFileSync(path.join(cwd, "b.txt"), "newer\n");
    expect((await readChange(cwd, base))!.fingerprint).not.toBe(ch.fingerprint);
    expect(await readChange(os.tmpdir())).toBeNull();
    // An untracked symlink is listed, never followed.
    const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-secret-")), "s.txt");
    fs.writeFileSync(secret, "TOPSECRET\n");
    fs.symlinkSync(secret, path.join(cwd, "link.txt"));
    const linked = (await readChange(cwd, base))!;
    expect(linked.files).toContain("link.txt");
    expect(linked.diff).not.toContain("TOPSECRET");
  });

  it("reviews the first commit of a new repository against the empty tree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-review-empty-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "x.txt"), "x\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "first"], { cwd: dir });
    const ch = (await readChange(dir, "4b825dc642cb6eb9a060e54bf8d69288fbee4904"))!;
    expect(ch.files).toEqual(["x.txt"]);
  });
});
