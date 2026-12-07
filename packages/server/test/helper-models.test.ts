import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { FREE_MODELS, FREE_SUPER, Helpers, OPENROUTER_FAST, classifierRoute, llmRoutes, type Fetch, type Run } from "../src/helper-models.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

type Call = { url: string; headers: Record<string, string>; body: any };

/** A fake network: each handler answers the URLs it matches, in order; the calls are recorded. */
function fakeFetch(handlers: [RegExp, (body: any) => { status?: number; json: unknown }][]): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const h = handlers.find(([re]) => re.test(url));
    if (!h) return { ok: false, status: 404, text: async () => "not found" };
    const r = h[1](body);
    const status = r.status ?? 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(r.json) };
  };
  return { fetch, calls };
}

const noPath = { PATH: "" };

describe("helper models", () => {
  it("routes the fast LLM through what the machine has, cloud first", () => {
    expect(llmRoutes("auto", noPath)).toEqual([]);
    expect(llmRoutes(undefined, { ...noPath, GEMINI_API_KEY: "g", OPENROUTER_API_KEY: "o" }).map((r) => r.via)).toEqual(["openrouter", "gemini"]);
    expect(llmRoutes("auto", { ...noPath, OPENROUTER_API_KEY: "o" })[0]!.model).toBe(OPENROUTER_FAST.join(","));
    expect(llmRoutes("z-ai/glm-5.3-flash", noPath)).toEqual([{ via: "openrouter", model: "z-ai/glm-5.3-flash" }]);
    expect(llmRoutes("claude:haiku", noPath)).toEqual([{ via: "claude", model: "haiku" }]);
    expect(llmRoutes("nonsense", noPath)).toEqual([]);
  });

  it("picks Gemini Decisions, then Jev, then the fast LLM to classify", () => {
    const llm = llmRoutes("auto", { ...noPath, OPENROUTER_API_KEY: "o" });
    expect(classifierRoute("auto", { GEMINI_API_KEY: "g", TYPESAFE_API_KEY: "t" }, llm)).toBe("gemini");
    expect(classifierRoute("auto", { TYPESAFE_API_KEY: "t" }, llm)).toBe("jev");
    expect(classifierRoute("auto", {}, llm)).toBe("llm");
    expect(classifierRoute("auto", {}, [])).toBeNull();
    expect(classifierRoute("jev", {}, [])).toBe("jev");
  });

  it("asks OpenRouter with its fallback list and the task in the user turn", async () => {
    const net = fakeFetch([[/openrouter/, () => ({ json: { choices: [{ message: { content: "<think>hm</think>\n Fix Safari export button\n" } }] } })]]);
    const h = new Helpers(() => ({ enabled: true, free: false }), () => ({ ...noPath, OPENROUTER_API_KEY: "or-key" }), net.fetch);
    expect(await h.title("the export button does nothing on safari")).toBe("Fix Safari export button");
    const c = net.calls[0]!;
    expect(c.headers.Authorization).toBe("Bearer or-key");
    expect(c.body.models).toEqual(OPENROUTER_FAST);
    expect(c.body.messages).toHaveLength(1);
    expect(c.body.messages[0].content).toContain("<input>\nthe export button does nothing on safari\n</input>");
  });

  it("falls back to the next route when one fails, ending at the local CLI", async () => {
    const net = fakeFetch([
      [/openrouter/, () => ({ status: 402, json: { error: "no credit" } })],
      [/generativelanguage/, () => ({ status: 500, json: {} })],
    ]);
    const runs: string[][] = [];
    const run: Run = async (cmd, args, input) => (runs.push([cmd, ...args]), input.includes("<input>") ? "Local title\n" : "");
    const env = { ...noPath, OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "g" };
    const h = new Helpers(() => ({ enabled: true, llm: "auto" }), () => env, net.fetch, run);
    // No claude/codex on PATH: nothing local to fall back to.
    await expect(h.ask("t", "x")).rejects.toThrow(/500/);
    const named = new Helpers(() => ({ enabled: true, llm: "claude:haiku" }), () => env, net.fetch, run);
    expect(await named.ask("t", "x")).toEqual({ text: "Local title", engine: "claude:haiku" });
    expect(runs[0]).toEqual(["claude", "-p", "--model", "haiku", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--output-format", "text"]);
  });

  it("classifies with the Decisions API and Jev, and falls back to the LLM", async () => {
    const options = { bugfix: "", feature: "" };
    const gem = fakeFetch([[/decisions/, () => ({ json: { answers: { q: { type: "choice", choice: "bugfix", probabilities: { bugfix: 0.9, feature: 0.1 } } } } })]]);
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, GEMINI_API_KEY: "g" }), gem.fetch);
    expect(await h.classify("Kind?", "fix it", options)).toEqual({ choice: "bugfix", probabilities: { bugfix: 0.9, feature: 0.1 }, engine: "gemini:gemini-decision-1" });
    expect(gem.calls[0]!.body).toMatchObject({ model: "gemini-decision-1", input: "fix it", questions: { q: { type: "choice", instructions: "Kind?", criteria: options } } });

    const jev = fakeFetch([[/typesafe/, () => ({ json: { model: "jev-1.14.0", answers: { q: { type: "choice", choice: "feature" } } } })]]);
    const j = new Helpers(() => ({ enabled: true, classifier: "jev" }), () => ({ ...noPath, TYPESAFE_API_KEY: "t" }), jev.fetch);
    expect((await j.classify("Kind?", "add it", options)).engine).toBe("jev:jev-1.14.0");
    expect(jev.calls[0]!.body).toMatchObject({ model: "jev-latest", state: "add it", questions: { q: { criteria: { bugfix: null, feature: null } } } });

    const down = fakeFetch([
      [/decisions/, () => ({ status: 503, json: {} })],
      [/openrouter/, () => ({ json: { choices: [{ message: { content: "Feature." } }] } })],
    ]);
    const f = new Helpers(() => ({ enabled: true, free: false }), () => ({ ...noPath, GEMINI_API_KEY: "g", OPENROUTER_API_KEY: "o" }), down.fetch);
    expect(await f.classify("Kind?", "add it", options)).toEqual({ choice: "feature", engine: "openrouter:deepseek/deepseek-v4.1-flash" });
  });

  it("tries the free models that passed a task first, then the usual chain", async () => {
    const env = { ...noPath, OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "g" };
    expect(llmRoutes("auto", env, undefined, FREE_MODELS.status).map((r) => r.model)).toEqual([FREE_MODELS.status!.join(","), OPENROUTER_FAST.join(","), "gemini-flash-lite-latest"]);
    // A named model, or no OpenRouter key, leaves free models out.
    expect(llmRoutes("claude:haiku", env, undefined, FREE_MODELS.status)).toEqual([{ via: "claude", model: "haiku" }]);
    expect(llmRoutes("auto", { ...noPath, GEMINI_API_KEY: "g" }, undefined, FREE_MODELS.status).map((r) => r.via)).toEqual(["gemini"]);
    // No free model passed recaps.
    expect(FREE_MODELS.recap).toBeUndefined();

    const net = fakeFetch([[/openrouter/, (body) => ({ json: { choices: [{ message: { content: /Answer with exactly one/.test(body.messages[0].content) ? "bugfix" : '{"title":"Safari export button"}' } }] } })]]);
    const h = new Helpers(() => ({ enabled: true }), () => env, net.fetch);
    expect(await h.title("the export button does nothing on safari")).toBe("Safari export button");
    expect(net.calls[0]!.body.model).toBe(FREE_SUPER);
    // Work tags: the free models go ahead of the paid Decisions API.
    expect((await h.classify("Kind?", "fix it", { bugfix: "", feature: "" }, "topic")).engine).toBe(`openrouter:${FREE_SUPER}`);
    expect(net.calls[1]!.body.models).toEqual(FREE_MODELS.topic);
    expect(net.calls.some((c) => /decisions/.test(c.url))).toBe(false);
    expect(h.status().llm[0]).toBe(`openrouter:${FREE_SUPER}`);
    expect(h.status().classifier).toBe(`openrouter:${FREE_MODELS.topic![0]}`);

    // Turned off, the usual chain runs.
    const off = fakeFetch([[/openrouter/, () => ({ json: { choices: [{ message: { content: '{"title":"Paid title"}' } }] } })]]);
    const o = new Helpers(() => ({ enabled: true, free: false }), () => env, off.fetch);
    expect(await o.title("x")).toBe("Paid title");
    expect(off.calls[0]!.body.models).toEqual(OPENROUTER_FAST);
  });

  it("falls back from a rate-limited free model to the next route", async () => {
    const net = fakeFetch([[/openrouter/, (body) => (body.model === FREE_SUPER ? { status: 429, json: { error: "rate-limited" } } : { json: { choices: [{ message: { content: '{"title":"Paid title"}' } }] } })]]);
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    expect(await h.title("x")).toBe("Paid title");
    expect(net.calls.map((c) => c.body.model ?? "fallback")).toEqual([FREE_SUPER, FREE_SUPER, "fallback"]);
  });

  it("reports the routes it would use", () => {
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, GEMINI_API_KEY: "g" }));
    expect(h.status()).toEqual({ enabled: true, llm: ["gemini:gemini-flash-lite-latest"], classifier: "gemini:gemini-decision-1" });
    expect(new Helpers(() => undefined, () => noPath).status()).toEqual({ enabled: false, llm: [], classifier: null });
  });
});

