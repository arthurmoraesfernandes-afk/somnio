import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { batchSummary, HELPER_AUTOMATIONS, HELPER_PROMPTS, helperAutomationOn, TOOL_BATCH, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { batchPhrase, conversationText, coveredCalls, lastTurn, nextBatch, prTexts, safeBranch, topTools, turnState, usableSuggestion } from "../src/helper-automations.js";
import { Helpers, llmRoutes, type Fetch } from "../src/helper-models.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const noPath = { PATH: "" };

/** A fake OpenRouter that answers by which vendor prompt the request carries; calls are recorded. */
function fakeRouter(answers: [string, string][]): { fetch: Fetch; prompts: string[] } {
  const prompts: string[] = [];
  const fetch: Fetch = async (_url, init) => {
    const content: string = JSON.parse(init.body).messages[0].content;
    prompts.push(content);
    const hit = answers.find(([needle]) => content.includes(needle));
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: hit?.[1] ?? "" } }] }) };
  };
  return { fetch, prompts };
}

const tool = (id: string, extra: Partial<Extract<TranscriptItem, { type: "tool" }>> = {}): TranscriptItem => ({ type: "tool", id, name: "Read", title: `Read ${id}.ts`, status: "done", ...extra });

describe("helper automation catalog", () => {
  it("has a prompt for every automation and the vendors' wording", () => {
    for (const a of HELPER_AUTOMATIONS) expect(a.id).toBeTruthy();
    expect(HELPER_PROMPTS.title).toMatch(/^You are naming a coding session/);
    expect(HELPER_PROMPTS.suggestion).toContain("[SUGGESTION MODE");
    expect(HELPER_PROMPTS.status).toContain("THE FOUR STATES");
    expect(HELPER_PROMPTS.titleCodex).toMatch(/^Generate a concise, single-line task title/);
  });

  it("switches follow the master switch, then each one's own, then the old titles/topics switches", () => {
    expect(helperAutomationOn(undefined, "title")).toBe(false);
    expect(helperAutomationOn({ enabled: true }, "title")).toBe(true);
    expect(helperAutomationOn({ enabled: true }, "retitle")).toBe(false);
    expect(helperAutomationOn({ enabled: true, titles: false }, "title")).toBe(false);
    expect(helperAutomationOn({ enabled: true, titles: false, automations: { title: true } }, "title")).toBe(true);
    expect(helperAutomationOn({ enabled: false, automations: { recap: true } }, "recap")).toBe(false);
  });

  it("puts the plan models first when asked, the session's vendor ahead", () => {
    const run = (env: Record<string, string>) => llmRoutes("auto", env, { prefer: "codex" }).map((r) => r.via);
    expect(run({ ...noPath, OPENROUTER_API_KEY: "o" })).toEqual(["openrouter", "openrouter"]);
    expect(llmRoutes("auto", { ...noPath, OPENROUTER_API_KEY: "o" })).toHaveLength(2);
  });

  it("sends a route that just failed to the back of the line", async () => {
    const urls: string[] = [];
    const fetch: Fetch = async (url) => {
      urls.push(url);
      if (url.includes("openrouter")) return { ok: false, status: 402, text: async () => "no credit" };
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }) };
    };
    const h = new Helpers(() => ({ enabled: true, preferPlan: false }), () => ({ ...noPath, OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "g" }), fetch);
    expect((await h.ask("t", "x")).engine).toMatch(/^gemini/);
    urls.length = 0;
    expect((await h.ask("t", "x")).engine).toMatch(/^gemini/);
    expect(urls.every((u) => u.includes("generativelanguage"))).toBe(true);
  });

  it("uses the user's own prompt and the Codex title style", () => {
    const h = new Helpers(() => ({ enabled: true, prompts: { recap: "Mine" }, titleStyle: "codex" }), () => noPath);
    expect(h.prompt("recap")).toBe("Mine");
    expect(h.prompt("title")).toBe(HELPER_PROMPTS.titleCodex);
    expect(h.prompt("commit")).toBe(HELPER_PROMPTS.prTexts);
  });
});

