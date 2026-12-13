import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HELPER_PROMPTS, type TranscriptItem } from "@somnio/protocol";

import { AGENT_FINAL_ASK, consolidate, fidelity, finalOf, firstFocusTurn, focusOn, stale, turnMessages, turnsOf } from "../src/focus.js";
import { FINAL_PASSED, Helpers, passedOnly, type Fetch } from "../src/helper-models.js";
import { startServer, type RunningServer } from "../src/server.js";
import { SessionManager } from "../src/sessions.js";
import { Store } from "../src/store.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const noPath = { PATH: "" };
const A = (id: string, text: string): TranscriptItem => ({ type: "assistant", id, text });
const U = (id: string, text: string): TranscriptItem => ({ type: "user", id, text });
const T = (id: string): TranscriptItem => ({ type: "tool", id, name: "Bash", title: "npm test", status: "done" });

/** A fake OpenRouter that writes Final Messages with `write` (from the request's messages); the models it was asked for are recorded. */
function fakeRouter(write: (messages: string[]) => string): { fetch: Fetch; models: string[][]; calls: number } {
  const net = { models: [] as string[][], calls: 0, fetch: (async () => undefined) as unknown as Fetch };
  net.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const content: string = body.messages[0].content;
    net.calls++;
    net.models.push(body.models ?? [body.model]);
    const messages = [...content.matchAll(/<message n="\d+">\n([\s\S]*?)\n<\/message>/g)].map((m) => m[1]!);
    const text = content.includes("Final Message") ? write(messages) : "";
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: (body.models ?? [body.model])[0], usage: { cost: 0.0002 }, choices: [{ message: { content: text } }] }) };
  };
  return net;
}