describe("session titles and tags", () => {
  let mgr: SessionManager | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
  });

  function setup(enabled: boolean) {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveSettings({ helpers: { enabled, free: false } });
    const net = fakeFetch([
      [/openrouter/, (body) => ({ json: { choices: [{ message: { content: /what these tool calls accomplished/.test(body.messages[0].content) ? "Wrote hello.txt." : "Fix Safari export" } }] } })],
      [/decisions/, () => ({ json: { answers: { q: { type: "choice", choice: "bugfix" } } } })],
    ]);
    mgr = new SessionManager(store);
    mgr.helpers = new Helpers(() => store.settings().helpers, () => ({ ...noPath, OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "g" }), net.fetch);
    return { m: mgr, net };
  }

  it("titles and tags a new Somnio session when helpers are on", async () => {
    const { m } = setup(true);
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "the export button does nothing on safari" });
    expect(s.title).toBe("the export button does nothing on safari");
    const o = await waitFor(async () => {
      const x = (await m.open(s.id)).summary;
      return x.topic && x.title === "Fix Safari export" ? x : null;
    });
    expect(o.topic).toBe("bugfix");
  });

  it("labels the calls a turn made, once, and not while summaries are off", async () => {
    const { m, net } = setup(true);
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "use a tool", mode: "yolo" });
    const tool = await waitFor(async () => {
      const t = (await m.open(s.id)).items.find((i) => i.type === "tool");
      return t?.type === "tool" && t.summary ? t : null;
    });
    expect(tool.summary).toBe("Wrote hello.txt");
    const asks = net.calls.filter((c) => /what these tool calls accomplished/.test(c.body.messages?.[0]?.content ?? ""));
    expect(asks).toHaveLength(1);
    expect(asks[0]!.body.messages[0].content).toContain("Write hello.txt");
    await m.shutdown();

    const off = setup(true);
    off.m["store"].saveSettings({ toolSummaries: false });
    const t = await off.m.create({ agentId: "fake", cwd: process.cwd(), prompt: "use a tool", mode: "yolo" });
    await waitFor(async () => ((await off.m.open(t.id)).summary.status === "idle" ? true : null));
    await new Promise((r) => setTimeout(r, 100));
    expect(off.net.calls.some((c) => /what these tool calls accomplished/.test(c.body.messages?.[0]?.content ?? ""))).toBe(false);
  });

  it("keeps a title the user set and does nothing while off", async () => {
    const on = setup(true);
    const s = await on.m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello", title: "Mine" });
    await waitFor(async () => (await on.m.open(s.id)).summary.topic);
    expect((await on.m.open(s.id)).summary.title).toBe("Mine");
    await on.m.shutdown();

    const off = setup(false);
    const t = await off.m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello" });
    await new Promise((r) => setTimeout(r, 200));
    expect(off.net.calls).toEqual([]);
    expect((await off.m.open(t.id)).summary.title).toBe("hello");
  });
});
