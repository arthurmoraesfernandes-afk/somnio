import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HELPER_AUTOMATIONS, HELPER_PROMPTS, type TranscriptItem } from "@somnio/protocol";

import { focusAnswer, turnsOf } from "../src/focus.js";
import { HANDBACK_MIN_WORDS, HandbackCache, handbackInput, makeHandback, plainHandback } from "../src/handback.js";
import { Helpers, type Fetch } from "../src/helper-models.js";
import { SessionManager } from "../src/sessions.js";
import { Store } from "../src/store.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const noPath = { PATH: "" };

/** A fake OpenRouter that answers handback asks with `write(request, answer)`; it counts the calls. */
function fakeRouter(write: (request: string, answer: string) => string): { fetch: Fetch; calls: number } {
  const net = { calls: 0, fetch: (async () => undefined) as unknown as Fetch };
  net.fetch = async (_url, init) => {
    const content: string = JSON.parse(init.body).messages[0].content;
    const answer = /<answer>\n([\s\S]*?)\n<\/answer>/.exec(content)?.[1];
    const request = /<request>\n([\s\S]*?)\n<\/request>/.exec(content)?.[1] ?? "";
    if (answer !== undefined) net.calls++;
    const text = answer === undefined ? "" : write(request, answer);
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: "m", choices: [{ message: { content: text } }] }) };
  };
  return net;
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
  });

  it("keeps a good handback and turns down one that makes things up, drops a question or runs long", async () => {
    const h = (write: (r: string, a: string) => string) => new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), fakeRouter(write).fetch);
    const ok = await makeHandback(h(() => "You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending."), "fix export", LONG);
    expect(ok.text).toBe("You wanted the export fixed. It is fixed in src/export.ts with PR #42 open. The docs are pending.");
    await expect(makeHandback(h(() => "Fixed it, PR #43 is open."), "fix export", LONG)).rejects.toThrow(/added/);
    await expect(makeHandback(h(() => "Fixed it."), "fix export", `${LONG} Should I merge it?`)).rejects.toThrow(/question/);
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
