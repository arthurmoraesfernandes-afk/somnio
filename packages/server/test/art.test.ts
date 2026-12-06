import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ArtItem } from "@somnio/protocol";

import { ArtManager, pcmToWav, privateHost, type ArtDeps } from "../src/art.js";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-art-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
const bytes = (b: Buffer, type: string) => new Response(new Uint8Array(b), { headers: { "content-type": type } });

function setup(routes: Record<string, Route>, deps: Partial<ArtDeps> = {}) {
  const dir = tmp();
  const events: [string, any][] = [];
  const calls: { url: string; body?: any; headers?: any; redirect?: string }[] = [];
  const fetchFn = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, headers: init?.headers, redirect: init?.redirect });
    const hit = Object.keys(routes)
      .sort((a, b) => b.length - a.length)
      .find((k) => url.startsWith(k));
    if (!hit) return new Response(JSON.stringify({ error: { message: "nope" } }), { status: 404 });
    return routes[hit]!(url, init);
  }) as typeof fetch;
  const make = () => new ArtManager(dir, { env: () => ({ OPENROUTER_API_KEY: "or", GEMINI_API_KEY: "gm", PATH: process.env.PATH }), emit: (e, d) => events.push([e, d]), fetch: fetchFn, pollMs: 1, ...deps });
  return { dir, events, calls, make, art: make() };
}

