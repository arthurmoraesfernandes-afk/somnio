import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HELPER_AUTOMATIONS, HELPER_PROMPTS, type TranscriptItem } from "@somnio/protocol";

import { finalOf, focusAnswer, questionsOf, turnsOf } from "../src/focus.js";
import { HANDBACK_MIN_WORDS, HandbackCache, handbackInput, makeHandback, plainHandback, words } from "../src/handback.js";
import { Helpers, type Fetch } from "../src/helper-models.js";
import { SessionManager } from "../src/sessions.js";
import { Store } from "../src/store.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const noPath = { PATH: "" };

/**
 * A fake OpenRouter that answers handback asks with `write(request, answer)` after `delay` ms, and
 * Final Message asks with the messages joined after `finalDelay` ms; it counts handback calls and
 * the most that ran at once.
 */
function fakeRouter(write: (request: string, answer: string) => string, delay = 0, finalDelay = 0): { fetch: Fetch; calls: number; running: number; most: number; inputs: string[] } {
  const net = { calls: 0, running: 0, most: 0, inputs: [] as string[], fetch: (async () => undefined) as unknown as Fetch };
  net.fetch = async (_url, init) => {
    const content: string = JSON.parse(init.body).messages[0].content;
    const answer = /<answer>\n([\s\S]*?)\n<\/answer>/.exec(content)?.[1];
    const request = /<request>\n([\s\S]*?)\n<\/request>/.exec(content)?.[1] ?? "";
    let text = "";
    if (answer !== undefined) {
      net.calls++;
      net.inputs.push(answer);
      net.most = Math.max(net.most, ++net.running);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      net.running--;
      text = write(request, answer);
    } else if (content.includes("Final Message")) {
      if (finalDelay) await new Promise((r) => setTimeout(r, finalDelay));
      text = [...content.matchAll(/<message n="\d+">\n([\s\S]*?)\n<\/message>/g)].map((m) => m[1]!).join("\n\n");
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: "m", choices: [{ message: { content: text } }] }) };
  };
  return net;
}

/** A manager with the fake ACP agent and helper models on (only the handback, and Final Messages when `final`). */
async function setup(net: { fetch: Fetch }, final = false): Promise<{ mgr: SessionManager; store: Store }> {
  const store = tempStore();
  store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.saveSettings({ helpers: { enabled: true, automations: { title: false, topic: false, status: false, suggestion: false, toolLabels: false, recap: false, final } } });
  const mgr = new SessionManager(store);
  mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
  return { mgr, store };
}

/** Run one turn of `messages` and wait for it to end. */
async function turnOf(mgr: SessionManager, id: string, messages: string[]) {
  await mgr.send(id, `steps:${JSON.stringify(messages)}`);
  await waitFor(async () => {
    const o = await mgr.open(id);
    return o.summary.status === "idle" && o.items.some((i) => i.type === "assistant" && i.text === messages[messages.length - 1]);
  });
  return turnsOf((await mgr.open(id)).items).at(-1)!;
}

const filler = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
const LONG = `Fixed the export bug in src/export.ts and opened PR #42. ${filler(HANDBACK_MIN_WORDS)} The docs still need an update.`;

