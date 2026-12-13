import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { modelKey } from "@somnio/protocol";
import type { CuratedModel } from "@somnio/protocol";

import { buildHub, CURATED, findModel, fromHuggingFace, fromOpenRouter, ModelHubService, paramCount } from "../src/model-hub";
import { PriceIndex } from "../src/prices";

const OR = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "models", "openrouter.json"), "utf8")).data as Record<string, any>[];
const AT = Date.parse("2026-12-10T12:00:00Z");

const curated: { version: string; models: CuratedModel[] } = {
  version: "2026-12-13",
  models: [
    {
      key: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      vendor: "anthropic",
      family: "Claude Opus",
      ids: ["claude-opus-5-5", "claude-opus-5-5-20261001"],
      aliases: ["opus"],
      knowledgeCutoff: { value: "2026-03", source: "Anthropic models overview", url: "https://example.test/models", asOf: "2026-12-13" },
      contextWindow: { value: 500000, source: "Anthropic models overview", asOf: "2026-12-13" },
      benchmarks: [{ name: "SWE-bench Verified", score: 90, unit: "%", source: "Anthropic", asOf: "2026-10-01" }],
      links: [{ label: "Models overview", url: "https://example.test/models" }],
    },
  ],
};

describe("modelKey", () => {
  it("folds maker, variant, effort tag, dots and case", () => {
    expect(modelKey("openrouter/anthropic/claude-opus-5.5:batch")).toBe("claude-opus-5-5");
    expect(modelKey("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(modelKey("Claude_Opus 5.5")).toBe("claude-opus-5-5");
    expect(modelKey("~google/gemini-hydrogen-latest")).toBe("gemini-hydrogen-latest");
  });
});

describe("fromOpenRouter", () => {
  it("turns catalog fields into sourced facts", () => {
    const m = OR.find((x) => x.id === "openai/gpt-6.3-astra")!;
    const { facts, benchmarks, links } = fromOpenRouter(m, "2026-12-10");
    expect(facts.contextWindow?.value).toBe(m.context_length);
    expect(facts.contextWindow?.source).toBe("OpenRouter");
    expect(facts.contextWindow?.asOf).toBe("2026-12-10");
    expect(facts.pricing?.value.input).toBe(8);
    expect(facts.pricing?.value.output).toBe(40);
    expect(facts.pricing?.value.cacheRead).toBe(0.4);
    expect(facts.pricing?.value.note).toMatch(/over 272K input tokens: \$16\/\$60/);
    expect(facts.efforts?.value).toContain("xhigh");
    expect(facts.tools?.value).toBe(true);
    expect(facts.released?.source).toMatch(/date listed/);
    expect(links[0]!.url).toBe("https://openrouter.ai/openai/gpt-6.3-astra");
    for (const b of benchmarks) {
      expect(b.source).toBeTruthy();
      expect(b.asOf).toBe("2026-12-10");
    }
  });

  it("leaves a router's zero price unknown", () => {
    const { facts } = fromOpenRouter(OR.find((x) => x.id === "openrouter/auto")!, "2026-12-10");
    expect(facts.pricing).toBeUndefined();
  });
});

describe("buildHub", () => {
  const agents = [
    { agent: "claude", name: "Claude Code", models: [{ id: "default", label: "Default", resolved: "claude-opus-5-5" }, { id: "opus", label: "Opus" }, { id: "sonnet[1m]", label: "Sonnet 1M" }, { id: "auto", label: "Auto" }] },
    { agent: "opencode", name: "OpenCode", models: [{ id: "openrouter/anthropic/claude-opus-5.5", label: "Claude Opus 5.5" }, { id: "openrouter/openai/gpt-6.3-astra", label: "GPT-6.3 Astra" }, { id: "openrouter/~google/gemini-hydrogen-latest", label: "Gemini Hydrogen Latest" }] },
    { agent: "gemini", name: "Gemini CLI", models: [{ id: "pro", label: "pro" }] },
  ];
  const hub = buildHub({ agents, openrouter: { at: AT, models: OR }, curated, today: "2026-12-13" });
  const byKey = new Map(hub.models.map((m) => [m.key, m]));

  it("merges one model from every agent and source under one key", () => {
    const opus = byKey.get("claude-opus-5-5")!;
    expect(opus.runners).toEqual([
      { agent: "claude", model: "default" },
      { agent: "claude", model: "opus" },
      { agent: "opencode", model: "openrouter/anthropic/claude-opus-5.5" },
    ]);
    expect(opus.sources).toEqual(["curated", "openrouter", "cli"]);
    expect(opus.openrouterId).toBe("anthropic/claude-opus-5.5");
  });

  it("prefers curated figures and keeps OpenRouter's for the rest", () => {
    const opus = byKey.get("claude-opus-5-5")!;
    expect(opus.contextWindow).toEqual({ value: 500000, source: "Anthropic models overview", asOf: "2026-12-13" });
    expect(opus.knowledgeCutoff?.value).toBe("2026-03");
    expect(opus.pricing?.source).toBe("OpenRouter");
    expect(opus.benchmarks[0]!.name).toBe("SWE-bench Verified");
    expect(opus.links.map((l) => l.label)).toEqual(["Models overview", "OpenRouter"]);
  });

  it("only matches an alias for its own vendor's CLI", () => {
    // Gemini CLI's "pro" is not Claude's alias, and unknown to the catalogs: its own entry.
    expect(byKey.get("claude-opus-5-5")!.runners.some((r) => r.agent === "gemini")).toBe(false);
    expect(byKey.get("pro")?.runners).toEqual([{ agent: "gemini", model: "pro" }]);
  });

  it("drops setting names a CLI doesn't resolve", () => {
    expect(byKey.has("auto")).toBe(false);
    expect(byKey.has("default")).toBe(false);
  });

  it("keeps a model only an agent lists, with unknown facts", () => {
    const sonnet = byKey.get("sonnet")!;
    expect(sonnet.runners).toEqual([{ agent: "claude", model: "sonnet[1m]" }]);
    expect(sonnet.contextWindow).toBeUndefined();
    expect(sonnet.pricing).toBeUndefined();
    expect(sonnet.vendor).toBe("anthropic");
  });

  it("runs a \"~latest\" pointer as the model it points at", () => {
    expect(byKey.get("gemini-4-hydrogen")?.runners).toEqual([{ agent: "opencode", model: "openrouter/~google/gemini-hydrogen-latest" }]);
    expect(byKey.has("gemini-hydrogen-latest")).toBe(false);
  });

  it("shows only runnable models unless the scope is all", () => {
    expect(byKey.has("gpt-6-3-astra")).toBe(true);
    expect(hub.models.some((m) => !m.runners.length)).toBe(false);
    const all = buildHub({ agents, openrouter: { at: AT, models: OR }, curated, scope: "all", today: "2026-12-13" });
    expect(all.models.find((m) => m.key === "qwen4-35b-a3b")?.runners).toEqual([]);
    expect(all.models.find((m) => m.key === "gemini-4-hydrogen")!.aliases).toContain("google/gemini-hydrogen-latest");
    // ":batch" twins fold in; "~latest" pointers aren't models of their own.
    expect(all.models.filter((m) => m.key.startsWith("claude-opus-5-5"))).toHaveLength(1);
    expect(all.models.some((m) => m.key === "gemini-hydrogen-latest")).toBe(false);
  });

  it("reports each source", () => {
    expect(hub.dataset).toBe("2026-12-13");
    expect(hub.sources.map((s) => [s.id, s.ok])).toEqual([
      ["cli", true],
      ["openrouter", true],
      ["curated", true],
    ]);
    const down = buildHub({ agents: [], openrouter: { at: 0, models: [], error: "offline" }, curated, today: "2026-12-13" });
    expect(down.sources.find((s) => s.id === "openrouter")).toMatchObject({ ok: false, error: "offline" });
    expect(down.models).toEqual([]);
  });
});

describe("curated dataset", () => {
  it("sources and dates every figure", () => {
    const sourced = (v: any) => typeof v?.source === "string" && v.source && /^\d{4}-\d{2}-\d{2}$/.test(v.asOf);
    expect(CURATED.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const keys = new Set<string>();
    for (const m of CURATED.models) {
      expect(m.key && m.name && m.vendor, JSON.stringify(m).slice(0, 80)).toBeTruthy();
      expect(keys.has(modelKey(m.key)), m.key).toBe(false);
      keys.add(modelKey(m.key));
      for (const [k, v] of Object.entries(m)) {
        if (["key", "name", "vendor", "family", "ids", "aliases", "links", "benchmarks"].includes(k)) continue;
        expect(sourced(v), `${m.key}.${k}`).toBe(true);
      }
      for (const b of m.benchmarks ?? []) expect(sourced(b) && Number.isFinite(b.score), `${m.key} ${b.name}`).toBe(true);
      for (const l of m.links ?? []) expect(l.url, `${m.key} link`).toMatch(/^https:\/\//);
    }
  });
});

describe("Hugging Face", () => {
  const card = { private: false, gated: false, tags: ["license:apache-2.0"], safetensors: { total: 480_000_000_000 }, config: { architectures: ["Qwen3MoeForCausalLM"], model_type: "qwen3_moe" } };

  it("reads license, parameters and architecture", () => {
    const f = fromHuggingFace(card, "Qwen/Qwen3-Coder", "2026-12-13");
    expect(f.license?.value).toBe("apache-2.0");
    expect(f.parameters?.value).toBe("480B");
    expect(f.architecture?.value).toBe("Qwen3MoeForCausalLM (qwen3_moe)");
    expect(f.openWeights?.value).toBe(true);
    expect(f.license?.url).toBe("https://huggingface.co/Qwen/Qwen3-Coder");
    expect(paramCount(7_615_616_512)).toBe("7.62B");
  });

  it("fetches a card once per model page and caches it", async () => {
    const qwen = OR.find((x) => x.hugging_face_id)!;
    let calls = 0;
    const fetchImpl = (async (url: string) => {
      calls++;
      expect(url).toBe(`https://huggingface.co/api/models/${qwen.hugging_face_id}`);
      return new Response(JSON.stringify(card), { status: 200 });
    }) as unknown as typeof fetch;
    const svc = new ModelHubService({
      openrouter: { ready: async () => undefined, all: () => ({ at: AT, models: OR }), invalidate: () => undefined },
      agents: async () => [],
      fetchImpl,
      curated: { version: "2026-12-13", models: [] },
    });
    const page = await svc.details(qwen.id);
    expect(page?.parameters?.value).toBe("480B");
    expect(page?.sources).toContain("huggingface");
    expect(page?.links.some((l) => l.label === "Hugging Face")).toBe(true);
    await svc.details(qwen.id);
    expect(calls).toBe(1);
    expect(await svc.details("no-such-model")).toBeNull();
  });

  it("stays off the network when offline", async () => {
    const svc = new ModelHubService({
      openrouter: { ready: async () => Promise.reject(new Error("network")), all: () => ({ at: AT, models: OR }), invalidate: () => undefined },
      agents: async () => [{ agent: "claude", models: [{ id: "claude-opus-5-5", label: "Opus" }] }],
      fetchImpl: (() => Promise.reject(new Error("network"))) as unknown as typeof fetch,
      offline: true,
    });
    const hub = await svc.hub();
    expect(hub.models.map((m) => m.key)).toContain("claude-opus-5-5");
    expect(hub.sources.find((s) => s.id === "openrouter")?.ok).toBe(false);
  });
});

describe("review fixes", () => {
  const raw = (id: string, prompt: string, extra: Record<string, unknown> = {}) => ({ id, name: id, created: 1790000000, context_length: 1000, architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt, completion: prompt }, top_provider: {}, supported_parameters: [], ...extra });
  const empty = { version: "2026-12-13", models: [] as CuratedModel[] };

  it("keeps two makers' models with one short name apart", () => {
    const hub = buildHub({
      agents: [{ agent: "opencode", models: [{ id: "openrouter/maker-b/shared", label: "B" }, { id: "openrouter/maker-a/shared", label: "A" }, { id: "shared", label: "bare" }] }],
      openrouter: { at: AT, models: [raw("maker-a/shared", "0.000001"), raw("maker-b/shared", "0.000002")] },
      curated: empty,
      today: "2026-12-13",
    });
    const a = hub.models.find((m) => m.openrouterId === "maker-a/shared")!;
    const b = hub.models.find((m) => m.openrouterId === "maker-b/shared")!;
    expect(a.key).not.toBe(b.key);
    expect(a.runners.map((r) => r.model)).toEqual(["openrouter/maker-a/shared"]);
    expect(b.runners.map((r) => r.model)).toEqual(["openrouter/maker-b/shared"]);
    expect(b.pricing?.value.input).toBe(2);
    // The bare short name is ambiguous: it resolves to neither.
    expect(hub.models.find((m) => m.runners.some((r) => r.model === "shared"))?.key).not.toBe(a.key);
    expect(hub.models.find((m) => m.runners.some((r) => r.model === "shared"))?.key).not.toBe(b.key);
  });

  it("opens what an agent runs, and keeps a qualified openrouter/auto", () => {
    const geminiPro: CuratedModel = { key: "gemini-3-1-pro-preview", name: "Gemini 3.1 Pro Preview", vendor: "google", ids: ["gemini-3.1-pro-preview"] };
    const hub = buildHub({
      agents: [
        { agent: "gemini", models: [{ id: "auto", label: "Auto", resolved: "gemini-3.1-pro-preview" }] },
        { agent: "openrouter", models: [{ id: "openrouter/auto", label: "Auto Router" }] },
      ],
      openrouter: { at: AT, models: OR },
      curated: { version: "2026-12-13", models: [geminiPro] },
      today: "2026-12-13",
    });
    expect(hub.models.find((m) => m.key === "gemini-3-1-pro-preview")?.runners).toEqual([{ agent: "gemini", model: "auto" }]);
    expect(hub.models.find((m) => m.openrouterId === "openrouter/auto")?.runners).toEqual([{ agent: "openrouter", model: "openrouter/auto" }]);
    expect(findModel(hub.models, "auto", "gemini")?.key).toBe("gemini-3-1-pro-preview");
    expect(findModel(hub.models, "openrouter/auto", "openrouter")?.openrouterId).toBe("openrouter/auto");
    // Without the agent, a bare setting name names nothing.
    expect(findModel(hub.models, "auto")).toBeUndefined();
  });

  it("drops an alias two curated models claim", () => {
    const m = (key: string): CuratedModel => ({ key, name: key, vendor: "google", ids: [key], aliases: ["flash"] });
    const hub = buildHub({ agents: [{ agent: "gemini", models: [{ id: "flash", label: "flash" }] }], openrouter: { at: 0, models: [] }, curated: { version: "2026-12-13", models: [m("flash-a"), m("flash-b")] }, scope: "all", today: "2026-12-13" });
    expect(hub.models.find((x) => x.key === "flash-a")!.runners).toEqual([]);
    expect(hub.models.find((x) => x.key === "flash-b")!.runners).toEqual([]);
    expect(hub.models.find((x) => x.key === "flash-a")!.aliases).toEqual([]);
  });

  it("keeps a variant listed without its base", () => {
    const hub = buildHub({ agents: [], openrouter: { at: AT, models: [raw("maker/solo:free", "0")] }, curated: empty, scope: "all", today: "2026-12-13" });
    const solo = hub.models.find((m) => m.key === "solo")!;
    expect(solo.pricing?.value).toEqual({ input: 0, output: 0 });
    expect(solo.contextWindow?.value).toBe(1000);
  });

  it("keeps the last good catalog's date and reports a failed refresh", async () => {
    let fail = false;
    const prices = new PriceIndex((async () => {
      if (fail) throw new Error("offline");
      return new Response(JSON.stringify({ data: OR }), { status: 200 });
    }) as unknown as typeof fetch);
    await prices.ready(5000);
    const at = prices.all().at;
    expect(at).toBeGreaterThan(0);
    fail = true;
    const svc = new ModelHubService({ openrouter: prices, agents: async () => [], curated: empty, fetchImpl: (() => Promise.reject(new Error("no"))) as unknown as typeof fetch });
    const hub = await svc.hub("all", true);
    expect(prices.all().at).toBe(at);
    const src = hub.sources.find((s) => s.id === "openrouter")!;
    expect(src.ok).toBe(true);
    expect(src.error).toBe("offline");
    expect(src.asOf).toBe(new Date(at).toISOString());
    expect(hub.models.find((m) => m.openrouterId === "openai/gpt-6.3-astra")?.pricing?.asOf).toBe(new Date(at).toISOString().slice(0, 10));
  });

  it("keeps a third maker, a CLI-only maker and lookups by qualified id apart", () => {
    const hub = buildHub({
      agents: [{ agent: "opencode", models: [{ id: "maker-d/shared", label: "D" }] }],
      openrouter: { at: AT, models: [raw("maker-a/shared", "0.000001"), raw("maker-b/shared", "0.000002"), raw("maker-c/shared", "0.000003")] },
      curated: empty,
      scope: "all",
      today: "2026-12-13",
    });
    const of = (id: string) => hub.models.find((m) => m.openrouterId === id);
    expect(new Set(["maker-a/shared", "maker-b/shared", "maker-c/shared"].map((id) => of(id)?.key)).size).toBe(3);
    expect(of("maker-c/shared")?.pricing?.value.input).toBe(3);
    const d = hub.models.find((m) => m.runners.some((r) => r.model === "maker-d/shared"))!;
    expect(d.openrouterId).toBeUndefined();
    expect(d.pricing).toBeUndefined();
    expect(findModel(hub.models, "maker-b/shared")?.openrouterId).toBe("maker-b/shared");
    expect(findModel(hub.models, "openrouter/maker-c/shared")?.openrouterId).toBe("maker-c/shared");
    expect(findModel(hub.models, "maker-d/shared")).toBe(d);
  });

  it("opens OpenRouter's router from the hub list by its key", () => {
    const hub = buildHub({ agents: [], openrouter: { at: AT, models: OR }, curated: empty, scope: "all", today: "2026-12-13" });
    const router = hub.models.find((m) => m.openrouterId === "openrouter/auto")!;
    expect(router.key).toBe("openrouter-auto");
    expect(findModel(hub.models, router.key)).toBe(router);
  });

  it("never caches a build that started before a refresh", async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    const svc = new ModelHubService({
      openrouter: { ready: async () => undefined, all: () => ({ at: AT, models: [] }), invalidate: () => undefined },
      agents: async () => {
        const n = ++calls;
        if (n === 1) await new Promise<void>((r) => (release = r));
        return [{ agent: "opencode", models: [{ id: n === 1 ? "old-model" : "new-model", label: "m" }] }];
      },
      curated: empty,
      offline: true,
    });
    const slow = svc.hub("all");
    const fresh = await svc.hub("available", true);
    release();
    await slow;
    expect(fresh.models.map((m) => m.key)).toEqual(["new-model"]);
    expect((await svc.hub("all")).models.map((m) => m.key)).toEqual(["new-model"]);
  });

  it("opens the agent's own model before a hub key with the same name", () => {
    const hub = buildHub({
      agents: [{ agent: "opencode", models: [{ id: "shared", label: "bare" }] }],
      openrouter: { at: AT, models: [raw("a/shared", "0.000001"), raw("b/shared", "0.000002")] },
      curated: empty,
      scope: "all",
      today: "2026-12-13",
    });
    const own = findModel(hub.models, "shared", "opencode")!;
    expect(own.runners).toEqual([{ agent: "opencode", model: "shared" }]);
    expect(own.openrouterId).toBeUndefined();
  });

  it("trusts an explicit maker over the model's name", () => {
    const hub = buildHub({ agents: [], openrouter: { at: AT, models: [raw("openai/gpt-4o", "0.000001"), raw("independent/gpt-4o", "0.000005")] }, curated: empty, scope: "all", today: "2026-12-13" });
    const indie = hub.models.find((m) => m.openrouterId === "independent/gpt-4o")!;
    expect(indie.vendor).toBe("independent");
    expect(indie.pricing?.value.input).toBe(5);
    expect(hub.models.find((m) => m.openrouterId === "openai/gpt-4o")!.vendor).toBe("openai");
    expect(findModel(hub.models, "independent/gpt-4o")).toBe(indie);
  });

  it("never lets a generated key take another model's place, in any order", () => {
    const sets = [
      ["a/shared", "x/b-shared", "b/shared"],
      ["a/shared", "b/shared", "x/b-shared"],
      ["a/shared", "b/shared", "b/b-shared"],
      ["a/shared", "b/b-shared", "b/shared"],
      ["b/b-shared", "a/shared", "b/shared"],
    ];
    for (const ids of sets) {
      const hub = buildHub({ agents: [], openrouter: { at: AT, models: ids.map((id, i) => raw(id, String((i + 1) / 1e6))) }, curated: empty, scope: "all", today: "2026-12-13" });
      expect(hub.models.map((m) => m.openrouterId).sort(), ids.join(" ")).toEqual([...ids].sort());
      expect(new Set(hub.models.map((m) => m.key)).size, ids.join(" ")).toBe(3);
      ids.forEach((id, i) => expect(hub.models.find((m) => m.openrouterId === id)!.pricing?.value.input, id).toBe(i + 1));
    }
  });
});
