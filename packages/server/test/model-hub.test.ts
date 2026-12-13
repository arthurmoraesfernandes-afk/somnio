import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { modelKey } from "@somnio/protocol";
import type { CuratedModel } from "@somnio/protocol";

import { buildHub, CURATED, fromHuggingFace, fromOpenRouter, ModelHubService, paramCount } from "../src/model-hub";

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