describe("Final Message pieces", () => {
  const items: TranscriptItem[] = [U("u1", "fix it"), A("a1", "Looking."), T("t1"), A("a2", "Fixed in src/app.ts."), U("u2", "and the docs?"), A("a3", "Done.")];

  it("splits a transcript into turns at every prompt and keeps each turn's own messages", () => {
    const turns = turnsOf(items);
    expect(turns.map((t) => t.id)).toEqual(["u1", "u2"]);
    expect(turnMessages(turns[0]!).map((m) => m.id)).toEqual(["a1", "a2"]);
    // A subagent's message sits inside its card, not in the turn.
    expect(turnMessages({ id: "x", prompt: "", items: [{ type: "assistant", id: "s", text: "inner", parentToolId: "t" }] })).toEqual([]);
  });

  it("defaults nested sessions and subagents to Focus, keeps top-level sessions as they were, and follows the person's pick", () => {
    const base = { id: "s", agentId: "a", title: "", cwd: "", origin: "somnio", createdAt: 0, updatedAt: 0, status: "idle", live: false } as const;
    expect(focusOn({ ...base, kind: "top" })).toBe(false);
    expect(focusOn({ ...base, kind: "top", nestedUnder: "p" })).toBe(true);
    expect(focusOn({ ...base, kind: "subagent", parentId: "p" })).toBe(true);
    expect(focusOn({ ...base, kind: "top", nestedUnder: "p", side: true })).toBe(false);
    expect(focusOn({ ...base, kind: "top", nestedUnder: "p", view: "normal" })).toBe(false);
    expect(focusOn({ ...base, kind: "top", view: "focus" })).toBe(true);
  });

  it("starts Focus at the first turn opened after it was turned on, and keeps every later turn in it", () => {
    const turns = turnsOf([
      { type: "user", id: "u0", text: "" },
      { type: "user", id: "u1", text: "", at: 100 },
      { type: "user", id: "u2", text: "", at: 200 },
      { type: "user", id: "u3", text: "" },
    ]);
    expect(turns.map((t) => t.at)).toEqual([undefined, 100, 200, undefined]);
    expect(firstFocusTurn({}, turns)).toBe(0);
    expect(firstFocusTurn({ focusSince: 150 }, turns)).toBe(2);
    expect(firstFocusTurn({ focusSince: 200 }, turns)).toBe(2);
    expect(firstFocusTurn({ focusSince: 300 }, turns)).toBe(4);
  });

  it("finds a Final Message by its turn and knows when the turn outgrew it", () => {
    const f: TranscriptItem = { type: "final", id: "f_u1", turn: "u1", text: "x", sources: ["a1"], by: "helper" };
    const all = [...items, f];
    expect(finalOf(all, "u1")).toBe(f);
    expect(finalOf(all, "u2")).toBeUndefined();
    const turn = turnsOf(all)[0]!;
    expect(stale(f as any, turnMessages(turn))).toBe(true);
    expect(stale({ ...(f as any), sources: ["a1", "a2"] }, turnMessages(turn))).toBe(false);
  });

  it("catches lost references, made-up ones and a dropped question, and lets the request's own names through", () => {
    const src = ["Run 18234 failed in packages/server/test/terminals.test.ts after 30000 ms.", "Opened https://github.com/acme/x/pull/214. Want (a) or (b)?"];
    expect(fidelity(src, "Run 18234 failed in packages/server/test/terminals.test.ts after 30000 ms. Opened https://github.com/acme/x/pull/214. Want (a) or (b)?")).toEqual({ missing: [], invented: [], droppedQuestion: false });
    const bad = fidelity(src, "Run 18234 failed after 30000 ms; see https://github.com/acme/x/pull/215. I went with (a).");
    expect(bad.missing).toEqual(expect.arrayContaining(["packages/server/test/terminals.test.ts", "https://github.com/acme/x/pull/214"]));
    expect(bad.invented).toContain("https://github.com/acme/x/pull/215");
    expect(bad.droppedQuestion).toBe(true);
    expect(fidelity(["Fixed it."], "Fixed it in `src/Export.tsx`.", "look at src/Export.tsx").invented).toEqual([]);
  });

  it("runs Final Messages only on models that passed the fidelity benchmark", () => {
    expect(FINAL_PASSED.length).toBeGreaterThan(0);
    const routes = passedOnly(
      [
        { via: "openrouter", model: "a/free,b/paid" },
        { via: "claude", model: "haiku" },
        { via: "gemini", model: "g" },
      ],
      ["openrouter:b/paid", "gemini:g"],
    );
    expect(routes).toEqual([
      { via: "openrouter", model: "b/paid" },
      { via: "gemini", model: "g" },
    ]);
    // Only Claude Code on the plan (which did not pass): no helper may write it; an OpenRouter key: the passing ones.
    const plan = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, GEMINI_API_KEY: "g" }));
    expect(plan.canFinal()).toBe(false);
    const keyed = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }));
    expect(keyed.canFinal()).toBe(true);
    expect(new Helpers(() => ({ enabled: true, automations: { final: false } }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" })).canFinal()).toBe(false);
    expect(new Helpers(() => ({ enabled: false }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" })).canFinal()).toBe(false);
  });

  it("asks only passing models, and turns down an answer that fails the checks", async () => {
    const good = fakeRouter((m) => m.join(" "));
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), good.fetch);
    const res = await consolidate(h, "fix", ["Looking at src/a.ts.", "Fixed src/a.ts, 12 tests pass."]);
    expect(res.text).toContain("12 tests pass");
    expect(res.costUsd).toBeGreaterThan(0);
    for (const asked of good.models) for (const m of asked) expect(FINAL_PASSED).toContain(`openrouter:${m}`);
    const lossy = fakeRouter(() => "Fixed it.");
    const h2 = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), lossy.fetch);
    await expect(consolidate(h2, "fix", ["Looking at src/a.ts.", "Fixed src/a.ts, 12 tests pass."])).rejects.toThrow(/fidelity/);
    expect(HELPER_PROMPTS.final).toMatch(/Add nothing/);
  });
});

