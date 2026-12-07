import { describe, expect, it } from "vitest";

import type { ChoiceOption } from "@somnio/protocol";

import { arrange, cleanLabel, railHides, refKey, withGroups, type Filters } from "../src/modelList";
import type { ModelRow } from "../src/vendors";

const row = (agentId: string, id: string, vendor: string, extra: Partial<ChoiceOption> = {}): ModelRow => ({ agentId, model: { id, label: id, ...extra }, vendor });
const none = new Set<string>();
const f = (p: Partial<Filters> = {}): Filters => ({ hiddenProviders: none, hiddenLabs: none, hiddenModels: none, text: "", sort: "default", ...p });
const vendorOf = () => "other";
const ids = (rows: ModelRow[]) => rows.map((r) => `${r.agentId}:${r.model.id}`);

describe("model picker list", () => {
  const rows = [
    row("claude", "claude-opus-5-5", "anthropic", { rank: 59, cost: 10 }),
    row("openrouter", "openrouter/google/gemini-4-neon", "google", { rank: 61, cost: 5 }),
    row("openrouter", "openrouter/anthropic/claude-opus-5.5", "anthropic", { rank: 59, cost: 10 }),
    row("openrouter", "openrouter/x-ai/grok-4.7", "xai", { cost: 4 }),
    row("codex", "gpt-6.2-sol", "openai", { rank: 57 }),
  ];

  it("groups by provider, and by lab inside an aggregator", () => {
    expect(ids(arrange(rows, f(), vendorOf))).toEqual(["claude:claude-opus-5-5", "openrouter:openrouter/anthropic/claude-opus-5.5", "openrouter:openrouter/google/gemini-4-neon", "openrouter:openrouter/x-ai/grok-4.7", "codex:gpt-6.2-sol"]);
    const lines = withGroups(arrange(rows, f(), vendorOf), rows).map((l) => (l.kind === "row" ? "row" : l.kind === "provider" ? `p:${l.agentId}` : `l:${l.lab}`));
    expect(lines).toEqual(["p:claude", "row", "p:openrouter", "row", "l:google", "row", "l:xai", "row", "p:codex", "row"]);
  });

  it("sorts by ranking and by cost, unknowns last", () => {
    expect(ids(arrange(rows, f({ sort: "rank" }), vendorOf))[0]).toBe("openrouter:openrouter/google/gemini-4-neon");
    expect(ids(arrange(rows, f({ sort: "rank" }), vendorOf)).at(-1)).toBe("openrouter:openrouter/x-ai/grok-4.7");
    expect(ids(arrange(rows, f({ sort: "cost" }), vendorOf))).toEqual(["openrouter:openrouter/x-ai/grok-4.7", "openrouter:openrouter/google/gemini-4-neon", "claude:claude-opus-5-5", "openrouter:openrouter/anthropic/claude-opus-5.5", "codex:gpt-6.2-sol"]);
  });

  it("hides what the rail or Settings hide; a list shows its own members", () => {
    expect(ids(arrange(rows, f({ hiddenProviders: new Set(["openrouter"]) }), vendorOf))).toEqual(["claude:claude-opus-5-5", "codex:gpt-6.2-sol"]);
    expect(ids(arrange(rows, f({ hiddenLabs: new Set(["anthropic"]) }), vendorOf))).toHaveLength(3);
    const hiddenModels = new Set([refKey("codex", "gpt-6.2-sol")]);
    expect(ids(arrange(rows, f({ hiddenModels }), vendorOf))).not.toContain("codex:gpt-6.2-sol");
    const list = { id: "l", name: "Mine", models: [{ agent: "codex", model: "gpt-6.2-sol" }, { agent: "claude", model: "claude-haiku-5-5" }, { agent: "kimi", model: "k3" }] };
    expect(ids(arrange(rows, f({ hiddenModels, list }), vendorOf))).toEqual(["codex:gpt-6.2-sol", "claude:claude-haiku-5-5"]);
  });

  it("never lets a hidden default empty a one-provider picker", () => {
    const codex = [row("codex", "gpt-6.2-sol", "openai"), row("codex", "gpt-6-luna", "openai")];
    const h = railHides(codex, new Set(["codex"]), new Set(["openai"]));
    expect(ids(arrange(codex, f({ hiddenProviders: h.providers, hiddenLabs: h.labs }), vendorOf))).toHaveLength(2);
    expect(railHides(rows, new Set(["codex"]), none).providers.has("codex")).toBe(true);
  });

  it("drops what the row already shows from a name", () => {
    expect(cleanLabel("OpenRouter/Anthropic: Claude Opus 5.5")).toBe("Claude Opus 5.5");
    expect(cleanLabel("openrouter/anthropic/claude-opus-5.5")).toBe("claude-opus-5.5");
    expect(cleanLabel("Claude Opus 5.5")).toBe("Claude Opus 5.5");
    expect(cleanLabel("GPT-6.2 Sol")).toBe("GPT-6.2 Sol");
  });
});