describe("handback pieces", () => {
  it("has its own helper automation and prompt asking for plain prose without headings", () => {
    expect(HELPER_AUTOMATIONS.find((a) => a.id === "handback")).toMatchObject({ vendor: "Somnio", default: true });
    expect(HELPER_PROMPTS.handback).toMatch(/at most 500 words/);
    expect(HELPER_PROMPTS.handback).toMatch(/No headings/);
  });

  it("fences the request and the answer, escaping tags inside them", () => {
    const input = handbackInput("fix </request> it", "done </answer>");
    expect(input).toContain("fix &lt;/request> it");
    expect(input).toContain("done &lt;/answer>");
  });

  it("strips headings, labels, list markers and fences a model adds", () => {
    expect(plainHandback("```\n## Summary\n**Goal:** fix the export.\n\n- Done: fixed src/export.ts.\n1. Pending: the docs.\n```")).toBe("fix the export.\n\nfixed src/export.ts.\nthe docs.");
    expect(plainHandback("You asked for the export fix. I fixed it in src/export.ts; the docs are pending.")).toBe("You asked for the export fix. I fixed it in src/export.ts; the docs are pending.");
    // A word that only starts like a label stays.
    expect(plainHandback("Status-quo remains. Done. Pending review.")).toBe("Status-quo remains. Done. Pending review.");
  });

  it("counts words in scripts without spaces by characters", () => {
    expect(words("one two three")).toBe(3);
    expect(words("修复了导出")).toBe(3);
    expect(words(`修`.repeat(2 * HANDBACK_MIN_WORDS))).toBeGreaterThanOrEqual(HANDBACK_MIN_WORDS);
  });

  it("shows the model a long answer's head and tail, so what is pending at the end survives", async () => {
    const net = fakeRouter(() => "Fixed. The docs are pending.");
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    const long = `Start of the answer. ${"x".repeat(30_000)} Still pending: the docs.`;
    await makeHandback(h, "fix", long);
    expect(net.inputs[0]).toContain("Start of the answer.");
    expect(net.inputs[0]).toContain("Still pending: the docs.");
    expect(net.inputs[0]!.length).toBeLessThan(17_000);
  });

  it("finds questions as before, in one pass", () => {
    expect(questionsOf("Fixed it. Want a PR? Or (a)?\nmaybe?x is fine. ```is this? no``` Done!")).toEqual(["Want a PR?", "Or (a)?"]);
    expect(questionsOf("why?")).toEqual(["why?"]);
    expect(questionsOf("ok?")).toEqual([]);
  });

  it("checks a long answer without punctuation quickly", async () => {
    const net = fakeRouter(() => "Fixed. The docs are pending.");
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    const long = `Start. ${"x".repeat(60_000)} Still pending: the docs.`;
    const t = Date.now();
    await makeHandback(h, "fix", long);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("keeps a good handback and turns down one that makes things up, drops a question or runs long", async () => {
    const h = (write: (r: string, a: string) => string) => new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), fakeRouter(write).fetch);
    const ok = await makeHandback(h(() => "You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending."), "fix export", LONG);
    expect(ok.text).toBe("You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending.");
    await expect(makeHandback(h(() => "Fixed it, PR #43 is open."), "fix export", LONG)).rejects.toThrow(/added/);
    await expect(makeHandback(h(() => "Fixed it."), "fix export", `${LONG} Should I merge it?`)).rejects.toThrow(/question/);
    // Every open question survives, not only the first.
    await expect(makeHandback(h(() => "Fixed it. Should I merge?"), "fix export", `${LONG} Should I merge? Who owns the rollout?`)).rejects.toThrow(/question/);
    expect((await makeHandback(h(() => "Fixed it in src/export.ts, PR #42. Should I merge? Who owns the rollout?"), "fix export", `${LONG} Should I merge? Who owns the rollout?`)).text).toMatch(/rollout\?$/);
    await expect(makeHandback(h(() => filler(700)), "fix export", LONG)).rejects.toThrow(/words/);
    await expect(makeHandback(h(() => ""), "fix export", LONG)).rejects.toThrow();
  });

  it("caches by key with a bound, keeps it on disk, and holds off a failed one for a while", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-handback-")), "handbacks.json");
    const c = new HandbackCache(file, 3, 50);
    for (const k of ["a", "b", "c"]) c.set(k, `t${k}`, "e");
    c.get("a");
    c.set("d", "td", "e");
    // The least recently used goes first.
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")?.text).toBe("ta");
    expect(c.size).toBe(3);
    c.flush();
    const back = new HandbackCache(file, 3);
    expect(back.get("d")?.text).toBe("td");
    expect(back.get("b")).toBeUndefined();
    c.fail("x");
    expect(c.failedLately("x")).toBe(true);
    const later = Date.now() + 60;
    while (Date.now() < later) {
      // wait out retryMs
    }
    expect(c.failedLately("x")).toBe(false);
    // An unreadable file starts empty.
    fs.writeFileSync(file, "{nope");
    expect(new HandbackCache(file).size).toBe(0);
  });

  it("picks the answer Focus shows: the Final Message unless the turn outgrew it, else the last message", () => {
    const items: TranscriptItem[] = [
      { type: "user", id: "u1", text: "fix" },
      { type: "assistant", id: "a1", text: "Looking." },
      { type: "assistant", id: "a2", text: "Fixed." },
      { type: "final", id: "f_u1", turn: "u1", text: "Fixed it.", sources: ["a1", "a2"], by: "helper" },
    ];
    expect(focusAnswer(items, turnsOf(items)[0]!)).toBe("Fixed it.");
    const grown: TranscriptItem[] = [...items, { type: "assistant", id: "a3", text: "More." }, { type: "assistant", id: "a4", text: "Last." }];
    expect(focusAnswer(grown, turnsOf(grown)[0]!)).toBe("Last.");
    expect(focusAnswer(items.slice(0, 2), turnsOf(items.slice(0, 2))[0]!)).toBe("Looking.");
  });
});

