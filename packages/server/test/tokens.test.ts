import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { tokenLines, transcriptTotals, vendorTotals } from "../src/tokens.js";

function tmp(name: string, lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-tokens-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

describe("token totals", () => {
  it("counts each Claude message once, last usage wins, thinking from its text", async () => {
    const file = tmp("c.jsonl", [
      { type: "user", message: { role: "user", content: "hi" } },
      { type: "assistant", message: { id: "m1", model: "claude-x", content: [{ type: "thinking", thinking: "a".repeat(40) }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } },
      { type: "assistant", message: { id: "m1", model: "claude-x", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 30, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } },
      { type: "assistant", message: { id: "m2", model: "claude-x", content: [{ type: "text", text: "more" }], usage: { input_tokens: 2, output_tokens: 8, cache_read_input_tokens: 120, cache_creation_input_tokens: 0 } } },
    ]);
    const t = await vendorTotals(file, "claude");
    expect(t).toMatchObject({ model: "claude-x", input: 12, output: 38, thinking: 10, cacheRead: 220, cacheWrite: 20 });
  });

  it("reads Codex's last running total and separates cached input", async () => {
    const file = tmp("x.jsonl", [
      { type: "turn_context", payload: { model: "gpt-x" } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 7, reasoning_output_tokens: 3 } } } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 70, reasoning_output_tokens: 30 } } } },
    ]);
    expect(await vendorTotals(file, "codex")).toMatchObject({ model: "gpt-x", input: 200, cacheRead: 300, output: 70, thinking: 30, cacheWrite: 0 });
  });

  it("prices each model's share at its own rates", async () => {
    const file = tmp("mm.jsonl", [
      { type: "assistant", message: { id: "a", model: "cheap", content: [], usage: { input_tokens: 100, output_tokens: 10 } } },
      { type: "assistant", message: { id: "b", model: "dear", content: [], usage: { input_tokens: 100, output_tokens: 10 } } },
    ]);
    const t = (await vendorTotals(file, "claude"))!;
    expect(t.input).toBe(200);
    const rates: Record<string, { input: number; output: number }> = { cheap: { input: 1, output: 1 }, dear: { input: 10, output: 10 } };
    const u = tokenLines(t, (m) => rates[m]);
    expect(u.lines.find((l) => l.id === "input")!.usd).toBe(100 + 1000);
    expect(u.model).toBeUndefined();
    expect(tokenLines(t, (m) => (m === "cheap" ? rates.cheap : undefined)).usd).toBeUndefined();
  });

  it("attributes Codex growth to the model of each turn", async () => {
    const file = tmp("xm.jsonl", [
      { type: "turn_context", payload: { model: "a" } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 10 } } } },
      { type: "turn_context", payload: { model: "b" } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 300, output_tokens: 15 } } } },
    ]);
    const t = (await vendorTotals(file, "codex"))!;
    expect(t.parts).toEqual([
      { model: "a", input: 100, output: 10, thinking: 0, cacheRead: 0, cacheWrite: 0 },
      { model: "b", input: 200, output: 5, thinking: 0, cacheRead: 0, cacheWrite: 0 },
    ]);
  });

  it("returns null when the file holds no usage", async () => {
    expect(await vendorTotals(tmp("e.jsonl", [{ type: "user" }]), "claude")).toBeNull();
  });

  it("splits thinking out of output and prices each line", () => {
    const u = tokenLines({ model: "m", input: 1000, output: 500, thinking: 200, cacheRead: 2000, cacheWrite: 100 }, () => ({ input: 1e-6, output: 2e-6, cacheRead: 1e-7 }));
    const by = Object.fromEntries(u.lines.map((l) => [l.id, l]));
    expect(by.output!.tokens).toBe(300);
    expect(by.thinking!.tokens).toBe(200);
    expect(by.thinking!.usd).toBeCloseTo(200 * 2e-6);
    expect(by.cache_write!.usd).toBeCloseTo(100 * 1e-6);
    expect(u.usd).toBeCloseTo(1000e-6 + 300 * 2e-6 + 200 * 2e-6 + 2000e-7 + 100e-6);
    expect(tokenLines({ input: 1, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 }).usd).toBeUndefined();
  });

  it("estimates from the transcript when no vendor totals exist", () => {
    const t = transcriptTotals([{ type: "user", id: "1", text: "x".repeat(400) } as any, { type: "thinking", id: "2", text: "y".repeat(80) } as any]);
    expect(t.estimated).toBe(true);
    expect(t.thinking).toBeGreaterThan(0);
    expect(t.output).toBe(t.thinking);
    expect(t.input).toBeGreaterThan(0);
    expect(transcriptTotals([{ type: "user", id: "1", text: "", images: [{ mediaType: "image/png", data: "" }] } as any]).input).toBe(1600);
  });
});