describe("helper automation pieces", () => {
  it("keeps only suggestions Claude Code would show", () => {
    expect(usableSuggestion("run the tests")).toBe("run the tests");
    expect(usableSuggestion("Suggestion: commit this")).toBe("commit this");
    expect(usableSuggestion('"push it"')).toBe("push it");
    expect(usableSuggestion("Let me run the tests")).toBeNull();
    expect(usableSuggestion("looks good")).toBeNull();
    expect(usableSuggestion("what about the docs?")).toBeNull();
    expect(usableSuggestion("Do this. Then that.")).toBeNull();
    expect(usableSuggestion("")).toBeNull();
  });

  it("finds the latest turn and writes a bounded conversation tail", () => {
    const items: TranscriptItem[] = [
      { type: "user", id: "u0", text: "old" },
      tool("x"),
      { type: "user", id: "u1", text: "fix it" },
      tool("a"),
      { type: "thinking", id: "t", text: "hm" },
      tool("b"),
      tool("sub", { parentToolId: "b" }),
      { type: "assistant", id: "m", text: "found it" },
      tool("c"),
      { type: "assistant", id: "m2", text: "done" },
    ];
    const turn = lastTurn(items);
    expect(turn[0]!.id).toBe("u1");
    expect(conversationText(items)).toContain("User: fix it");
    expect(conversationText(items, 20).length).toBeLessThanOrEqual(20);
  });

  it("batches tool calls by TOOL_BATCH, and the rest only once the turn ended", () => {
    expect(TOOL_BATCH).toBe(15);
    const items = Array.from({ length: 32 }, (_, k) => tool(`t${k}`) as Extract<TranscriptItem, { type: "tool" }>);
    // The calls a subagent made inside a tool of the session's are not its own.
    const tools = topTools([...items, tool("inner", { parentToolId: "t3" })]);
    expect(tools).toHaveLength(32);
    expect(nextBatch(tools.slice(0, 14), 0, false)).toBeNull();
    expect(nextBatch(tools.slice(0, 15), 0, false)?.map((t) => t.id)).toEqual(items.slice(0, 15).map((t) => t.id));
    expect(nextBatch(tools, 15, false)?.[0]!.id).toBe("t15");
    // Two left: not due while the turn runs, summed up when it ends.
    expect(nextBatch(tools, 30, false)).toBeNull();
    expect(nextBatch(tools, 30, true)?.map((t) => t.id)).toEqual(["t30", "t31"]);
    expect(nextBatch(tools, 32, true)).toBeNull();
    // A call of the batch still running waits for it, unless the turn is over.
    const running = [...tools.slice(0, 14), { ...tools[14]!, status: "running" as const }];
    expect(nextBatch(running, 0, false)).toBeNull();
    expect(nextBatch(running, 0, true)).toHaveLength(15);
  });

  it("lines the covered calls up by the last one's id, never summing a call up twice", () => {
    const tools = topTools(Array.from({ length: 20 }, (_, k) => tool(`t${k}`)));
    expect(coveredCalls(tools, undefined)).toBe(0);
    expect(coveredCalls(tools, { calls: 15, last: "t14" })).toBe(15);
    // Read again with older calls left out: the id still finds where the phrases stop.
    expect(coveredCalls(tools.slice(5), { calls: 15, last: "t14" })).toBe(10);
    // The last one is gone: the count, capped at the calls there are.
    expect(coveredCalls(tools.slice(0, 8), { calls: 15, last: "x" })).toBe(8);
    expect(coveredCalls(tools, { calls: 15 })).toBe(15);
  });

  it("writes one phrase per batch and joins them with commas", async () => {
    const net = fakeRouter([["sum up a batch of tool calls", '"Fixed the positional ids, again."']]);
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    const calls = [tool("relay"), tool("ids", { status: "error" })] as Extract<TranscriptItem, { type: "tool" }>[];
    // Commas inside a phrase would break the joined summary apart.
    expect(await batchPhrase(h, calls, "fix <the> ids", ["read the relay code"])).toBe("Fixed the positional ids; again");
    expect(net.prompts[0]).toContain("Read relay.ts");
    expect(net.prompts[0]).toContain("(failed)");
    expect(net.prompts[0]).toContain("<earlier_phrases>\nread the relay code\n</earlier_phrases>");
    expect(net.prompts[0]).toContain("fix &lt;the&gt; ids");
    expect(batchSummary({ phrases: ["read the relay code", "fixed the positional ids", "added restart tests"], calls: 40 })).toBe("read the relay code, fixed the positional ids, added restart tests");
    expect(batchSummary(undefined)).toBe("");
  });

  it("names branches under somnio/", () => {
    expect(safeBranch("claude/Fix Mobile Login!")).toBe("somnio/fix-mobile-login");
    expect(safeBranch("somnio/update-readme")).toBe("somnio/update-readme");
    expect(safeBranch("///")).toBeNull();
  });

  it("reads the turn state and pull request texts as JSON", async () => {
    const net = fakeRouter([
      ["THE FOUR STATES", '```json\n{"state":"blocked","detail":"PR green; awaiting go","tempo":"blocked","needs":"reply go to merge","output":{}}\n```'],
      ["<files>", '{"title":"Add retry to fetchUser.","body":"## Summary\\n- retry\\n## Test plan\\n- [ ] run"}'],
    ]);
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    const items: TranscriptItem[] = [{ type: "user", id: "u", text: "merge it" }, { type: "assistant", id: "a", text: "CI green. Reply go to merge." }];
    expect(await turnState(h, items, undefined)).toMatchObject({ state: "blocked", detail: "PR green; awaiting go", needs: "reply go to merge" });
    expect(net.prompts[0]).toContain("Latest ask from the user:\nmerge it");
    expect(await prTexts(h, ["src/a.ts"], "User: add retry")).toEqual({ title: "Add retry to fetchUser", body: "## Summary\n- retry\n## Test plan\n- [ ] run" });
  });
});

