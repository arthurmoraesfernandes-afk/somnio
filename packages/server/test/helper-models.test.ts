import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FREE_MODELS, FREE_SUPER, HY4_FLASH, Helpers, OPENROUTER_FAST, PAID_MODELS, classifierRoute, llmRoutes, paidModels, type Fetch, type Run } from "../src/helper-models.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

type Call = { url: string; headers: Record<string, string>; body: any };

/** A fake network: each handler answers the URLs it matches, in order; the calls are recorded. */
function fakeFetch(handlers: [RegExp, (body: any) => { status?: number; json: unknown; headers?: Record<string, string> }][]): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const h = handlers.find(([re]) => re.test(url));
    if (!h) return { ok: false, status: 404, text: async () => "not found" };
    const r = h[1](body);
    const status = r.status ?? 200;
    const headers = r.headers ?? {};
    return { ok: status < 400, status, text: async () => JSON.stringify(r.json), headers: { get: (n: string) => headers[n] ?? null } };
  };
  return { fetch, calls };
}

const noPath = { PATH: "" };
const DEEPSEEK = "deepseek/deepseek-v4.1-flash";

describe("helper models", () => {
  it("routes the fast LLM through what the machine has, cloud first", () => {
    expect(llmRoutes("auto", noPath)).toEqual([]);
    expect(llmRoutes(undefined, { ...noPath, GEMINI_API_KEY: "g", OPENROUTER_API_KEY: "o" }).map((r) => r.via)).toEqual(["openrouter", "openrouter", "gemini"]);
    expect(llmRoutes("auto", { ...noPath, OPENROUTER_API_KEY: "o" })[0]!.model).toBe([HY4_FLASH, DEEPSEEK].join(","));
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
    expect(c.body.models).toEqual([HY4_FLASH, DEEPSEEK]);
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
    expect(await f.classify("Kind?", "add it", options)).toEqual({ choice: "feature", engine: `openrouter:${HY4_FLASH}` });
  });

  it("tries the free models that passed a task first, then the usual chain", async () => {
    const env = { ...noPath, OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "g" };
    expect(llmRoutes("auto", env, undefined, FREE_MODELS.status, "status").map((r) => r.model)).toEqual([FREE_MODELS.status!.join(","), PAID_MODELS.status!.join(","), "z-ai/glm-5.3-flash", "gemini-flash-lite-latest"]);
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
    expect(off.calls[0]!.body.models).toEqual(paidModels("title").head);
  });

  it("falls back from a rate-limited free model to the next route", async () => {
    const net = fakeFetch([[/openrouter/, (body) => (body.model === FREE_SUPER ? { status: 429, json: { error: "rate-limited" } } : { json: { choices: [{ message: { content: '{"title":"Paid title"}' } }] } })]]);
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    expect(await h.title("x")).toBe("Paid title");
    // One free request: a rate limit is the route's failure, not a reason to ask it again with reasoning on.
    expect(net.calls.map((c) => c.body.model ?? "fallback")).toEqual([FREE_SUPER, "fallback"]);
  });

  describe("free models down or limited: every task falls through per call", () => {
    const env = { ...noPath, OPENROUTER_API_KEY: "o" };
    const isFreeCall = (body: any) => String(body.model ?? body.models?.[0]).endsWith(":free");
    const paid = (body: any) => ({ json: { choices: [{ message: { content: /Answer with exactly one/.test(body.messages[0].content) ? "bugfix" : "Ran the tests" } }] } });
    // What OpenRouter sends when a free model can't serve: as an HTTP status before dispatch, or in a
    // 200 body once the request was dispatched (docs: api_reference/errors-and-debugging, mid-stream errors).
    const kinds: [string, { status?: number; json: unknown }][] = [
      ["429 upstream rate limit", { status: 429, json: { error: { code: 429, message: "Provider returned error", metadata: { raw: "nvidia/nemotron-3.5-super-vl:free is temporarily rate-limited upstream", provider_name: "Nvidia", error_type: "rate_limit_exceeded" } } } }],
      ["429 free per-minute limit", { status: 429, json: { error: { code: 429, message: "Rate limit exceeded: free-models-per-min." } } }],
      ["503 provider overloaded", { status: 503, json: { error: { code: 503, message: "Provider overloaded", metadata: { error_type: "provider_overloaded" } } } }],
      ["502 provider unavailable", { status: 502, json: { error: { code: 502, message: "Provider returned error", metadata: { error_type: "provider_unavailable" } } } }],
      ["404 no endpoints", { status: 404, json: { error: { code: 404, message: "No endpoints found for nvidia/nemotron-3.5-super-vl:free." } } }],
      ["404 not free any more", { status: 404, json: { error: { code: 404, message: "This model is unavailable for free. The paid version is available now" } } }],
      ["402 no credit", { status: 402, json: { error: { code: 402, message: "Insufficient credits" } } }],
      ["200 with an error body", { json: { id: "gen-1", error: { code: 429, message: "Rate limit exceeded", metadata: { error_type: "rate_limit_exceeded" } } } }],
      ["200 with a failed choice", { json: { id: "gen-1", choices: [{ finish_reason: "error", message: { role: "assistant", content: null }, error: { code: 502, message: "Provider disconnected" } }] } }],
    ];
    for (const [kind, failure] of kinds)
      it(`${kind}: the paid route answers the same call, the free route waits its turn, nothing stays disabled`, async () => {
        const net = fakeFetch([[/openrouter/, (body) => (isFreeCall(body) ? failure : paid(body))]]);
        const h = new Helpers(() => ({ enabled: true }), () => env, net.fetch);
        expect(await h.toolSummary(["- npm test"])).toBe("Ran the tests");
        expect(net.calls.map((c) => c.body.model ?? c.body.models[0])).toEqual([FREE_SUPER, HY4_FLASH]);
        // The next task goes straight to the paid route; free is not treated as the daily cap.
        net.calls.length = 0;
        expect(await h.title("x")).toBe("Ran the tests");
        expect((await h.classify("Kind?", "fix it", { bugfix: "", feature: "" }, "topic")).choice).toBe("bugfix");
        expect(net.calls.some((c) => isFreeCall(c.body))).toBe(false);
        expect(h.status().llm[0]).toBe(`openrouter:${FREE_SUPER}`);
        expect(h.status().failed).toBeUndefined();
        // Back off ends: the free route is first again.
        const real = Date.now;
        Date.now = () => real() + 11 * 60_000;
        try {
          net.calls.length = 0;
          await h.toolSummary(["- npm test"]);
          expect(net.calls[0]!.body.model ?? net.calls[0]!.body.models[0]).toBe(FREE_SUPER);
        } finally {
          Date.now = real;
        }
      });

    it("every automation reaches the paid route when the free one fails", async () => {
      const net = fakeFetch([[/openrouter/, (body) => (isFreeCall(body) ? { status: 503, json: { error: { code: 503, message: "down" } } } : { json: { choices: [{ message: { content: /Answer with exactly one/.test(body.messages[0].content) ? "bugfix" : '{"title":"T","body":"B","branch":"fix-it","state":"done","detail":"d","isNewTopic":true}' } }] } })]]);
      const ids = Object.keys(FREE_MODELS) as (keyof typeof FREE_MODELS)[];
      for (const id of ids) {
        const h = new Helpers(() => ({ enabled: true, automations: { dictation: true } }), () => env, net.fetch);
        net.calls.length = 0;
        const r = id === "topic" ? (await h.classify("Kind?", "x", { bugfix: "", feature: "" }, id)).engine : (await h.ask("Do it", "x", 50, undefined, id)).engine;
        expect(r, id).not.toMatch(/:free$/);
        expect(isFreeCall(net.calls[0]!.body), id).toBe(true);
      }
    });

    it("a free model that hangs hands the call to the next route", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const fetch: Fetch = async (_url, init) => {
          const body = JSON.parse(init.body);
          if (isFreeCall(body)) return new Promise(() => undefined);
          return { ok: true, status: 200, text: async () => JSON.stringify(paid(body).json) };
        };
        const h = new Helpers(() => ({ enabled: true }), () => env, fetch);
        const p = h.toolSummary(["- npm test"]);
        await vi.advanceTimersByTimeAsync(16_000);
        expect(await p).toBe("Ran the tests");
      } finally {
        vi.useRealTimers();
      }
    });

    it("free and paid both failing fall through to the plan", async () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-plan-"));
      for (const f of ["claude", "claude.cmd"]) fs.writeFileSync(path.join(bin, f), "", { mode: 0o755 });
      const net = fakeFetch([[/openrouter/, (body) => (isFreeCall(body) ? { status: 429, json: { error: { code: 429, message: "rate-limited upstream" } } } : { status: 402, json: { error: { code: 402, message: "Insufficient credits" } } })]]);
      const run: Run = async (command) => (command === "claude" ? "Ran the tests" : "");
      const h = new Helpers(() => ({ enabled: true }), () => ({ ...env, PATH: bin, PATHEXT: ".CMD;.EXE" }), net.fetch, run);
      expect(await h.toolSummary(["- npm test"], "claude")).toBe("Ran the tests");
    });

    it("still retries with minimal reasoning when a model refuses to turn reasoning off", async () => {
      const net = fakeFetch([[/openrouter/, (body) => (body.reasoning.effort === "none" ? { status: 400, json: { error: { code: 400, message: "Reasoning is mandatory for this endpoint and cannot be disabled." } } } : paid(body))]]);
      const h = new Helpers(() => ({ enabled: true, llm: "z-ai/glm-5.3-flash" }), () => env, net.fetch);
      expect(await h.toolSummary(["- npm test"])).toBe("Ran the tests");
      expect(net.calls.map((c) => c.body.reasoning.effort)).toEqual(["none", "minimal"]);
    });

    it("shows which automation failed on every route until it next works", async () => {
      let down = true;
      const net = fakeFetch([[/openrouter/, (body) => (down ? { status: 503, json: { error: { code: 503, message: "all down" } } } : paid(body))]]);
      const h = new Helpers(() => ({ enabled: true }), () => env, net.fetch);
      await expect(h.toolSummary(["- npm test"])).rejects.toThrow(/503/);
      expect(h.status().failed?.toolLabels).toMatch(/503/);
      down = false;
      const real = Date.now;
      Date.now = () => real() + 11 * 60_000;
      try {
        expect(await h.toolSummary(["- npm test"])).toBe("Ran the tests");
      } finally {
        Date.now = real;
      }
      expect(h.status().failed).toBeUndefined();
    });
  });

  it("puts Hy4 Flash and DeepSeek V4.1 Flash ahead of the plan, then the rest of the paid routes", () => {
    // claude and codex on PATH: empty executables, never run here.
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-plan-"));
    for (const n of ["claude", "codex"]) for (const f of [n, `${n}.cmd`]) fs.writeFileSync(path.join(bin, f), "", { mode: 0o755 });
    const env = { PATH: "", OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "g" };
    // Every task's paid list has both, whatever the benchmark table lists first.
    for (const task of Object.keys(PAID_MODELS)) expect(paidModels(task).head).toEqual(expect.arrayContaining([HY4_FLASH, DEEPSEEK]));
    expect(paidModels("retitle").head).toEqual(["qwen/qwen4-35b-a3b", HY4_FLASH, DEEPSEEK]);
    expect(paidModels("toolLabels").head).toEqual([HY4_FLASH, "inclusionai/ling-3.0-flash", "z-ai/glm-5.3-flash", DEEPSEEK]);
    expect(paidModels("dictation")).toEqual({ head: [], tail: OPENROUTER_FAST });
    // At most three models per OpenRouter request.
    const tl = llmRoutes("auto", env, undefined, undefined, "toolLabels").filter((r) => r.via === "openrouter");
    expect(tl.map((r) => r.model.split(",").length)).toEqual([3, 1]);
    const free = FREE_MODELS.title;
    for (const list of Object.values(PAID_MODELS)) expect(list).not.toContain("qwen/qwen3.7-flash");
    const models = (r: ReturnType<typeof llmRoutes>) => r.map((x) => (x.via === "openrouter" ? x.model : `${x.via}:${x.model}`));
    // Local plan routes need claude/codex on PATH: fake ones.
    const withPlan = { ...env, PATH: bin, PATHEXT: ".CMD;.EXE" };
    const auto = models(llmRoutes("auto", withPlan, { prefer: "claude" }, free, "title"));
    const iClaude = auto.indexOf("claude:haiku");
    expect(iClaude).toBeGreaterThan(0);
    {
      expect(auto.slice(0, 2)).toEqual([free!.join(","), paidModels("title").head.join(",")]);
      expect(auto.indexOf("codex:gpt-6-luna")).toBeGreaterThan(iClaude);
      expect(auto.indexOf("tencent/hy4-flash,deepseek/deepseek-v4.1-flash")).toBeLessThan(iClaude);
      expect(iClaude).toBeLessThan(auto.indexOf("z-ai/glm-5.3-flash"));
      expect(iClaude).toBeLessThan(auto.indexOf("gemini:gemini-flash-lite-latest"));
      // preferPlan off: the plan goes last.
      const last = models(llmRoutes("auto", withPlan, undefined, free, "title"));
      expect(last.slice(-2)).toEqual(["claude:haiku", "codex:gpt-6-luna"]);
    }
  });

  it("skips every free route until the reset time once the free daily cap is spent", async () => {
    const reset = Date.now() + 3 * 3_600_000;
    const cap = { status: 429, headers: { "X-RateLimit-Reset": String(reset) }, json: { error: { code: 429, message: "Rate limit exceeded: free-models-per-day", metadata: { limit_source: "openrouter_free_tier_daily" } } } };
    const net = fakeFetch([[/openrouter/, (body) => (String(body.model ?? body.models?.[0]).endsWith(":free") ? cap : { json: { choices: [{ message: { content: /Answer with exactly one/.test(body.messages[0].content) ? "bugfix" : '{"title":"Paid title"}' } }] } })]]);
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    expect(await h.title("x")).toBe("Paid title");
    // One free request (no reasoning retry), then the paid route.
    expect(net.calls.map((c) => c.body.model ?? c.body.models[0])).toEqual([FREE_SUPER, HY4_FLASH]);
    // Another task whose free models differ: no free request at all while capped.
    net.calls.length = 0;
    expect((await h.classify("Kind?", "fix it", { bugfix: "", feature: "" }, "topic")).engine).toBe(`openrouter:${HY4_FLASH}`);
    expect(net.calls.some((c) => String(c.body.model ?? c.body.models?.[0]).endsWith(":free"))).toBe(false);
    expect(h.status().llm.some((l) => l.endsWith(":free"))).toBe(false);
    // After the reset time the free models are back.
    const later = Date.now() + 4 * 3_600_000;
    const real = Date.now;
    Date.now = () => later;
    try {
      net.calls.length = 0;
      expect(h.status().llm[0]).toBe(`openrouter:${FREE_SUPER}`);
      await h.title("x");
      expect(net.calls[0]!.body.model).toBe(FREE_SUPER);
    } finally {
      Date.now = real;
    }
  });

  it("takes the reset from the error body, or waits for midnight UTC, and a plain 429 only backs off that route", async () => {
    const bodyReset = Date.now() + 2 * 3_600_000;
    const net = fakeFetch([[/openrouter/, (body) => (String(body.model ?? body.models?.[0]).endsWith(":free") ? { status: 429, json: { error: { message: "free-models-per-day", metadata: { headers: { "X-RateLimit-Reset": String(bodyReset) } } } } } : { json: { choices: [{ message: { content: '{"title":"T"}' } }] } })]]);
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), net.fetch);
    await h.title("x");
    const at = (ms: number) => {
      const real = Date.now;
      Date.now = () => ms;
      try {
        return h.status().llm[0]!.endsWith(":free");
      } finally {
        Date.now = real;
      }
    };
    expect(at(bodyReset - 1000)).toBe(false);
    expect(at(bodyReset + 1000)).toBe(true);

    const noTime = fakeFetch([[/openrouter/, (body) => (String(body.model ?? body.models?.[0]).endsWith(":free") ? { status: 429, json: { error: "openrouter_free_tier_daily" } } : { json: { choices: [{ message: { content: '{"title":"T"}' } }] } })]]);
    const g = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), noTime.fetch);
    await g.title("x");
    const midnight = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000;
    const real = Date.now;
    Date.now = () => midnight + 1000;
    try {
      expect(g.status().llm[0]!.endsWith(":free")).toBe(true);
    } finally {
      Date.now = real;
    }
    expect(g.status().llm[0]!.endsWith(":free")).toBe(false);

    // A 429 that is not the daily cap (per-minute) leaves the free models in line.
    const minute = fakeFetch([[/openrouter/, (body) => (String(body.model ?? body.models?.[0]).endsWith(":free") ? { status: 429, json: { error: "free-models-per-min" } } : { json: { choices: [{ message: { content: '{"title":"T"}' } }] } })]]);
    const m = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), minute.fetch);
    await m.title("x");
    expect(m.status().llm[0]).toBe(`openrouter:${FREE_SUPER}`);

    // Free off and only free named by hand: say why instead of "no helper model".
    const only = new Helpers(() => ({ enabled: true, llm: `openrouter:${FREE_SUPER}` }), () => ({ ...noPath, OPENROUTER_API_KEY: "o" }), noTime.fetch);
    await expect(only.title("x")).rejects.toThrow(/429/);
    await expect(only.title("x")).rejects.toThrow(/free daily cap is spent until/);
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
