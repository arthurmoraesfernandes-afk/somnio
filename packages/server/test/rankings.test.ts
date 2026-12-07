import { describe, expect, it } from "vitest";

import { parseLeaderboard, RankIndex, slugOf } from "../src/rankings";

/** The leaderboard page streams rows as escaped JSON inside script tags. */
const row = (slug: string, name: string, index: number | null, input: number | null = null, output: number | null = null) =>
  `{"id":"0000","release":{"slug":"${slug}","name":"${name}"},"name":"${name}","shortName":"${name}","modelCreatorName":"Lab","intelligenceIndex":${index},"scores":{"gpqa":0.5},"price1mInputTokens":${input},"price1mOutputTokens":${output}}`;
const page = (rows: string[]) => `<script>self.__next_f.push([1,"${`[${rows.join(",")}]`.replace(/"/g, '\\"')}"])</script>`;

describe("Artificial Analysis rankings", () => {
  it("reads rows from the page and keeps each model's best variant", () => {
    const map = parseLeaderboard(page([row("claude-opus-5-5", "Claude Opus 5.5 (Low)", 40, 5, 25), row("claude-opus-5-5", "Claude Opus 5.5 (High)", 59.1, 5, 25), row("gpt-6-2-sol", "GPT-6.2 Sol", 57.3, 2, 16), row("old-model", "Old", null)]));
    expect(map.get("claude-opus-5-5")).toMatchObject({ index: 59.1, input: 5, output: 25 });
    expect(map.get("gpt-6-2-sol")?.index).toBe(57.3);
    expect(map.get("old-model")?.index).toBeUndefined();
  });

  it("matches ids from every CLI and router", () => {
    expect(slugOf("openrouter/anthropic/claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(slugOf("claude-fable-5-2[1m]")).toBe("claude-fable-5-2");
    expect(slugOf("qwen/qwen3-coder:free")).toBe("qwen3-coder");
    const r = new RankIndex(async () => new Response("", { status: 500 }));
    r.load(parseLeaderboard(page([row("claude-opus-5-5", "Claude Opus 5.5", 59), row("gpt-6-2-sol", "GPT-6.2 Sol", 57), row("gemini-4-neon", "Gemini 4 Neon", 61), row("gpt-6", "GPT-6", 50)])));
    expect(r.find("anthropic/claude-opus-5.5")?.index).toBe(59);
    expect(r.find("gpt-6.2-sol")?.index).toBe(57);
    expect(r.find("gemini-4-neon-preview")?.index).toBe(61);
    expect(r.find("gpt-6.2-sol-2026-11-01")?.index).toBe(57);
    // A different model that only shares a prefix is not the same model.
    expect(r.find("gpt-6-mini")).toBeUndefined();
    // Aliases fall back to the label.
    expect(r.find("opus", "Claude Opus 5.5")?.index).toBe(59);
  });

  it("never throws when the page can't be read", async () => {
    const r = new RankIndex(async () => {
      throw new Error("offline");
    });
    await r.ready(50);
    expect(r.find("claude-opus-5-5")).toBeUndefined();
  });
});
