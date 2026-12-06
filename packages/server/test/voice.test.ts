import { describe, expect, it, vi } from "vitest";

import { openrouterAudioModel, pickEngine, transcribe } from "../src/voice.js";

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
});