async function settle(art: ArtManager, id: string): Promise<ArtItem> {
  for (let i = 0; i < 200; i++) {
    const item = art.list().find((x) => x.id === id)!;
    if (item.status !== "running") return item;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("still running");
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

describe("art", () => {
  it("lists image, speech and video models from OpenRouter and Gemini with their options", async () => {
    const { art } = setup({
      "https://openrouter.ai/api/v1/images/models": () => json({ data: [{ id: "bfl/flux", name: "BFL: Flux", output_modalities: [{ type: "image", supported_parameters: { aspect_ratio: { type: "enum", values: ["1:1", "16:9"] }, n: { type: "integer" } } }] }] }),
      "https://openrouter.ai/api/v1/audio/speech/models": () => json({ data: [{ id: "x/tts", name: "X: TTS", output_modalities: [{ type: "speech", supported_parameters: { voice: { type: "enum", values: ["a", "b"] }, response_format: { type: "enum", values: ["mp3", "pcm"] } } }] }] }),
      "https://openrouter.ai/api/v1/videos/models": () => json({ data: [{ id: "g/veo", name: "G: Veo", supported_durations: [4, 8], supported_resolutions: ["720p"], supported_aspect_ratios: null, generate_audio: true }] }),
      "https://generativelanguage.googleapis.com/v1beta/models": () =>
        json({
          models: [
            { name: "models/gemini-x-image", displayName: "Gemini X Image", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-x-tts", supportedGenerationMethods: ["generateContent"] },
            { name: "models/lyria-3", supportedGenerationMethods: ["generateContent"] },
            { name: "models/lyria-realtime-exp", supportedGenerationMethods: ["bidiGenerateMusic"] },
            { name: "models/gemini-x-pro", supportedGenerationMethods: ["generateContent"] },
            { name: "models/veo-9", supportedGenerationMethods: ["predictLongRunning"] },
          ],
        }),
    });
    const models = await art.models();
    const by = (id: string) => models.find((m) => m.id === id);
    expect(by("bfl/flux")).toMatchObject({ provider: "openrouter", kind: "image", label: "Flux", options: [{ key: "aspect_ratio", values: ["1:1", "16:9"] }] });
    expect(by("x/tts")).toMatchObject({ kind: "audio", options: [{ key: "voice", values: ["a", "b"] }, { key: "response_format", values: ["mp3", "pcm"] }] });
    expect(by("g/veo")).toMatchObject({ kind: "video", options: [{ key: "duration", values: ["4", "8"] }, { key: "resolution", values: ["720p"] }, { key: "generate_audio", values: ["true", "false"] }] });
    expect(by("gemini-x-image")).toMatchObject({ provider: "gemini", kind: "image" });
    expect(by("gemini-x-tts")?.kind).toBe("audio");
    expect(by("lyria-3")?.kind).toBe("audio");
    expect(by("veo-9")?.kind).toBe("video");
    expect(by("veo-9")).toMatchObject({ images: true, maxImages: 1 });
    const img = { mediaType: "image/png", data: PNG.toString("base64") };
    await expect(art.generate({ provider: "gemini", model: "veo-9", kind: "video", prompt: "p", images: [img, img] })).rejects.toThrow(/at most 1 image/);
    await expect(art.generate({ provider: "gemini", model: "gemini-x-tts", kind: "audio", prompt: "p", images: [img] })).rejects.toThrow(/takes no images/);
    expect(by("lyria-realtime-exp")).toBeUndefined();
    expect(by("gemini-x-pro")).toBeUndefined();
  });

  it("offers no provider without its key", async () => {
    const dir = tmp();
    const art = new ArtManager(dir, { env: () => ({ PATH: "" }), emit: () => undefined, fetch: (async () => json({ data: [] })) as typeof fetch });
    expect(await art.models()).toEqual([]);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "" })).rejects.toThrow(/required/);
  });

  it("saves an OpenRouter image, serves it by name and deletes it", async () => {
    const { art, calls, events, make } = setup({ "https://openrouter.ai/api/v1/images": () => json({ data: [{ b64_json: PNG.toString("base64"), media_type: "image/png" }] }) });
    const started = (await art.generate({ provider: "openrouter", model: "bfl/flux", kind: "image", prompt: "a prism", options: { aspect_ratio: "16:9", seed: "7", empty: " " } }));
    expect(started.status).toBe("running");
    const done = await settle(art, started.id);
    expect(done).toMatchObject({ status: "done", files: [expect.stringMatching(/\.png$/)] });
    expect(calls.at(-1)!.body).toEqual({ model: "bfl/flux", prompt: "a prism", aspect_ratio: "16:9", seed: 7 });
    expect(calls.at(-1)!.headers.Authorization).toBe("Bearer or");
    const file = art.filePath(done.files[0]!)!;
    expect(fs.readFileSync(file)).toEqual(PNG);
    expect(art.filePath("../index.json")).toBeUndefined();
    expect(art.filePath("index.json")).toBeUndefined();
    expect(events.map((e) => e[0])).toEqual(["art.item", "art.item"]);
    // The gallery survives a restart.
    expect(make().list().map((i) => i.id)).toEqual([started.id]);
    await art.delete(started.id);
    expect(fs.existsSync(file)).toBe(false);
    expect(art.list()).toEqual([]);
    expect(events.at(-1)).toEqual(["art.removed", { id: started.id }]);
  });

  it("reports a provider's error on the item", async () => {
    const { art } = setup({ "https://openrouter.ai/api/v1/images": () => new Response(JSON.stringify({ error: { message: "No credits" } }), { status: 402 }) });
    const item = await settle(art, (await art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p" })).id);
    expect(item).toMatchObject({ status: "failed", error: "402 No credits" });
  });

  it("speaks with the model's first voice and wraps raw PCM as WAV", async () => {
    const pcm = Buffer.alloc(480);
    const { art, calls } = setup({
      "https://openrouter.ai/api/v1/audio/speech/models": () => json({ data: [{ id: "x/tts", output_modalities: [{ supported_parameters: { voice: { type: "enum", values: ["eve", "ara"] }, response_format: { type: "enum", values: ["pcm"] } } }] }] }),
      "https://openrouter.ai/api/v1/audio/speech": () => bytes(pcm, "application/octet-stream"),
      "https://openrouter.ai/api/v1/images/models": () => json({ data: [] }),
      "https://openrouter.ai/api/v1/videos/models": () => json({ data: [] }),
      "https://generativelanguage.googleapis.com/v1beta/models": () => json({ models: [] }),
    });
    const item = await settle(art, (await art.generate({ provider: "openrouter", model: "x/tts", kind: "audio", prompt: "hello" })).id);
    expect(item.files[0]).toMatch(/\.wav$/);
    expect(calls.find((c) => c.url.endsWith("/audio/speech"))!.body).toEqual({ model: "x/tts", input: "hello", voice: "eve", response_format: "pcm" });
    const wav = fs.readFileSync(art.filePath(item.files[0]!)!);
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.length).toBe(pcm.length + 44);
  });

  it("polls an OpenRouter video job and downloads it with the key", async () => {
    let polls = 0;
    const mp4 = Buffer.from("fake-mp4");
    const { art, calls } = setup({
      "https://openrouter.ai/api/v1/videos": (url, init) => (init?.method === "POST" ? json({ id: "j1", status: "pending", polling_url: "https://openrouter.ai/api/v1/videos/j1" }) : json({ status: "pending" })),
      "https://openrouter.ai/api/v1/videos/j1": () => (++polls < 3 ? json({ status: "in_progress" }) : json({ status: "completed", unsigned_urls: ["https://openrouter.ai/api/v1/videos/j1/content?index=0"] })),
      "https://openrouter.ai/api/v1/videos/j1/content": () => bytes(mp4, "video/mp4"),
    });
    const item = await settle(art, (await art.generate({ provider: "openrouter", model: "g/veo", kind: "video", prompt: "waves", options: { duration: "4", generate_audio: "false" } })).id);
    expect(item).toMatchObject({ status: "done", files: [expect.stringMatching(/\.mp4$/)] });
    expect(item.job).toBeUndefined();
    expect(calls[0]!.body).toEqual({ model: "g/veo", prompt: "waves", duration: 4, generate_audio: false });
    expect(calls.at(-1)!.headers.Authorization).toBe("Bearer or");
  });

  it("sends the key only to the provider's origin, never across a redirect", async () => {
    const { art, calls } = setup({
      "https://generativelanguage.googleapis.com/v1beta/models/": () => json({ name: "operations/op1" }),
      "https://generativelanguage.googleapis.com/v1beta/operations/op1": () => json({ done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: "https://generativelanguage.googleapis.com/v1beta/files/v:download" } }, { video: { uri: "https://localhost./x" } }, { video: { uri: "http://169.254.169.254/x" } }] } } }),
      "https://generativelanguage.googleapis.com/v1beta/files/": () => new Response(null, { status: 302, headers: { location: "https://storage.example.com/v.mp4" } }),
      "https://storage.example.com/": () => bytes(Buffer.from("v"), "video/mp4"),
    });
    const item = await settle(art, (await art.generate({ provider: "gemini", model: "veo-9", kind: "video", prompt: "p" })).id);
    expect(item).toMatchObject({ status: "failed", error: "Bad media URL" });
    expect(calls.find((c) => c.url.includes("/files/"))!.headers["x-goog-api-key"]).toBe("gm");
    expect(calls.find((c) => c.url.startsWith("https://storage.example.com"))!.headers).toEqual({});
    expect(calls.some((c) => c.url.startsWith("http://") || c.url.includes("localhost"))).toBe(false);
  });

  it("writes nothing for an item deleted while it runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { art, dir } = setup({ "https://openrouter.ai/api/v1/images": async () => (await gate, json({ data: [{ b64_json: PNG.toString("base64") }] })) });
    const { id } = (await art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p" }));
    await art.delete(id);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.readdirSync(path.join(dir, "art"))).toEqual(["index.json"]);
  });

  it("resumes a video job after a restart, and fails other running items", async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "art"));
    const base = { kind: "video", provider: "openrouter", model: "m", prompt: "p", createdAt: 1, status: "running", files: [] };
    fs.writeFileSync(path.join(dir, "art", "index.json"), JSON.stringify([{ ...base, id: "a", job: { url: "https://openrouter.ai/api/v1/videos/j9", started: Date.now() } }, { ...base, id: "b", kind: "image" }]));
    const fetchFn = (async (url: any) => (String(url).endsWith("/j9") ? json({ status: "completed", unsigned_urls: ["https://openrouter.ai/api/v1/videos/j9/content"] }) : bytes(Buffer.from("v"), "video/mp4"))) as typeof fetch;
    const art = new ArtManager(dir, { env: () => ({ OPENROUTER_API_KEY: "or" }), emit: () => undefined, fetch: fetchFn, pollMs: 1 });
    expect(art.list().find((i) => i.id === "b")).toMatchObject({ status: "failed", error: "Interrupted" });
    expect(await settle(art, "a")).toMatchObject({ status: "done" });
  });

  it("generates Gemini images, speech and music through generateContent", async () => {
    const { art, calls } = setup({
      "https://generativelanguage.googleapis.com/v1beta/models/": (url) =>
        json({ candidates: [{ content: { parts: [{ text: "<instrumental>" }, { inlineData: { mimeType: url.includes("tts") ? "audio/L16;codec=pcm;rate=24000" : url.includes("lyria") ? "audio/mpeg" : "image/jpeg", data: Buffer.from("abcd").toString("base64") } }] } }] }),
    });
    const img = await settle(art, (await art.generate({ provider: "gemini", model: "gemini-x-image", kind: "image", prompt: "p", options: { aspectRatio: "16:9" } })).id);
    expect(img.files[0]).toMatch(/\.jpg$/);
    expect(calls.at(-1)!.body.generationConfig).toEqual({ responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9" } });
    expect(calls.at(-1)!.headers["x-goog-api-key"]).toBe("gm");
    const tts = await settle(art, (await art.generate({ provider: "gemini", model: "gemini-x-tts", kind: "audio", prompt: "hi", options: { voice: "Puck" } })).id);
    expect(tts.files[0]).toMatch(/\.wav$/);
    expect(calls.at(-1)!.body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Puck");
    const song = await settle(art, (await art.generate({ provider: "gemini", model: "lyria-3", kind: "audio", prompt: "calm" })).id);
    expect(song.files[0]).toMatch(/\.mp3$/);
    expect(calls.at(-1)!.body.generationConfig).toBeUndefined();
  });

  it("reports a gallery that can't be saved on the card instead of throwing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { art, dir, events } = setup({ "https://openrouter.ai/api/v1/images": async () => (await gate, json({ data: [{ b64_json: PNG.toString("base64") }] })) });
    const item = await art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p" });
    const index = path.join(dir, "art", "index.json");
    fs.rmSync(index, { force: true });
    fs.mkdirSync(path.join(index, "x"), { recursive: true });
    release();
    expect(await settle(art, item.id)).toMatchObject({ status: "failed" });
    expect(events.at(-1)).toEqual(["art.item", expect.objectContaining({ id: item.id, status: "failed" })]);
  });

  it("explains a Gemini reply without media", async () => {
    const { art } = setup({ "https://generativelanguage.googleapis.com/v1beta/models/": () => json({ candidates: [{ content: { parts: [{ text: "I can't draw that." }] } }] }) });
    expect(await settle(art, (await art.generate({ provider: "gemini", model: "gemini-x-image", kind: "image", prompt: "p" })).id)).toMatchObject({ status: "failed", error: "I can't draw that." });
  });

  it("collects the images Codex saves on the user's plan", async () => {
    const home = tmp();
    const runs: string[][] = [];
    const { art } = setup(
      {},
      {
        env: () => ({}),
        codex: () => ({ command: "node", env: { ...process.env, CODEX_HOME: home } as Record<string, string> }),
        run: async (_cmd, args) => {
          runs.push(args);
          const t = `t${runs.length}`;
          fs.mkdirSync(path.join(home, "generated_images", t), { recursive: true });
          fs.writeFileSync(path.join(home, "generated_images", t, "ig_1.png"), PNG);
          // Another session's image, made during the run, stays out.
          fs.mkdirSync(path.join(home, "generated_images", "other"), { recursive: true });
          fs.writeFileSync(path.join(home, "generated_images", "other", `ig_${runs.length}.png`), PNG);
          return `{"type":"thread.started","thread_id":"${t}"}\n{"type":"turn.completed"}\n`;
        },
      },
    );
    expect(await art.models()).toEqual([expect.objectContaining({ provider: "codex", kind: "image" })]);
    const item = await settle(art, (await art.generate({ provider: "codex", model: "gpt-image-2", kind: "image", prompt: "a fox" })).id);
    expect(item).toMatchObject({ status: "done", files: [expect.stringMatching(/\.png$/)] });
    expect(runs[0]).toEqual(["exec", "--skip-git-repo-check", "--color", "never", "--json", "--", "$imagegen a fox"]);
    const edit = await settle(art, (await art.generate({ provider: "codex", model: "gpt-image-2", kind: "image", prompt: "bluer", images: [{ mediaType: "image/png", data: PNG.toString("base64") }] })).id);
    expect(edit.files).toHaveLength(1);
    expect(runs[1]!.slice(5)).toEqual([`--image=${art.filePath(edit.inputs![0]!)}`, "--", "$imagegen bluer"]);
  });

  it("treats local and private hosts as off limits for result files", () => {
    for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "[::1]", "[fd00::1]", "[::ffff:127.0.0.1]", "box.local", "localhost.", "box.local."]) expect(privateHost(h)).toBe(true);
    for (const h of ["openrouter.ai", "storage.googleapis.com", "8.8.8.8", "172.32.0.1"]) expect(privateHost(h)).toBe(false);
  });

  it("sends reference images: edits, pinned video frames and Gemini parts, and keeps them with the item", async () => {
    const img = { mediaType: "image/png", data: PNG.toString("base64") };
    const url = `data:image/png;base64,${PNG.toString("base64")}`;
    const { art, calls, make } = setup({
      "https://openrouter.ai/api/v1/images/models": () => json({ data: [] }),
      "https://openrouter.ai/api/v1/audio/speech/models": () => json({ data: [] }),
      "https://openrouter.ai/api/v1/videos/models": () => json({ data: [{ id: "v/first", input_modalities: [{ type: "text" }, { type: "image" }], supported_frame_images: ["first_frame"] }, { id: "v/frames-only", supported_frame_images: ["first_frame"] }] }),
      "https://generativelanguage.googleapis.com/v1beta/models?": () => json({ models: [] }),
      "https://openrouter.ai/api/v1/images": () => json({ data: [{ b64_json: PNG.toString("base64") }] }),
      "https://openrouter.ai/api/v1/videos": () => json({ id: "j", status: "failed", error: "stop here", polling_url: "https://openrouter.ai/api/v1/videos/j" }),
      "https://generativelanguage.googleapis.com/v1beta/models/": () => json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG.toString("base64") } }] } }] }),
    });
    expect((await art.models()).find((m) => m.id === "v/first")).toMatchObject({ images: true, frames: ["first_frame"] });
    expect((await art.models()).find((m) => m.id === "v/frames-only")).toMatchObject({ images: true });

    const edited = await settle(art, (await art.generate({ provider: "openrouter", model: "i/edit", kind: "image", prompt: "p", images: [img] })).id);
    expect(edited.inputs).toEqual([expect.stringMatching(/^[0-9a-f]{8}-r0\.png$/)]);
    expect(calls.find((c) => c.url.endsWith("/images"))!.body.input_references).toEqual([{ type: "image_url", image_url: { url } }]);

    await expect(art.generate({ provider: "openrouter", model: "v/first", kind: "video", prompt: "p", images: [img, img] })).rejects.toThrow(/at most 1 image/);
    await settle(art, (await art.generate({ provider: "openrouter", model: "v/first", kind: "video", prompt: "p", images: [img] })).id);
    const video = calls.find((c) => c.url.endsWith("/videos") && c.body)!;
    expect(video.body.frame_images).toEqual([{ type: "image_url", image_url: { url }, frame_type: "first_frame" }]);
    expect(video.body.input_references).toBeUndefined();
    expect(video.redirect).toBe("error");
    // A cold cache is filled before the check, so a one-slot model refuses two images there too.
    const cold = make();
    await expect(cold.generate({ provider: "openrouter", model: "v/first", kind: "video", prompt: "p", images: [img, img] })).rejects.toThrow(/at most 1 image/);
    // Another provider's catalog failing doesn't change the plan: frames still go to the frame model.
    const partial = setup({
      "https://openrouter.ai/api/v1/videos/models": () => json({ data: [{ id: "v/first", input_modalities: [{ type: "image" }], supported_frame_images: ["first_frame"] }] }),
      "https://openrouter.ai/api/v1/videos": () => json({ id: "j", status: "failed", error: "stop", polling_url: "https://openrouter.ai/api/v1/videos/j" }),
    });
    await settle(partial.art, (await partial.art.generate({ provider: "openrouter", model: "v/first", kind: "video", prompt: "p", images: [img] })).id);
    expect(partial.calls.find((c) => c.url.endsWith("/videos") && c.body)!.body.frame_images).toHaveLength(1);
    // Without OpenRouter's video catalog, it asks for a retry rather than guessing.
    await expect(setup({}).art.generate({ provider: "openrouter", model: "v/first", kind: "video", prompt: "p", images: [img] })).rejects.toThrow(/try again/);
    // An unlisted video model takes them as references.
    await settle(art, (await art.generate({ provider: "openrouter", model: "v/typed", kind: "video", prompt: "p", images: [img, img] })).id);
    expect(calls.filter((c) => c.url.endsWith("/videos") && c.body).at(-1)!.body.input_references).toHaveLength(2);

    await settle(art, (await art.generate({ provider: "gemini", model: "gemini-x-image", kind: "image", prompt: "p", images: [img] })).id);
    expect(calls.at(-1)!.body.contents[0].parts[1]).toEqual({ inlineData: { mimeType: "image/png", data: PNG.toString("base64") } });

    const file = art.filePath(edited.inputs![0]!)!;
    await art.delete(edited.id);
    expect(fs.existsSync(file)).toBe(false);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: Array(9).fill(img) })).rejects.toThrow(/At most 8/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [{ mediaType: "image/x-raw", data: "AAAA" }] })).rejects.toThrow(/Unsupported image type/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [{ mediaType: "image/png", data: "A".repeat(56 * 1024 * 1024) }] })).rejects.toThrow(/too large/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [{ mediaType: ["image/png"] as never, data: "AAAA" }] })).rejects.toThrow(/Unsupported/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [null as never] })).rejects.toThrow(/Bad image/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: "x" as never })).rejects.toThrow(/Bad images/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [{ mediaType: "image/png", data: "" }] })).rejects.toThrow(/Bad image/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [{ mediaType: "image/png", data: PNG.toString("base64").slice(0, -2) + "B=" }] })).rejects.toThrow(/Bad image/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [{ mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") }] })).rejects.toThrow(/Not a image\/png/);
    await expect(art.generate({ provider: "openrouter", model: "m", kind: "image", prompt: "p", images: [{ mediaType: "image/png", data: Buffer.from("GIF89a").toString("base64") }] })).rejects.toThrow(/Not a image\/png/);
    await expect(art.generate({ provider: "openrouter", model: "x/tts", kind: "audio", prompt: "p", images: [img] })).rejects.toThrow(/takes no images/);
    if (process.platform !== "win32") expect(fs.statSync(file.replace(/[^/]+$/, "")).mode & 0o777).toBe(0o700);
  });

  it("builds a valid WAV header", () => {
    const wav = pcmToWav(Buffer.alloc(100), 16000);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt32LE(40)).toBe(100);
  });
});