describe("helper automations in sessions", () => {
  let mgr: SessionManager | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
  });

  function setup(helpers: object) {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ helpers: { enabled: true, classifier: "llm", ...helpers } });
    const net = fakeRouter([
      ["naming a coding session", '{"title":"Greeting check"}'],
      ["THE FOUR STATES", '{"state":"done","detail":"answered the greeting","tempo":"idle","output":{}}'],
      ["[SUGGESTION MODE", "run the tests"],
      ["new conversation topic", '{"isNewTopic":true,"title":"Deploy steps"}'],
      ["What kind of work", "question"],
    ]);
    mgr = new SessionManager(store);
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    return { m: mgr, net };
  }

  it("returns the helper model's title from start_session and carries it in the report", async () => {
    const { m } = setup({});
    const parent = await m.create({ agentId: "fake", cwd: process.cwd(), title: "Lead" });
    await waitFor(async () => (await m.open(parent.id)).summary.status === "idle");
    const out = JSON.parse(await m.mcpHost.call(parent.id, "start_session", { agent: "fake", prompt: "hello there, a long task brief" }));
    expect(out.title).toBe("Greeting check");
    expect(JSON.parse(await m.mcpHost.call(parent.id, "list_sessions", {})).sessions.find((x: any) => x.id === out.session_id).title).toBe("Greeting check");
    // The report that wakes the parent names the session by that title.
    await waitFor(async () => (await m.open(parent.id)).items.some((i) => i.type === "user" && i.text.includes('The session "Greeting check"')));
    // A title the caller gave is kept.
    expect(JSON.parse(await m.mcpHost.call(parent.id, "start_session", { agent: "fake", prompt: "hello", title: "Mine" })).title).toBe("Mine");
  });

  it("sets the turn state and a next-prompt suggestion when a turn ends, and clears the suggestion on the next prompt", async () => {
    const { m } = setup({ automations: { retitle: true } });
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello" });

    const done = await waitFor(async () => {
      const x = (await m.open(s.id)).summary;
      return x.turnState && x.suggestion && x.title === "Greeting check" ? x : null;
    });
    expect(done.turnState).toMatchObject({ state: "done", detail: "answered the greeting" });
    expect(done.suggestion).toBe("run the tests");
    expect(done.titleBy).toBe("helper");
    await m.send(s.id, "now the deploy");
    await waitFor(async () => !(await m.open(s.id)).summary.suggestion);
    const after = await waitFor(async () => {
      const x = (await m.open(s.id)).summary;
      return x.title === "Deploy steps" ? x : null;
    });
    expect(after.title).toBe("Deploy steps");
  });

  it("runs nothing a switch turned off", async () => {
    const { m, net } = setup({ automations: { status: false, suggestion: false, title: false, topic: false } });
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 200));
    expect(net.prompts).toEqual([]);
    expect((await m.open(s.id)).summary.suggestion).toBeUndefined();
  });

  /** A fake router whose batch phrases count up: "phrase 1", "phrase 2"... */
  function batchSetup() {
    const { m, net } = setup({});
    const batches: string[] = [];
    const inner = net.fetch;
    const fetch: Fetch = async (url, init) => {
      const content: string = JSON.parse(init.body).messages[0].content;
      if (!content.includes("sum up a batch of tool calls")) return inner(url, init);
      batches.push(content);
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: `phrase ${batches.length}` } }] }) };
    };
    m.helpers = new Helpers(() => (m as any).store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), fetch);
    return { m, batches };
  }

  it("sums up a nested session's tool calls every 15, and the shorter last batch when its turn ends", async () => {
    const { m, batches } = batchSetup();
    const parent = await m.create({ agentId: "fake", cwd: process.cwd(), title: "Lead" });
    await waitFor(async () => (await m.open(parent.id)).summary.status === "idle");
    // 18 messages: 17 calls, one batch of 15 and the 2 left when the turn ends.
    const steps = Array.from({ length: 18 }, (_, k) => `m${k}`);
    const out = JSON.parse(await m.mcpHost.call(parent.id, "start_session", { agent: "fake", prompt: "hello", title: "Worker" }));
    await waitFor(async () => (await m.open(out.session_id)).summary.status === "idle");
    await m.send(out.session_id, `steps:${JSON.stringify(steps)}`);
    const child = await waitFor(async () => {
      const x = await m.open(out.session_id);
      return x.summary.status === "idle" && x.summary.batches?.calls === 17 ? x : null;
    });
    expect(child.summary.batches).toEqual({ phrases: ["phrase 1", "phrase 2"], calls: 17, last: "ts16" });
    expect(batches).toHaveLength(2);
    expect(batches[0]).toContain("Step 1\n");
    expect(batches[0]).toContain("Step 15");
    expect(batches[0]).not.toContain("Step 16");
    expect(batches[1]).toContain("Step 16");
    expect(batches[1]).toContain("Step 17");
    expect(batches[1]).toContain("<earlier_phrases>\nphrase 1\n</earlier_phrases>");
    // Its calls get no tool group labels: the batches stand in for them.
    expect(child.items.filter((i) => i.type === "tool" && i.summary)).toEqual([]);
    // A nested session shows it on its row (the Subagents tree lists nested sessions only as groups of their subagents).
    expect(batchSummary(child.summary.batches)).toBe("phrase 1, phrase 2");
  });

  it("catches up a subagent's calls from before, and leaves top-level sessions alone", async () => {
    const store = tempStore();
    const now = Date.now();
    const base = { agentId: "fake", cwd: process.cwd(), origin: "somnio", status: "idle", createdAt: now, updatedAt: now } as const;
    const items = Array.from({ length: 20 }, (_, k) => tool(`c${k}`));
    store.saveSession("p", () => ({ summary: { ...base, id: "p", title: "Lead", kind: "top" } as SessionSummary, items, options: {} as any }));
    store.saveSession("c", () => ({ summary: { ...base, id: "c", title: "Worker", kind: "subagent", parentId: "p" } as SessionSummary, items, options: {} as any }));
    store.flushSession("p");
    store.flushSession("c");
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ ...store.settings(), helpers: { enabled: true } });
    const prompts: string[] = [];
    const fetch: Fetch = async (_url, init) => {
      prompts.push(JSON.parse(init.body).messages[0].content);
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: `phrase ${prompts.length}` } }] }) };
    };
    mgr = new SessionManager(store);
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), fetch);
    const m = mgr;
    await m.subagents("p");
    await waitFor(async () => (await m.open("c")).summary.batches?.calls === 20);
    expect((await m.open("c")).summary.batches?.phrases).toEqual(["phrase 1", "phrase 2"]);
    expect((await m.open("p")).summary.batches).toBeUndefined();
    expect((await m.subagents("p")).find((r) => r.id === "c")?.summary).toBe("phrase 1, phrase 2");
  });

  it("sums up every subsession's last batch when more end at once than may wait", async () => {
    const store = tempStore();
    const now = Date.now();
    const base = { agentId: "fake", cwd: process.cwd(), origin: "somnio", status: "idle", createdAt: now, updatedAt: now } as const;
    store.saveSession("p", () => ({ summary: { ...base, id: "p", title: "Lead", kind: "top" } as SessionSummary, items: [], options: {} as any }));
    store.flushSession("p");
    const kids = Array.from({ length: 12 }, (_, k) => `c${k}`);
    for (const id of kids) {
      store.saveSession(id, () => ({ summary: { ...base, id, title: id, kind: "subagent", parentId: "p" } as SessionSummary, items: [tool(`${id}a`), tool(`${id}b`)], options: {} as any }));
      store.flushSession(id);
    }
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ ...store.settings(), helpers: { enabled: true } });
    let n = 0;
    const fetch: Fetch = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: `phrase ${++n}` } }] }) };
    };
    mgr = new SessionManager(store);
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), fetch);
    const m = mgr;
    await m.subagents("p");
    for (const id of kids) await waitFor(async () => (await m.open(id)).summary.batches?.calls === 2);
    expect(n).toBe(12);
  });

  it("retries a failing batch a few times, waiting longer each time, then stops", async () => {
    const store = tempStore();
    const now = Date.now();
    const base = { agentId: "fake", cwd: process.cwd(), origin: "somnio", status: "idle", createdAt: now, updatedAt: now } as const;
    store.saveSession("p", () => ({ summary: { ...base, id: "p", title: "Lead", kind: "top" } as SessionSummary, items: [], options: {} as any }));
    store.saveSession("c", () => ({ summary: { ...base, id: "c", title: "Worker", kind: "subagent", parentId: "p" } as SessionSummary, items: [tool("a")], options: {} as any }));
    store.flushSession("p");
    store.flushSession("c");
    store.saveSettings({ ...store.settings(), helpers: { enabled: true } });
    let n = 0;
    const fetch: Fetch = async () => {
      n++;
      return { ok: false, status: 500, text: async () => "down" };
    };
    mgr = new SessionManager(store);
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), fetch);
    const m = mgr;
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      await m.subagents("p");
      await vi.advanceTimersByTimeAsync(10);
      const first = n;
      expect(first).toBeGreaterThan(0);
      // Backoffs of 1, 2 and 4 minutes, then no more timed retries.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(n).toBe(first * 2);
      await vi.advanceTimersByTimeAsync(121_000);
      expect(n).toBe(first * 3);
      await vi.advanceTimersByTimeAsync(241_000);
      expect(n).toBe(first * 4);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(n).toBe(first * 4);
    } finally {
      vi.useRealTimers();
    }
    expect((await m.open("c")).summary.batches).toBeUndefined();
  });
});
