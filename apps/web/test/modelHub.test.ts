import { describe, expect, it } from "vitest";

import type { ModelInfo } from "@somnio/protocol";

import { filterModels, intelligence, priceLine, sortModels } from "../src/modelHub";

const src = { source: "test", asOf: "2026-12-13" };
const model = (key: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ key, name: key, vendor: "x", ids: [key], aliases: [], benchmarks: [], links: [], runners: [], sources: [], ...extra });

const a = model("alpha", { vendor: "anthropic", pricing: { value: { input: 3, output: 15 }, ...src }, contextWindow: { value: 1_000_000, ...src }, inputModalities: { value: ["text", "image"], ...src }, released: { value: "2026-10-01", ...src }, reasoning: { value: true, ...src }, runners: [{ agent: "claude", model: "opus" }], benchmarks: [{ name: "Artificial Analysis Intelligence Index", score: 70, ...src }] });
const b = model("beta", { vendor: "openai", pricing: { value: { input: 0.1, output: 0.4 }, ...src }, contextWindow: { value: 128_000, ...src }, inputModalities: { value: ["text"], ...src }, released: { value: "2026-11-01", ...src }, openWeights: { value: true, ...src } });
const c = model("gamma", { vendor: "google" });

describe("models hub list", () => {
  it("filters by vendor, modality, price, context, flags, agent and text", () => {
    const all = [a, b, c];
    expect(filterModels(all, { vendor: "openai" })).toEqual([b]);
    expect(filterModels(all, { inputs: ["image"] })).toEqual([a]);
    expect(filterModels(all, { maxPrice: 1 })).toEqual([b]);
    // An unknown price or context never passes those filters.
    expect(filterModels(all, { maxPrice: 1000 })).toEqual([a, b]);
    expect(filterModels(all, { minContext: 200_000 })).toEqual([a]);
    expect(filterModels(all, { openWeights: true })).toEqual([b]);
    expect(filterModels(all, { reasoning: true })).toEqual([a]);
    expect(filterModels(all, { agent: "claude" })).toEqual([a]);
    expect(filterModels(all, { text: "opus" })).toEqual([a]);
    expect(filterModels(all, { text: "gam goo" })).toEqual([c]);
  });

  it("sorts with unknowns last", () => {
    expect(sortModels([c, a, b], "price").map((m) => m.key)).toEqual(["beta", "alpha", "gamma"]);
    expect(sortModels([c, b, a], "context").map((m) => m.key)).toEqual(["alpha", "beta", "gamma"]);
    expect(sortModels([c, a, b], "released").map((m) => m.key)).toEqual(["beta", "alpha", "gamma"]);
    expect(sortModels([c, b, a], "intelligence").map((m) => m.key)).toEqual(["alpha", "beta", "gamma"]);
    expect(sortModels([c, b, a], "name").map((m) => m.key)).toEqual(["alpha", "gamma", "beta"]);
    expect(intelligence(b)).toBeUndefined();
  });

  it("formats prices", () => {
    expect(priceLine(a.pricing?.value)).toBe("$3 / $15");
    expect(priceLine(b.pricing?.value)).toBe("$0.1 / $0.4");
    expect(priceLine({ input: 0, output: 0 })).toBe("free");
    expect(priceLine(undefined)).toBe("");
  });
});