describe("Final Messages in sessions", () => {
  let mgr: SessionManager | undefined;
  let server: RunningServer | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
    await server?.close();
    server = undefined;
  });

  const steps = (msgs: string[]) => `steps:${JSON.stringify(msgs)}`;

  it("consolidates a Focus turn's messages when it ends, keeps the originals, survives a reload and remakes it when the turn grows", async () => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ helpers: { enabled: true, automations: { title: false, topic: false, status: false, suggestion: false, toolLabels: false } } });
    const net = fakeRouter((m) => `Done: ${m.filter((x) => !/^Let me/.test(x)).join(" ")}`);
    mgr = new SessionManager(store);
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    // A top-level session isn't in Focus until the person picks it.
    await mgr.send(s.id, steps(["Let me look.", "One more."]));
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle" && (await mgr!.open(s.id)).items.filter((i) => i.type === "assistant").length >= 2);
    await new Promise((r) => setTimeout(r, 100));
    expect((await mgr.open(s.id)).items.some((i) => i.type === "final")).toBe(false);

    // Picking Focus applies from then on: the turns before it get no Final Message.
    const picked = Date.now();
    const summary = mgr.update(s.id, { view: "focus" });
    expect(summary.focusSince).toBeGreaterThanOrEqual(picked);
    expect(summary.preFocusView).toBeUndefined();
    await new Promise((r) => setTimeout(r, 100));
    expect((await mgr.open(s.id)).items.some((i) => i.type === "final")).toBe(false);

    await mgr.send(s.id, steps(["Let me check src/app.ts.", "Found the bug in src/app.ts:42.", "Fixed it; 12 tests pass. Want me to open a PR?"]));
    const final = await waitFor(async () => {
      const o = await mgr!.open(s.id);
      const turn = turnsOf(o.items).at(-1)!;
      return o.summary.status === "idle" && finalOf(o.items, turn.id);
    });
    const o = await mgr.open(s.id);
    const turn = turnsOf(o.items).at(-1)!;
    expect(final.sources).toEqual(turnMessages(turn).map((m) => m.id));
    expect(final.text).toBe("Done: Found the bug in src/app.ts:42. Fixed it; 12 tests pass. Want me to open a PR?");
    expect(final.costUsd).toBeGreaterThan(0);
    expect(final).toMatchObject({ by: "helper", model: `openrouter:${FINAL_PASSED[0]!.replace(/^openrouter:/, "")}` });
    // The originals are all still there.
    expect(turnMessages(turn)).toHaveLength(3);

    // On disk: a fresh manager reads the Final Messages back.
    await mgr.shutdown();
    mgr = new SessionManager(new Store(store.dataDir));
    const back = await mgr.open(s.id);
    expect(back.items.filter((i) => i.type === "final")).toHaveLength(1);
    expect(back.summary.view).toBe("focus");
    expect(back.summary.focusSince).toBe(summary.focusSince);
    // Leaving Focus forgets when it was turned on; a session in Focus by default has no start.
    expect(mgr.update(s.id, { view: "normal" }).focusSince).toBeUndefined();
    // Turned on from a view of its own: earlier turns are shown in that view.
    const again = mgr.update(s.id, { view: "focus" });
    expect(again.preFocusView).toBe("normal");
    expect(again.focusSince).toBeGreaterThanOrEqual(summary.focusSince!);
    const off = mgr.update(s.id, { view: null });
    expect(off.focusSince).toBeUndefined();
    expect(off.preFocusView).toBeUndefined();
  });

  it("asks the agent for its own Final Message only when the person picked Focus and no helper model may write one, and records it from the final_message tool", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-focus-"));
    const store = new Store(dataDir);
    store.saveSettings({ scanHistory: false, systemPrompt: "native" });
    store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveAgent({ id: "beta", name: "Beta", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.flush();
    server = await startServer({ dataDir, port: 0 });
    const m = server.manager;
    const parent = await m.create({ agentId: "alpha", cwd: process.cwd() });
    await waitFor(async () => (await m.open(parent.id)).summary.status === "idle");
    const lastReply = async (id: string, has: string) =>
      (await waitFor(async () => {
        const o = await m.open(id);
        return o.summary.status === "idle" && [...o.items].reverse().find((i) => i.type === "assistant" && i.text.includes(has));
      })) as { text: string };
    // A nested session is in Focus by default. Nobody picked that, so the agent isn't asked for a tool
    // call its CLI might put a permission prompt on (the fake echoes what it got): the turn ends
    // idle, with no prompt pending and no Final Message; Focus shows its last message.
    const child = await m.create({ agentId: "beta", cwd: process.cwd(), nestedUnder: parent.id, prompt: "hello" });
    expect((await lastReply(child.id, "hello")).text).not.toContain("final_message");
    await m.send(child.id, steps(["Let me look.", "All good."]));
    expect((await lastReply(child.id, "All good.")).text).toBe("All good.");
    const quiet = await m.open(child.id);
    expect(quiet.summary.view).toBeUndefined();
    expect(quiet.summary.status).toBe("idle");
    expect(quiet.items.some((i) => i.type === "final" || i.type === "permission")).toBe(false);

    // The person picks Focus: helpers are off, so now the agent is asked. It was already in Focus, so every turn stays in it.
    expect(m.update(child.id, { view: "focus" }).focusSince).toBeUndefined();
    await m.send(child.id, "hello again");
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant" && i.text.includes(AGENT_FINAL_ASK)));
    await waitFor(async () => (await m.open(child.id)).summary.status === "idle");
    await m.send(child.id, `mcp final_message {"text":"All done: the fix is in src/app.ts."}`);
    const f = await waitFor(async () => (await m.open(child.id)).items.find((i) => i.type === "final"));
    const o = await m.open(child.id);
    expect(f).toMatchObject({ by: "agent", text: "All done: the fix is in src/app.ts.", turn: turnsOf(o.items).at(-1)!.id });

    // A top-level session isn't asked.
    await m.send(parent.id, "hi");
    const reply = await waitFor(async () => {
      const p = await m.open(parent.id);
      return p.summary.status === "idle" && [...p.items].reverse().find((i) => i.type === "assistant" && i.text.includes("hi"));
    });
    expect((reply as any).text).not.toContain(AGENT_FINAL_ASK);
  });
});
