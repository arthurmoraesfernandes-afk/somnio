import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HELPER_AUTOMATIONS, HELPER_PROMPTS, helperAutomationOn, type TranscriptItem } from "@somnio/protocol";

import { conversationText, lastTurn, prTexts, safeBranch, turnState, usableSuggestion } from "../src/helper-automations.js";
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
});