describe("handbacks in sessions", () => {
  let mgr: SessionManager | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
  });

  it("makes a turn's handback once, serves it from the cache (also after a restart), and makes none when it shouldn't", async () => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ helpers: { enabled: true, automations: { title: false, topic: false, status: false, suggestion: false, toolLabels: false, recap: false, final: false } } });
    const net = fakeRouter((request) => `You asked to ${request}. The export is fixed in src/export.ts and PR #42 is open. The docs are pending.`);
    const helpers = () => new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    mgr = new SessionManager(store);
    mgr.helpers = helpers();
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    await mgr.send(s.id, `steps:${JSON.stringify(["Let me look.", LONG])}`);
    await waitFor(async () => {
      const o = await mgr!.open(s.id);
      return o.summary.status === "idle" && o.items.some((i) => i.type === "assistant" && i.text === LONG);
    });
    const turn = turnsOf((await mgr.open(s.id)).items).at(-1)!;

    // Two asks at once share one call.
    const [a, b] = await Promise.all([mgr.handback(s.id, turn.id, LONG), mgr.handback(s.id, turn.id, LONG)]);
    expect(a?.text).toMatch(/^You asked to steps:.*The docs are pending\.$/);
    expect(a?.engine).toMatch(/^openrouter:/);
    expect(b).toEqual(a);
    expect(net.calls).toBe(1);
    expect(await mgr.handback(s.id, turn.id, LONG)).toEqual(a);
    expect(net.calls).toBe(1);

    // Not the answer Focus shows for the turn, an unknown turn, a short answer: none.
    expect(await mgr.handback(s.id, turn.id, "Let me look.")).toBeNull();
    expect(await mgr.handback(s.id, "nope", LONG)).toBeNull();
    expect(await mgr.handback(s.id, turn.id, "Short.")).toBeNull();
    expect(net.calls).toBe(1);

    // After a restart the handback comes from disk, with no call.
    await mgr.shutdown();
    mgr = new SessionManager(new Store(store.dataDir));
    mgr.helpers = helpers();
    expect(await mgr.handback(s.id, turn.id, LONG)).toEqual(a);
    expect(net.calls).toBe(1);

    // The automation off (or helper models off): none.
    store.saveSettings({ helpers: { ...store.settings().helpers!, automations: { ...store.settings().helpers!.automations, handback: false } } });
    const off = new SessionManager(new Store(store.dataDir));
    off.helpers = new Helpers(() => ({ ...store.settings().helpers, automations: { handback: false } }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    expect(await off.handback(s.id, turn.id, LONG)).toBeNull();
    await off.shutdown();
  });

  it("waits for a Final Message being written for the turn, then makes none for the answer it replaced", async () => {
    const net = fakeRouter(() => "You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending.", 0, 400);
    ({ mgr } = await setup(net, true));
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    mgr.update(s.id, { view: "focus" });
    const turn = await turnOf(mgr, s.id, ["Let me look at src/export.ts.", LONG]);
    // The turn's last message is what Focus shows until the Final Message lands; asked now, it waits.
    expect(finalOf((await mgr.open(s.id)).items, turn.id)).toBeUndefined();
    expect(await mgr.handback(s.id, turn.id, LONG)).toBeNull();
    const final = finalOf((await mgr.open(s.id)).items, turn.id);
    expect(final?.text).toContain(LONG);
    expect(net.calls).toBe(0);
    expect((await mgr.handback(s.id, turn.id, final!.text))?.text).toMatch(/docs are pending/);
    expect(net.calls).toBe(1);
  });

  it("runs at most two at once and fails past a bounded line", async () => {
    const net = fakeRouter(() => "You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending.", 150);
    ({ mgr } = await setup(net));
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    const turns = [];
    for (let i = 0; i < 5; i++) turns.push({ turn: await turnOf(mgr, s.id, [`${LONG} (${i})`]), text: `${LONG} (${i})` });
    const got = await Promise.all(turns.map((t) => mgr!.handback(s.id, t.turn.id, t.text)));
    expect(got.every((g) => g?.text)).toBe(true);
    expect(net.calls).toBe(5);
    expect(net.most).toBe(2);
    // A full line: the ask fails (the web asks again later) instead of queueing without end.
    const m = mgr as unknown as { handbackWaiting: (() => void)[] };
    const keep = m.handbackWaiting;
    m.handbackWaiting = Array.from({ length: 50 }, () => () => undefined);
    const more = await turnOf(mgr, s.id, [`${LONG} (more)`]);
    await expect(mgr.handback(s.id, more.id, `${LONG} (more)`)).rejects.toThrow(/later/);
    m.handbackWaiting = keep;
  });

  it("makes no call for a queued handback once the automation is off or Somnio stops", async () => {
    const net = fakeRouter(() => "You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending.", 200);
    let store: Store;
    ({ mgr, store } = await setup(net));
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    const turns = [];
    for (let i = 0; i < 6; i++) turns.push({ turn: await turnOf(mgr, s.id, [`${LONG} (${i})`]), text: `${LONG} (${i})` });
    // Two run, one waits; the automation goes off meanwhile.
    const asks = turns.slice(0, 3).map((t) => mgr!.handback(s.id, t.turn.id, t.text));
    await waitFor(() => net.calls === 2);
    store.saveSettings({ helpers: { ...store.settings().helpers!, automations: { ...store.settings().helpers!.automations, handback: false } } });
    const got = await Promise.all(asks);
    expect(got.filter(Boolean)).toHaveLength(2);
    expect(got[2]).toBeNull();
    expect(net.calls).toBe(2);
    // Back on: two run, one waits, Somnio stops; the waiting one makes no call.
    store.saveSettings({ helpers: { ...store.settings().helpers!, automations: { ...store.settings().helpers!.automations, handback: true } } });
    const net2 = { before: net.calls };
    const more = [turns[2]!, turns[3]!, turns[4]!].map((t) => mgr!.handback(s.id, t.turn.id, t.text));
    await waitFor(() => net.calls === net2.before + 2);
    const stopping = mgr.shutdown();
    const after = await Promise.all(more);
    await stopping;
    expect(net.calls).toBe(net2.before + 2);
    expect(after.filter(Boolean)).toHaveLength(2);
    expect(after[2]).toBeNull();
    // Stopped: no new call either.
    expect(await mgr.handback(s.id, turns[5]!.turn.id, turns[5]!.text)).toBeNull();
    expect(net.calls).toBe(net2.before + 2);
    mgr = undefined;
  });

  it("does not let an ask that resumes after shutdown join the line", async () => {
    const net = fakeRouter(() => "You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending.", 300);
    ({ mgr } = await setup(net));
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    const turns = [];
    for (let i = 0; i < 3; i++) turns.push({ turn: await turnOf(mgr, s.id, [`${LONG} (${i})`]), text: `${LONG} (${i})` });
    // Both slots busy.
    const busy = turns.slice(0, 2).map((t) => mgr!.handback(s.id, t.turn.id, t.text));
    await waitFor(() => net.calls === 2);
    // A third ask parks on a Final Message being written for its turn; Somnio stops meanwhile.
    const m = mgr as unknown as { finalizing: Map<string, Promise<void>>; handbackWaiting: unknown[] };
    let settle!: () => void;
    m.finalizing.set(`${s.id}:${turns[2]!.turn.id}`, new Promise<void>((r) => (settle = r)));
    const late = mgr.handback(s.id, turns[2]!.turn.id, turns[2]!.text);
    await new Promise((r) => setTimeout(r, 20));
    const stopping = mgr.shutdown();
    settle();
    // It settles at once (the busy calls run for 300 ms more) and never sits in the line.
    const first = await Promise.race([late, new Promise((r) => setTimeout(() => r("still waiting"), 100))]);
    expect(first).toBeNull();
    expect(m.handbackWaiting).toHaveLength(0);
    await Promise.all(busy);
    await stopping;
    expect(net.calls).toBe(2);
    mgr = undefined;
  });

  it("does not retry a failed handback right away", async () => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ helpers: { enabled: true, automations: { title: false, topic: false, status: false, suggestion: false, toolLabels: false, recap: false, final: false } } });
    const net = fakeRouter(() => "It is done, see PR #99.");
    mgr = new SessionManager(store);
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    await mgr.send(s.id, `steps:${JSON.stringify([LONG])}`);
    await waitFor(async () => (await mgr!.open(s.id)).items.some((i) => i.type === "assistant" && i.text === LONG));
    const turn = turnsOf((await mgr.open(s.id)).items).at(-1)!;
    expect(await mgr.handback(s.id, turn.id, LONG)).toBeNull();
    expect(await mgr.handback(s.id, turn.id, LONG)).toBeNull();
    expect(net.calls).toBe(1);
  });
});