describe("duplicate models", () => {
  it("keeps the direct CLI, then OpenCode, then OpenRouter, and drops batch and regional twins", async () => {
    const { dedupe, modelKey } = await import("../src/modelList");
    expect(modelKey({ id: "openrouter/anthropic/claude-fable-5.2:batch" })).toBe("claude-fable-5-2");
    expect(modelKey({ id: "amazon-bedrock/global.anthropic.claude-fable-5-2" })).toBe("claude-fable-5-2");
    expect(modelKey({ id: "amazon-bedrock/ca.anthropic.claude-sonnet-5-5" })).toBe("claude-sonnet-5-5");
    expect(modelKey({ id: "gpt-6.2-sol" })).toBe("gpt-6-2-sol");
    expect(modelKey({ id: "deepseek/deepseek-v3" })).not.toBe(modelKey({ id: "deepseek/deepseek-v4" }));
    expect(modelKey({ id: "amazon-bedrock/us.anthropic.claude-fable-5-2-v1:0" })).toBe("claude-fable-5-2");
    expect(modelKey({ id: "fable", resolved: "claude-fable-5-2" })).toBe("claude-fable-5-2");
    expect(modelKey({ id: "claude-haiku-4-5-20251001" })).toBe(modelKey({ id: "anthropic/claude-haiku-4.5" }));
    expect(modelKey({ id: "qwen/qwen3-coder:free" })).not.toBe(modelKey({ id: "qwen/qwen3-coder" }));
    const all = [
      row("claude", "default", "anthropic", { resolved: "claude-opus-5-5" }),
      row("claude", "opus", "anthropic", { resolved: "claude-opus-5-5" }),
      row("claude", "fable", "anthropic", { resolved: "claude-fable-5-2" }),
      row("opencode", "openrouter/anthropic/claude-fable-5.2", "anthropic"),
      row("opencode", "amazon-bedrock/us.anthropic.claude-fable-5-2", "anthropic"),
      row("opencode", "google/gemini-4-neon", "google"),
      row("opencode", "openrouter/google/gemini-4-neon", "google"),
      row("openrouter", "openrouter/google/gemini-4-neon", "google"),
      row("openrouter", "openrouter/google/gemini-4-neon:batch", "google"),
      row("openrouter", "openrouter/x-ai/grok-4.7", "xai"),
      row("openrouter", "openrouter/x-ai/grok-4.7:batch", "xai"),
      row("opencode", "amazon-bedrock/global.xai.grok-4.7", "xai"),
    ];
    expect(ids(dedupe(all))).toEqual(["claude:default", "claude:opus", "claude:fable", "opencode:google/gemini-4-neon", "opencode:amazon-bedrock/global.xai.grok-4.7"]);
    // With Claude Code hidden, OpenCode's copy shows.
    expect(ids(arrange(all, f({ dedupe: true, hiddenProviders: new Set(["claude", "opencode"]) }), vendorOf))).toEqual(["openrouter:openrouter/google/gemini-4-neon", "openrouter:openrouter/x-ai/grok-4.7"]);
  });
});
