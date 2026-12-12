import { describe, expect, it, vi } from "vitest";

import * as proc from "../src/proc.js";
import { openrouterAudioModel, pickEngine, runCommand, transcribe } from "../src/voice.js";

vi.mock("../src/proc.js", async (orig) => {
  const real = await orig<typeof import("../src/proc.js")>();
  return { ...real, killTree: vi.fn(real.killTree) };
});

describe("dictation", () => {
  it("picks the first engine with a key, in a fixed order", () => {
    const noPath = { PATH: "" };
    expect(pickEngine({ ...noPath })).toBeNull();
    expect(pickEngine({ ...noPath, OPENROUTER_API_KEY: "x", GEMINI_API_KEY: "y" })).toBe("gemini");
    expect(pickEngine({ ...noPath, GOOGLE_API_KEY: "y" })).toBe("gemini");
    expect(pickEngine({ ...noPath, GROQ_API_KEY: "g", OPENROUTER_API_KEY: "x" })).toBe("groq");
    expect(pickEngine({ ...noPath, OPENAI_API_KEY: "o", GROQ_API_KEY: "g" })).toBe("openai");
  });

  it("returns nothing for empty audio and explains a missing engine", async () => {
    expect(await transcribe("", "auto", {})).toEqual({ text: "", engine: "" });
    await expect(transcribe(Buffer.from("RIFF").toString("base64"), "auto", { PATH: "" })).rejects.toThrow(/OPENAI_API_KEY/);
    await expect(transcribe(Buffer.from("RIFF").toString("base64"), "groq", { PATH: "" })).rejects.toThrow(/GROQ_API_KEY is not set/);
  });

  it("chooses the cheapest audio model on OpenRouter, Google's first", async () => {
    const models = [
      { id: "x/audio-cheap", architecture: { input_modalities: ["text", "audio"] }, pricing: { prompt: "0.0000001" } },
      { id: "google/gemini-a", architecture: { input_modalities: ["audio"] }, pricing: { prompt: "0.000003" } },
      { id: "google/gemini-b", architecture: { input_modalities: ["audio"] }, pricing: { prompt: "0.000001" } },
      { id: "google/gemini-b:batch", architecture: { input_modalities: ["audio"] }, pricing: { prompt: "0.0000005" } },
      { id: "google/text-only", architecture: { input_modalities: ["text"] }, pricing: { prompt: "0" } },
    ];
    expect(await openrouterAudioModel(async () => models)).toBe("google/gemini-b");
  });

  it("hands over to the next engine when one fails", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      if (url.includes("groq")) return new Response("down", { status: 503 });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: " hello there " }] } }] }));
    });
    try {
      expect(await transcribe(Buffer.from("RIFF").toString("base64"), "auto", { PATH: "", GROQ_API_KEY: "g", GEMINI_API_KEY: "k" })).toEqual({ text: "hello there", engine: "gemini" });
      expect(urls.map((u) => new URL(u).host)).toEqual(["api.groq.com", "generativelanguage.googleapis.com"]);
      // A named engine reports its own failure.
      await expect(transcribe(Buffer.from("RIFF").toString("base64"), "groq", { PATH: "", GROQ_API_KEY: "g", GEMINI_API_KEY: "k" })).rejects.toThrow(/503/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stops a whisper command with everything it started", async () => {
    const abort = new AbortController();
    const script = "setInterval(() => {}, 1000); process.stdout.write('started')";
    const run = runCommand(process.execPath, ["-e", script], { ...process.env } as Record<string, string>, abort.signal);
    await new Promise((r) => setTimeout(r, 300));
    abort.abort(new Error("stopped"));
    await expect(run).rejects.toThrow("stopped");
    // The tree kill, not the child alone: taskkill /T on Windows, where a .cmd runs under cmd.exe.
    expect(proc.killTree).toHaveBeenCalledTimes(1);
  });
});
