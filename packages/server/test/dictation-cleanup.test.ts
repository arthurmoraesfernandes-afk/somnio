import { describe, expect, it, vi } from "vitest";

import { FREE_ULTRA, Helpers, type Fetch, type Run } from "../src/helper-models.js";
import { transcribe, vocabulary, VOCABULARY } from "../src/voice.js";

const noPath = { PATH: "" };

function net(reply: (body: any) => string): { fetch: Fetch; bodies: any[] } {
  const bodies: any[] = [];
  const fetch: Fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: reply(body) } }] }) };
  };
  return { fetch, bodies };
}

describe("dictation cleanup", () => {
  const raw = "então tipo eu queria que você é desse uma olhada no no composer né";

  it("cleans with the free model first, with the vocabulary as a spelling hint", async () => {
    const n = net(() => "Eu queria que você desse uma olhada no composer.");
    const run: Run = async () => "local";
    const h = new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "k" }), n.fetch, run);
    expect(await h.dictation(raw, vocabulary("Victor"))).toEqual({ text: "Eu queria que você desse uma olhada no composer.", engine: expect.stringContaining(FREE_ULTRA) });
    const prompt = n.bodies[0].messages[0].content as string;
    expect(n.bodies[0].model).toBe(FREE_ULTRA);
    expect(prompt).toContain("never translate");
    expect(prompt).toContain("Victor, Somnio, Claude");
    expect(prompt).toContain(`<input>\n${raw}\n</input>`);
  });

  it("returns the raw text while off, on failure, or when the model answered instead of cleaning", async () => {
    const off = new Helpers(() => ({ enabled: true, automations: { dictation: false } }), () => ({ OPENROUTER_API_KEY: "k" }), net(() => "x").fetch);
    expect(await off.dictation(` ${raw} `)).toEqual({ text: raw, engine: "" });
    expect(await new Helpers(() => ({ enabled: false }), () => ({ OPENROUTER_API_KEY: "k" }), net(() => "x").fetch).dictation(raw)).toEqual({ text: raw, engine: "" });
    const essay = net(() => "Claro! Aqui vai uma análise detalhada do composer: ".repeat(10));
    expect((await new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "k" }), essay.fetch).dictation(raw)).text).toBe(raw);
    const down: Fetch = async () => ({ ok: false, status: 500, text: async () => "down" });
    expect((await new Helpers(() => ({ enabled: true }), () => ({ ...noPath, OPENROUTER_API_KEY: "k" }), down).dictation(raw)).text).toBe(raw);
  });

  it("puts plan CLIs last and honours a model of its own", async () => {
    const order: string[] = [];
    const fail: Fetch = async (url) => (order.push(new URL(url).host), { ok: false, status: 500, text: async () => "down" });
    const run: Run = async (cmd) => (order.push(cmd), "Limpo.");
    const env = { PATH: process.env.PATH, OPENROUTER_API_KEY: "k", GEMINI_API_KEY: "g" };
    const h = new Helpers(() => ({ enabled: true }), () => env, fail, run);
    await h.dictation("limpo né");
    const firstLocal = order.findIndex((x) => x === "claude" || x === "codex");
    if (firstLocal >= 0) expect(order.slice(firstLocal).every((x) => x === "claude" || x === "codex")).toBe(true);
    // Free OpenRouter model, paid OpenRouter models, Gemini (OpenRouter retries each once with reasoning on).
    expect([...new Set(order.filter((x) => x.includes(".")))]).toEqual(["openrouter.ai", "generativelanguage.googleapis.com"]);
    expect(order.indexOf("generativelanguage.googleapis.com")).toBe(4);
    const own = net(() => "Ok.");
    await new Helpers(() => ({ enabled: true, models: { dictation: "openai/gpt-6-luna" } }), () => env, own.fetch, run).dictation("ok");
    expect(own.bodies[0].model).toBe("openai/gpt-6-luna");
  });
});

describe("live dictation previews", () => {
  it("skip local engines and send the vocabulary to the cloud ones", async () => {
    const wav = Buffer.from("RIFF").toString("base64");
    expect(await transcribe(wav, "whisper", noPath, undefined, true)).toEqual({ text: "", engine: "" });
    expect(await transcribe(wav, "auto", noPath, undefined, true)).toEqual({ text: "", engine: "" });
    const bodies: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "oi Somnio" }] } }] }));
    });
    try {
      expect(await transcribe(wav, "auto", { ...noPath, GEMINI_API_KEY: "g" }, undefined, true, vocabulary("Arthur, Victor"))).toEqual({ text: "oi Somnio", engine: "gemini" });
      const prompt = bodies[0].contents[0].parts[0].text as string;
      expect(prompt).toContain("Arthur, Victor, Somnio");
      expect(prompt).toContain("untranslated");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(vocabulary(" ; ")).toEqual(VOCABULARY);
  });
});
