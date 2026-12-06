import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { imagePrice, money, onPlan, PriceIndex, priceKey, speechPrice, tokenPrice, videoPrice } from "../src/prices.js";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

describe("prices", () => {
  it("formats short money", () => {
    expect(money(3)).toBe("$3");
    expect(money(2.5)).toBe("$2.5");
    expect(money(0.15)).toBe("$0.15");
    expect(money(0.0075)).toBe("$0.0075");
    expect(money(0.012345)).toBe("$0.012");
    expect(money(150.4)).toBe("$150");
  });

  it("prices chat models per million tokens, without cache prices", () => {
    expect(tokenPrice({ prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" })).toBe("$3/$15");
    expect(tokenPrice({ prompt: "0", completion: "0" }, true)).toBe("free");
    expect(tokenPrice({ prompt: "0", completion: "0" })).toBeUndefined();
    expect(tokenPrice({})).toBeUndefined();
  });

  it("prices speech per character, per minute or per token", () => {
    expect(speechPrice({ prompt: "0.00000099", completion: "0" })).toBe("$0.99/M chars");
    expect(speechPrice({ prompt: "0", completion: "0.0025" })).toBe("$0.15/min");
    expect(speechPrice({ prompt: "0.0000005", completion: "0.000009" })).toBe("$0.5/$9");
  });

  it("prices images in the endpoint's own unit", () => {
    expect(imagePrice([{ billable: "output_image", unit: "image", cost_usd: 0.022 }])).toBe("$0.022/img");
    expect(imagePrice([{ billable: "output_image", unit: "megapixel", cost_usd: 0.014 }])).toBe("$0.014/MP");
    expect(imagePrice([{ billable: "input_text", unit: "token", cost_usd: 5e-6 }, { billable: "output_image", unit: "token", cost_usd: 3e-5 }])).toBe("$30/M tok");
    // Variants only: the cheapest.
    expect(
      imagePrice([
        { billable: "output_image", unit: "image", cost_usd: 0.02, variant: "2k" },
        { billable: "output_image", unit: "image", cost_usd: 0.0075, variant: "1k" },
      ])
    ).toBe("$0.0075/img");
  });

  it("prices video per second of output", () => {
    expect(videoPrice({ cents_per_image_input: "1", cents_per_video_output_second_480p: "2", cents_per_video_output_second_720p: "3" })).toBe("$0.02/s");
    expect(videoPrice({ duration_seconds_480p: "0.05", duration_seconds_720p: "0.1", reference_input_images: "0.01" })).toBe("$0.05/s");
    expect(videoPrice({ video_tokens: "0.000007", video_tokens_with_video_input: "0.0000043" })).toBe("$7/M tok");
    expect(videoPrice({})).toBeUndefined();
  });

  it("matches ids across CLIs and makers", async () => {
    expect(priceKey("anthropic/claude-opus-5.5")).toBe(priceKey("claude-opus-5-5"));
    const idx = new PriceIndex(async () =>
      json({
        data: [
          { id: "anthropic/claude-opus-5.5", pricing: { prompt: "0.000005", completion: "0.000025" } },
          { id: "anthropic/claude-opus-5.5:batch", pricing: { prompt: "0.0000025", completion: "0.0000125" } },
          { id: "z/m:free", pricing: { prompt: "0", completion: "0" } },
          { id: "x-ai/grok-4.3", pricing: { prompt: "0.000002", completion: "0.00001" } },
          { id: "google/gemini-3.8-flash-tts", pricing: { prompt: "0.0000005", completion: "0.000009" }, architecture: { output_modalities: ["speech"] } },
          { id: "a/auto", pricing: { prompt: "0", completion: "0" } },
          { id: "b/auto", pricing: { prompt: "1", completion: "1" } },
        ],
      })
    );
    await idx.ready();
    expect(idx.chat("claude-opus-5-5")).toBe("$5/$25");
    expect(idx.chat("openrouter/x-ai/grok-4.3")).toBe("$2/$10");
    expect(idx.chat("auto")).toBeUndefined();
    expect(idx.chat("z/m:free")).toBe("free");
    expect(idx.media("gemini-3.8-flash-tts", "audio", "google")).toBe("$0.5/$9");
  });

  it("never throws when the catalog is unreachable", async () => {
    const idx = new PriceIndex(async () => {
      throw new Error("offline");
    });
    await idx.ready();
    expect(idx.chat("anything")).toBeUndefined();
    expect(await idx.image("x/y")).toBeUndefined();
  });

  it("doesn't hold a picker on a slow catalog, nor retry a failed one at once", async () => {
    let calls = 0;
    const idx = new PriceIndex(() => {
      calls++;
      return new Promise<Response>(() => undefined);
    });
    const t = Date.now();
    await idx.ready(50);
    expect(Date.now() - t).toBeLessThan(1000);
    const failing = new PriceIndex(async () => {
      calls++;
      throw new Error("offline");
    });
    await failing.ready();
    await failing.ready();
    expect(calls).toBe(2);
  });

  it("reads image prices from the model's endpoints", async () => {
    const urls: string[] = [];
    const idx = new PriceIndex(async (u) => {
      urls.push(String(u));
      return json({ endpoints: [{ pricing: [{ billable: "output_image", unit: "image", cost_usd: 0.04 }] }] });
    });
    expect(await idx.image("recraft/recraft-v4")).toBe("$0.04/img");
    expect(await idx.image("recraft/recraft-v4")).toBe("$0.04/img");
    expect(urls).toEqual(["https://openrouter.ai/api/v1/images/models/recraft/recraft-v4/endpoints"]);
  });

  it("tells plan sign-ins from API keys", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-prices-"));
    const claude = { id: "claude", driver: "claude" as const, command: "claude" };
    const codex = { id: "codex", driver: "codex" as const, command: "codex" };
    expect(onPlan(claude, {})).toBe(true);
    expect(onPlan(claude, { ANTHROPIC_API_KEY: "k" })).toBe(false);
    expect(onPlan(codex, { CODEX_HOME: home })).toBe(true);
    fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: {} }));
    expect(onPlan(codex, { CODEX_HOME: home, OPENAI_API_KEY: "shell" })).toBe(true);
    fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "k" }));
    expect(onPlan(codex, { CODEX_HOME: home })).toBe(false);
    expect(onPlan({ id: "copilot", driver: "acp", command: "C:\\bin\\copilot.cmd" }, {})).toBe(true);
    expect(onPlan({ id: "gemini", driver: "acp", command: "gemini" }, {})).toBe(false);
  });
});
