import { spawn } from "cross-spawn";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ArtGenerateParams, ArtItem, ArtKind, ArtModel, ArtOption, ArtProvider } from "@somnio/protocol";

import { pool, videoPrice, type PriceIndex } from "./prices.js";
import { resolveCommand } from "./proc.js";
import { writeAtomic } from "./store.js";

/**
 * Art: image, video and audio generation, straight from each provider. A provider shows up when it
 * can run: an API key in the environment (OpenRouter, Gemini, OpenAI) or a CLI on PATH (Codex, which
 * generates images on the user's plan). Results are saved under <data>/art and listed in index.json.
 */

type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;

export interface ArtDeps {
  /** The environment keys and commands are read from, fresh for every call. */
  env: () => Env;
  /** The Codex CLI's command and env (from its agent profile), when one is set up. */
  codex?: () => { command: string; env: Record<string, string> } | undefined;
  emit: (event: "art.item" | "art.removed", data: ArtItem | { id: string }) => void;
  /** The price source while Settings > prices for media models is on. */
  prices?: () => PriceIndex | undefined;
  fetch?: Fetch;
  /** Runs a command, resolving with stdout; tests replace it. */
  run?: (command: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeout: number }) => Promise<string>;
  /** Poll interval for long jobs, in ms. */
  pollMs?: number;
}

const OPENROUTER = "https://openrouter.ai/api/v1";
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";
const OPENAI = "https://api.openai.com/v1";
const ORIGIN = { openrouter: new URL(OPENROUTER).origin, gemini: new URL(GEMINI).origin };
const MODELS_TTL = 3600_000;
const MAX_INPUTS = 8;
const MAX_INPUT_BYTES = 40 * 1024 * 1024;
/** A result file that takes longer than this to download is given up on. */
const DOWNLOAD_LIMIT = 10 * 60_000;
const JOB_LIMIT = 60 * 60_000;
const GEMINI_VOICES = "Zephyr Puck Charon Kore Fenrir Leda Orus Aoede Callirrhoe Autonoe Enceladus Iapetus Umbriel Algieba Despina Erinome Algenib Rasalgethi Laomedeia Achernar Alnilam Schedar Gacrux Pulcherrima Achird Zubenelgenubi Vindemiatrix Sadachbia Sadaltager Sulafat".split(" ");
const OPENAI_VOICES = "alloy ash ballad coral echo fable nova onyx sage shimmer verse marin cedar".split(" ");
const ASPECTS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/flac": "flac",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
};
export const ART_MIME: Record<string, string> = Object.fromEntries(Object.entries(EXT).reverse().map(([m, e]) => [e, m]));
const KIND_EXT: Record<ArtKind, string> = { image: "png", video: "mp4", audio: "mp3" };

function key(env: Env, ...names: string[]): string | undefined {
  for (const n of names) if (env[n]) return env[n];
  return undefined;
}
const keys = {
  openrouter: (env: Env) => key(env, "OPENROUTER_API_KEY"),
  gemini: (env: Env) => key(env, "GEMINI_API_KEY", "GOOGLE_API_KEY"),
  openai: (env: Env) => key(env, "OPENAI_API_KEY"),
};

/** Enum values a catalog lists for a parameter, as strings. */
function values(spec: any): string[] {
  if (Array.isArray(spec)) return spec.filter((v) => v !== null && v !== undefined && v !== -1).map(String);
  if (spec && typeof spec === "object" && Array.isArray(spec.values)) return values(spec.values);
  return [];
}

function opts(list: [string, string[]][]): ArtOption[] | undefined {
  const out = list.filter(([, v]) => v.length).map(([key, v]) => ({ key, values: [...new Set(v)] }));
  return out.length ? out : undefined;
}

/** 16-bit mono PCM (Gemini's audio/L16) wrapped as a WAV file. */
export function pcmToWav(pcm: Buffer, rate = 24000, channels = 1): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** A media part as bytes and a type; raw PCM becomes WAV. */
function media(data: Buffer, mime: string): { data: Buffer; mime: string } {
  const m = mime.toLowerCase();
  if (/^audio\/(l16|pcm)/.test(m)) {
    const rate = Number(/rate=(\d+)/.exec(m)?.[1]) || 24000;
    return { data: pcmToWav(data, rate), mime: "audio/wav" };
  }
  return { data, mime: m.split(";")[0]!.trim() };
}

async function failure(res: Response): Promise<Error> {
  const text = await res.text().catch(() => "");
  let msg = text;
  try {
    const j = JSON.parse(text);
    msg = j?.error?.message ?? j?.message ?? text;
  } catch {
    /* plain text */
  }
  return new Error(`${res.status} ${String(msg).slice(0, 400)}`.trim());
}

export class ArtManager {
  private dir: string;
  private file: string;
  private items: ArtItem[] = [];
  private cache: { at: number; sig: string; models: ArtModel[] } | null = null;
  private fetch: Fetch;
  private pollMs: number;
  private closed = false;

  constructor(dataDir: string, private deps: ArtDeps) {
    this.dir = path.join(dataDir, "art");
    this.file = path.join(this.dir, "index.json");
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
    this.pollMs = deps.pollMs ?? 5000;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(raw)) this.items = raw.filter((i) => i && typeof i.id === "string");
    } catch {
      /* no gallery yet */
    }
    // Jobs a provider keeps running survive a restart; anything else that was running is lost.
    for (const item of this.items) {
      if (item.status !== "running") continue;
      if (item.job) void this.track(item, () => this.resume(item));
      else Object.assign(item, { status: "failed", error: "Interrupted", finishedAt: Date.now() });
    }
    this.save();
  }

  close(): void {
    this.closed = true;
  }

  /** Where an item's file lives, or undefined for a name that isn't one of the gallery's files. */
  filePath(name: string): string | undefined {
    if (!/^[0-9a-f]{8}-r?\d+\.[a-z0-9]{2,5}$/.test(name)) return undefined;
    const p = path.join(this.dir, name);
    return fs.existsSync(p) ? p : undefined;
  }

  list(): ArtItem[] {
    return [...this.items].sort((a, b) => b.createdAt - a.createdAt);
  }

  async open(id: string, reveal: boolean, opener: (file: string, reveal: boolean) => Promise<unknown>): Promise<void> {
    const item = this.items.find((i) => i.id === id);
    const file = item?.files[0] && this.filePath(item.files[0]);
    if (!file) throw new Error("No file");
    await opener(file, reveal);
  }

  async delete(id: string): Promise<void> {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    this.items = this.items.filter((i) => i !== item);
    this.save();
    for (const f of [...item.files, ...(item.inputs ?? [])]) await fsp.rm(path.join(this.dir, f), { force: true }).catch(() => undefined);
    this.deps.emit("art.removed", { id });
  }

  /** Video frame slots each running item's images were checked against, so the request uses the same plan. */
  private frames = new Map<string, string[]>();

  async generate(p: ArtGenerateParams): Promise<ArtItem> {
    const prompt = String(p?.prompt ?? "").trim();
    const model = String(p?.model ?? "").trim();
    if (!prompt || !model) throw new Error("Prompt and model are required");
    if (!["openrouter", "gemini", "openai", "codex"].includes(p.provider)) throw new Error(`Unknown provider ${String(p.provider)}`);
    if (!["image", "video", "audio"].includes(p.kind)) throw new Error(`Unknown kind ${String(p.kind)}`);
    const options: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.options ?? {})) if (typeof v === "string" && v.trim()) options[k] = v.trim();
    if (p.images !== undefined && !Array.isArray(p.images)) throw new Error("Bad images");
    const raw: unknown[] = p.images ?? [];
    if (raw.length > MAX_INPUTS) throw new Error(`At most ${MAX_INPUTS} images`);
    const images = raw.map((i: any) => {
      const type = typeof i?.mediaType === "string" ? i.mediaType.toLowerCase() : "";
      if (typeof i?.data !== "string" || !i.data || i.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(i.data)) throw new Error("Bad image");
      if (!type.startsWith("image/") || !EXT[type]) throw new Error(`Unsupported image type ${type || "?"}`);
      return { type, data: i.data as string, bytes: Buffer.alloc(0) };
    });
    // Sized before decoding: base64 is 4 characters per 3 bytes, less its padding.
    const bytes = images.reduce((n, i) => n + Math.floor((i.data.length * 3) / 4) - (i.data.endsWith("==") ? 2 : i.data.endsWith("=") ? 1 : 0), 0);
    if (bytes > MAX_INPUT_BYTES) throw new Error("Images too large");
    for (const i of images) {
      i.bytes = Buffer.from(i.data, "base64");
      // Canonical base64 only: anything that doesn't round-trip was malformed.
      if (i.bytes.toString("base64") !== i.data) throw new Error("Bad image");
      if (!looksLike(i.type, i.bytes)) throw new Error(`Not a ${i.type} image`);
    }
    // A model that takes fewer images refuses more, rather than dropping them quietly. The catalog is
    // read first (cached), so the limit and the request that follows agree.
    const list = images.length ? await this.models().catch(() => [] as ArtModel[]) : undefined;
    // Without the provider's catalog, the attachment mode (frames or references) would be a guess.
    if (list && p.provider === "openrouter" && p.kind === "video" && !list.some((m) => m.provider === "openrouter" && m.kind === "video")) throw new Error("Model list unavailable, try again");
    const limit = this.imageLimit(p.provider, p.kind, model, list);
    const frames = list && p.kind === "video" ? (list.find((m) => m.provider === p.provider && m.id === model && m.kind === "video")?.frames ?? []) : [];
    if (images.length > limit) throw new Error(limit ? `This model takes at most ${limit} image${limit > 1 ? "s" : ""}` : "This model takes no images");
    const item: ArtItem = { id: crypto.randomUUID(), kind: p.kind, provider: p.provider, model, prompt, options, createdAt: Date.now(), status: "running", files: [] };
    if (images.length) {
      // References are kept with the item, so "again" can send them once more.
      this.ensureDir();
      const written: string[] = [];
      try {
        images.forEach((img, i) => {
          const name = `${item.id.slice(0, 8)}-r${i}.${EXT[img.type]}`;
          written.push(name);
          fs.writeFileSync(path.join(this.dir, name), img.bytes, { mode: 0o600 });
        });
      } catch (e) {
        for (const f of written) fs.rmSync(path.join(this.dir, f), { force: true });
        throw e;
      }
      item.inputs = written;
    }
    this.items.push(item);
    this.update(item);
    if (frames.length) this.frames.set(item.id, frames);
    void this.track(item, () => this.run(item)).finally(() => this.frames.delete(item.id));
    return item;
  }

  private async track(item: ArtItem, work: () => Promise<{ data: Buffer; mime: string }[]>): Promise<void> {
    try {
      const out = await work();
      if (!this.items.includes(item)) return;
      if (!out.length) throw new Error("The model returned no media");
      const files: string[] = [];
      for (const [i, m] of out.entries()) {
        const name = `${item.id.slice(0, 8)}-${i}.${EXT[m.mime] ?? KIND_EXT[item.kind]}`;
        this.ensureDir();
        await fsp.writeFile(path.join(this.dir, name), m.data, { mode: 0o600 });
        files.push(name);
      }
      Object.assign(item, { status: "done", files, finishedAt: Date.now() });
    } catch (e: any) {
      // A job the provider keeps running is picked up again after a restart.
      if ((this.closed && item.job) || !this.items.includes(item)) return;
      Object.assign(item, { status: "failed", error: String(e?.message ?? e), finishedAt: Date.now() });
    }
    delete item.job;
    if (!this.items.includes(item)) return;
    try {
      this.update(item);
    } catch (e: any) {
      // The gallery couldn't be written (disk full, say): the card says so instead of the server falling over.
      for (const f of item.files) void fsp.rm(path.join(this.dir, f), { force: true }).catch(() => undefined);
      Object.assign(item, { status: "failed", error: String(e?.message ?? e), files: [] });
      this.deps.emit("art.item", item);
    }
  }

  private update(item: ArtItem): void {
    this.save();
    this.deps.emit("art.item", item);
  }

  /** The gallery folder, readable by its owner only (on POSIX; an older folder is tightened too). */
  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") fs.chmodSync(this.dir, 0o700);
  }

  private save(): void {
    this.ensureDir();
    writeAtomic(this.file, JSON.stringify(this.items, null, 1));
  }

  // ---- models ----

  async models(refresh = false): Promise<ArtModel[]> {
    const env = this.deps.env();
    const codex = this.codexCli();
    const prices = this.deps.prices?.();
    const sig = crypto.createHash("sha256").update(JSON.stringify([keys.openrouter(env), keys.gemini(env), keys.openai(env), env.OPENAI_BASE_URL, codex?.command, !!prices])).digest("hex");
    if (!refresh && this.cache && this.cache.sig === sig && Date.now() - this.cache.at < MODELS_TTL) return this.cache.models;
    let failed = false;
    const soft = (p: Promise<ArtModel[]>) =>
      p.catch((e) => {
        failed = true;
        return (e?.partial ?? []) as ArtModel[];
      });
    const lists = await Promise.all([
      keys.openrouter(env) ? soft(this.openrouterModels()) : [],
      keys.gemini(env) ? soft(this.geminiModels(keys.gemini(env)!)) : [],
      keys.openai(env) ? soft(this.openaiModels(keys.openai(env)!)) : [],
      codex ? [{ provider: "codex", id: "gpt-image-2", label: "GPT Image 2", kind: "image", images: true } satisfies ArtModel] : [],
    ]);
    const models = lists.flat();
    if (prices) await this.price(models, prices);
    // A provider that failed to answer is asked again next time rather than cached as empty.
    this.cache = failed ? null : { at: Date.now(), sig, models };
    return models;
  }

  /** Fills each model's short price: OpenRouter's own media catalogs first, then its chat catalog for direct providers. Codex runs on the plan. */
  private async price(models: ArtModel[], prices: PriceIndex): Promise<void> {
    await prices.ready();
    const maker = { gemini: "google", openai: "openai" } as Record<string, string>;
    const images: ArtModel[] = [];
    for (const m of models) {
      if (m.price) continue;
      if (m.provider === "codex") m.price = "plan";
      else if (m.provider === "openrouter" && m.kind === "image") images.push(m);
      else if (m.provider === "openrouter" && m.kind === "audio") m.price = prices.media(m.id, "audio", "");
      else if (maker[m.provider]) m.price = prices.media(m.id, m.kind, maker[m.provider]!);
      if (!m.price) delete m.price;
    }
    // Image prices take one request per model: the list doesn't wait more than a few seconds for
    // them, and lookups still running fill the cached list (and their own cache) for the next load.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      pool(images, 8, async (m) => {
        const price = await prices.image(m.id);
        if (price) m.price = price;
      }),
      new Promise<void>((r) => (timer = setTimeout(r, 3000))),
    ]);
    clearTimeout(timer);
  }

  private async getJson(url: string, headers: Record<string, string> = {}): Promise<any> {
    // API calls carry keys: a redirect is refused rather than followed with them.
    const res = await this.fetch(url, { headers, redirect: "error" });
    if (!res.ok) throw await failure(res);
    return res.json();
  }

  private async openrouterModels(): Promise<ArtModel[]> {
    // One catalog failing keeps the others; the miss still keeps the list out of the cache.
    let miss: unknown;
    const get = (url: string) =>
      this.getJson(url).catch((e) => {
        miss = e;
        return { data: [] };
      });
    const [images, speech, videos] = await Promise.all([get(`${OPENROUTER}/images/models`), get(`${OPENROUTER}/audio/speech/models`), get(`${OPENROUTER}/videos/models`)]);
    const out: ArtModel[] = [];
    const takesImages = (m: any) => [...(m.input_modalities ?? []), ...(m.architecture?.input_modalities ?? [])].some((x: any) => (typeof x === "string" ? x : x?.type) === "image");
    const base = (m: any) => ({ provider: "openrouter" as const, id: String(m.id), label: String(m.name ?? m.id).replace(/^[^:]+:\s*/, ""), description: m.description ? String(m.description) : undefined, ...(takesImages(m) ? { images: true } : {}) });
    for (const m of images.data ?? []) {
      const sp = m.output_modalities?.[0]?.supported_parameters ?? m.supported_parameters ?? {};
      const list: [string, string[]][] = Object.entries(sp)
        .filter(([k, v]: [string, any]) => k !== "n" && v?.type === "enum")
        .map(([k, v]) => [k, values(v)]);
      out.push({ ...base(m), kind: "image", options: opts(list) });
    }
    for (const m of speech.data ?? []) {
      const sp = m.output_modalities?.[0]?.supported_parameters ?? {};
      out.push({ ...base(m), kind: "audio", options: opts([["voice", values(sp.voice)], ["response_format", values(sp.response_format)]]) });
    }
    for (const m of videos.data ?? []) {
      out.push({
        ...base(m),
        kind: "video",
        options: opts([
          ["duration", values(m.supported_durations)],
          ["resolution", values(m.supported_resolutions)],
          ["aspect_ratio", values(m.supported_aspect_ratios)],
          ["generate_audio", m.generate_audio ? ["true", "false"] : []],
        ]),
        ...(Array.isArray(m.supported_frame_images) && m.supported_frame_images.length ? { frames: m.supported_frame_images.map(String), images: true } : {}),
        ...(this.deps.prices?.() && videoPrice(m.pricing_skus) ? { price: videoPrice(m.pricing_skus) } : {}),
      });
    }
    if (miss) throw Object.assign(new Error("partial"), { partial: out });
    return out;
  }

  private async geminiModels(apiKey: string): Promise<ArtModel[]> {
    const data = await this.getJson(`${GEMINI}/models?pageSize=1000`, { "x-goog-api-key": apiKey });
    const out: ArtModel[] = [];
    for (const m of data.models ?? []) {
      const id = String(m.name ?? "").replace(/^models\//, "");
      const methods: string[] = m.supportedGenerationMethods ?? [];
      const label = String(m.displayName ?? id);
      const description = m.description ? String(m.description) : undefined;
      const add = (kind: ArtKind, options?: ArtOption[], images = false) => out.push({ provider: "gemini", id, label, kind, options, description, ...(images ? { images, ...(kind === "video" ? { frames: ["first_frame"], maxImages: 1 } : {}) } : {}) });
      if (methods.includes("predictLongRunning") && /veo/i.test(id)) add("video", opts([["aspectRatio", ["16:9", "9:16"]], ["durationSeconds", ["4", "6", "8"]], ["resolution", ["720p", "1080p"]]]), true);
      else if (methods.includes("predict") && /imagen/i.test(id)) add("image", opts([["aspectRatio", ["1:1", "3:4", "4:3", "9:16", "16:9"]], ["sampleCount", ["1", "2", "3", "4"]]]));
      else if (!methods.includes("generateContent")) continue;
      else if (/tts/i.test(id)) add("audio", opts([["voice", GEMINI_VOICES]]));
      else if (/^lyria/i.test(id)) add("audio", undefined, true);
      else if (/image/i.test(id) && !/embed/i.test(id)) add("image", opts([["aspectRatio", ASPECTS]]), true);
    }
    return out;
  }

  private async openaiModels(apiKey: string): Promise<ArtModel[]> {
    const base = keyBase(this.deps.env().OPENAI_BASE_URL, OPENAI);
    const data = await this.getJson(`${base}/models`, { Authorization: `Bearer ${apiKey}` });
    const out: ArtModel[] = [];
    for (const m of data.data ?? []) {
      const id = String(m.id);
      if (/^(gpt-image|dall-e|chatgpt-image)/.test(id)) out.push({ provider: "openai", id, label: id, kind: "image", images: !/^dall-e-3/.test(id), ...(/^dall-e-2/.test(id) ? { maxImages: 1 } : {}), options: opts([["size", ["auto", "1024x1024", "1536x1024", "1024x1536"]], ["quality", ["auto", "low", "medium", "high"]]]) });
      else if (/tts/.test(id)) out.push({ provider: "openai", id, label: id, kind: "audio", options: opts([["voice", OPENAI_VOICES]]) });
      else if (/^sora/.test(id)) out.push({ provider: "openai", id, label: id, kind: "video", options: opts([["seconds", ["4", "8", "12"]], ["size", ["1280x720", "720x1280", "1792x1024", "1024x1792"]]]) });
    }
    return out;
  }

  // ---- generation ----

  private run(item: ArtItem): Promise<{ data: Buffer; mime: string }[]> {
    const env = this.deps.env();
    const need = (k: string | undefined, name: string) => {
      if (!k) throw new Error(`${name} is not set`);
      return k;
    };
    switch (item.provider) {
      case "openrouter": {
        const k = need(keys.openrouter(env), "OPENROUTER_API_KEY");
        return item.kind === "image" ? this.openrouterImage(item, k) : item.kind === "audio" ? this.openrouterSpeech(item, k) : this.openrouterVideo(item, k);
      }
      case "gemini": {
        const k = need(keys.gemini(env), "GEMINI_API_KEY");
        if (item.kind === "video") return this.geminiVideo(item, k);
        if (/imagen/i.test(item.model)) return this.imagen(item, k);
        return this.geminiContent(item, k);
      }
      case "openai": {
        const k = need(keys.openai(env), "OPENAI_API_KEY");
        const base = keyBase(env.OPENAI_BASE_URL, OPENAI);
        return item.kind === "image" ? this.openaiImage(item, k, base) : item.kind === "audio" ? this.openaiSpeech(item, k, base) : this.openaiVideo(item, k, base);
      }
      case "codex":
        return this.codexImage(item);
    }
  }

  /** Continues a provider job after a restart. */
  private resume(item: ArtItem): Promise<{ data: Buffer; mime: string }[]> {
    const env = this.deps.env();
    if (Date.now() - (item.job?.started ?? 0) > JOB_LIMIT) return Promise.reject(new Error("Interrupted"));
    if (item.provider === "openrouter") return this.openrouterPoll(item, keys.openrouter(env) ?? "");
    if (item.provider === "gemini") return this.geminiPoll(item, keys.gemini(env) ?? "");
    if (item.provider === "openai") return this.openaiPoll(item, keys.openai(env) ?? "", keyBase(env.OPENAI_BASE_URL, OPENAI));
    return Promise.reject(new Error("Interrupted"));
  }

  /**
   * How many images a model takes: from its catalog entry when listed (video: its frame slots), and
   * from what each provider route can send otherwise, so a typed id gets the same rules.
   */
  imageLimit(provider: ArtProvider, kind: ArtKind, model: string, list = this.cache?.models): number {
    const listed = list?.find((m) => m.provider === provider && m.id === model && m.kind === kind);
    const route = (() => {
      if (kind === "audio") return provider === "gemini" && /^lyria/i.test(model) ? Infinity : 0;
      if (provider === "gemini") return /imagen/i.test(model) ? 0 : kind === "video" ? 1 : Infinity;
      if (provider === "openai") return kind === "video" || /^dall-e-3/.test(model) ? 0 : /^dall-e-2/.test(model) ? 1 : Infinity;
      return MAX_INPUTS;
    })();
    if (!listed) return route;
    if (!listed.images) return 0;
    const own = listed.maxImages ?? (kind === "video" && listed.frames?.length ? listed.frames.length : Infinity);
    return Math.min(route, own);
  }

  /** The item's reference images. */
  private async refs(item: ArtItem): Promise<{ data: Buffer; mime: string; file: string }[]> {
    const out = [];
    for (const name of item.inputs ?? []) {
      const file = this.filePath(name);
      if (!file) throw new Error("A reference image is missing");
      out.push({ data: await fsp.readFile(file), mime: ART_MIME[path.extname(name).slice(1)] ?? "image/png", file });
    }
    return out;
  }

  private async post(url: string, headers: Record<string, string>, body: unknown): Promise<Response> {
    // Bodies carry prompts and images: a redirect is refused rather than replayed elsewhere.
    const res = await this.fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "error" });
    if (!res.ok) throw await failure(res);
    return res;
  }

  /**
   * A provider's result file. Only https URLs are fetched; credentials go only to the origin they
   * belong to, and a redirect is followed without them.
   */
  private async download(url: string, headers: Record<string, string> = {}, origin?: string, hops = 0, signal = AbortSignal.timeout(DOWNLOAD_LIMIT)): Promise<{ data: Buffer; mime: string }> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error("Bad media URL");
    }
    if (u.protocol !== "https:" || privateHost(u.hostname)) throw new Error("Bad media URL");
    const authed = !!origin && u.origin === origin;
    const res = await this.fetch(u.href, { headers: authed ? headers : {}, redirect: "manual", signal });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (next) {
      await res.body?.cancel().catch(() => undefined);
      if (hops >= 5) throw new Error("Too many redirects");
      return this.download(new URL(next, u).href, {}, undefined, hops + 1, signal);
    }
    if (!res.ok) throw await failure(res);
    return media(Buffer.from(await res.arrayBuffer()), res.headers.get("content-type") ?? "");
  }

  /** Numbers and booleans typed as text go to JSON APIs as their own types. */
  private typed(options: Record<string, string> | undefined, numeric: string[] = []): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(options ?? {})) out[k] = v === "true" ? true : v === "false" ? false : numeric.includes(k) && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v;
    return out;
  }

  private async openrouterImage(item: ArtItem, k: string) {
    const refs = await this.refs(item);
    const res = await this.post(`${OPENROUTER}/images`, { Authorization: `Bearer ${k}` }, { model: item.model, prompt: item.prompt, ...this.typed(item.options, ["seed"]), ...(refs.length ? { input_references: refs.map(imagePart) } : {}) });
    const data = (await res.json()).data ?? [];
    const out: { data: Buffer; mime: string }[] = [];
    for (const d of data) {
      if (d.b64_json) out.push(media(Buffer.from(d.b64_json, "base64"), d.media_type ?? "image/png"));
      else if (d.url) out.push(await this.download(String(d.url)));
    }
    return out;
  }

  private async openrouterSpeech(item: ArtItem, k: string) {
    const o = { ...(item.options ?? {}) };
    if (!o.voice) {
      // Most voices are required; take the model's first listed one.
      const m = (await this.models()).find((x) => x.provider === "openrouter" && x.id === item.model);
      const v = m?.options?.find((x) => x.key === "voice")?.values[0];
      if (v) o.voice = v;
    }
    if (!o.response_format) {
      const listed = (await this.models()).find((x) => x.provider === "openrouter" && x.id === item.model)?.options?.find((x) => x.key === "response_format")?.values ?? [];
      o.response_format = listed.find((f) => f === "mp3") ?? listed.find((f) => f === "wav") ?? listed[0] ?? "mp3";
    }
    const res = await this.post(`${OPENROUTER}/audio/speech`, { Authorization: `Bearer ${k}` }, { model: item.model, input: item.prompt, ...this.typed(o, ["speed"]) });
    const type = res.headers.get("content-type") ?? "";
    const data = Buffer.from(await res.arrayBuffer());
    if (o.response_format === "pcm" && !/wav/.test(type)) return [{ data: pcmToWav(data), mime: "audio/wav" }];
    return [media(data, /^audio\//.test(type) ? type : o.response_format === "wav" ? "audio/wav" : "audio/mpeg")];
  }

  private async openrouterVideo(item: ArtItem, k: string) {
    const refs = await this.refs(item);
    const media: Record<string, unknown> = {};
    if (refs.length) {
      // A model with frame slots gets its images as frames (first, then last; generate() keeps the
      // count within them); one without takes them as references.
      const frames = this.frames.get(item.id) ?? [];
      if (frames.length) media.frame_images = refs.slice(0, frames.length).map((r, i) => ({ ...imagePart(r), frame_type: frames[i] }));
      else media.input_references = refs.map(imagePart);
    }
    const res = await this.post(`${OPENROUTER}/videos`, { Authorization: `Bearer ${k}` }, { model: item.model, prompt: item.prompt, ...this.typed(item.options, ["duration", "seed"]), ...media });
    const job = await res.json();
    const url = String(job.polling_url ?? `${OPENROUTER}/videos/${job.id}`);
    this.startJob(item, url);
    return this.openrouterPoll(item, k, job);
  }

  private async openrouterPoll(item: ArtItem, k: string, first?: any) {
    const auth = { Authorization: `Bearer ${k}` };
    const url = item.job!.url;
    if (!url.startsWith(`${OPENROUTER}/videos/`)) throw new Error("Unexpected job URL");
    const done = await this.poll(item, first, async () => this.getJson(url, auth), (s) => {
      if (s.status === "completed") return true;
      if (["failed", "cancelled", "expired"].includes(s.status)) throw new Error(s.error ?? `Video ${s.status}`);
      return false;
    });
    const unsigned: string[] = done.unsigned_urls ?? [];
    const signed: string[] = done.urls ?? [];
    const out = [];
    if (unsigned.length) for (const u of unsigned) out.push(await this.download(u, auth, ORIGIN.openrouter));
    else for (const u of signed) out.push(await this.download(u));
    return out;
  }

  private async geminiContent(item: ArtItem, k: string) {
    const o = item.options ?? {};
    const generationConfig: Record<string, unknown> = {};
    if (item.kind === "image") {
      generationConfig.responseModalities = ["TEXT", "IMAGE"];
      if (o.aspectRatio) generationConfig.imageConfig = { aspectRatio: o.aspectRatio };
    } else if (/tts/i.test(item.model)) {
      generationConfig.responseModalities = ["AUDIO"];
      generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voice || "Kore" } } };
    }
    const res = await this.post(`${GEMINI}/models/${encodeURIComponent(item.model)}:generateContent`, { "x-goog-api-key": k }, { contents: [{ parts: [{ text: item.prompt }, ...(await this.refs(item)).map((r) => ({ inlineData: { mimeType: r.mime, data: r.data.toString("base64") } }))] }], ...(Object.keys(generationConfig).length ? { generationConfig } : {}) });
    const r = await res.json();
    const parts: any[] = r.candidates?.[0]?.content?.parts ?? [];
    const out = parts.filter((p) => p.inlineData?.data).map((p) => media(Buffer.from(p.inlineData.data, "base64"), p.inlineData.mimeType ?? ""));
    if (!out.length) throw new Error(parts.map((p) => p.text ?? "").join("").trim() || r.promptFeedback?.blockReason || r.candidates?.[0]?.finishReason || "The model returned no media");
    return out;
  }

  private async imagen(item: ArtItem, k: string) {
    const res = await this.post(`${GEMINI}/models/${encodeURIComponent(item.model)}:predict`, { "x-goog-api-key": k }, { instances: [{ prompt: item.prompt }], parameters: this.typed(item.options, ["sampleCount"]) });
    const r = await res.json();
    return (r.predictions ?? []).filter((p: any) => p.bytesBase64Encoded).map((p: any) => media(Buffer.from(p.bytesBase64Encoded, "base64"), p.mimeType ?? "image/png"));
  }

  private async geminiVideo(item: ArtItem, k: string) {
    const res = await this.post(`${GEMINI}/models/${encodeURIComponent(item.model)}:predictLongRunning`, { "x-goog-api-key": k }, { instances: [{ prompt: item.prompt, ...(await this.refs(item)).slice(0, 1).reduce((o, r) => ({ ...o, image: { bytesBase64Encoded: r.data.toString("base64"), mimeType: r.mime } }), {}) }], parameters: this.typed(item.options, ["durationSeconds"]) });
    const op = await res.json();
    this.startJob(item, `${GEMINI}/${op.name}`);
    return this.geminiPoll(item, k, op);
  }

  private async geminiPoll(item: ArtItem, k: string, first?: any) {
    const url = item.job!.url;
    if (!url.startsWith(`${GEMINI}/`)) throw new Error("Unexpected job URL");
    const auth = { "x-goog-api-key": k };
    const done = await this.poll(item, first, () => this.getJson(url, auth), (op) => {
      if (op.error) throw new Error(op.error.message ?? "Video failed");
      return !!op.done;
    });
    const samples: any[] = done.response?.generateVideoResponse?.generatedSamples ?? [];
    const out = [];
    for (const s of samples) if (s.video?.uri) out.push(await this.download(String(s.video.uri), auth, ORIGIN.gemini));
    if (!out.length) throw new Error(done.response?.generateVideoResponse?.raiMediaFilteredReasons?.[0] ?? "The model returned no media");
    return out;
  }

  private async openaiImage(item: ArtItem, k: string, base: string) {
    const refs = await this.refs(item);
    let res: Response;
    if (refs.length) {
      // With images it's an edit: multipart, one image[] field per reference.
      const form = new FormData();
      form.append("model", item.model);
      form.append("prompt", item.prompt);
      for (const [key, v] of Object.entries(item.options ?? {})) form.append(key, v);
      // DALL·E 2 edits one image, in a field named "image"; GPT Image models take several as image[].
      const field = /^dall-e-2/.test(item.model) ? "image" : "image[]";
      (field === "image" ? refs.slice(0, 1) : refs).forEach((r, i) => form.append(field, new Blob([new Uint8Array(r.data)], { type: r.mime }), `ref${i}.${EXT[r.mime] ?? "png"}`));
      res = await this.fetch(`${base}/images/edits`, { method: "POST", headers: { Authorization: `Bearer ${k}` }, body: form, redirect: "error" });
      if (!res.ok) throw await failure(res);
    } else res = await this.post(`${base}/images/generations`, { Authorization: `Bearer ${k}` }, { model: item.model, prompt: item.prompt, ...this.typed(item.options, ["n"]) });
    const out = [];
    for (const d of (await res.json()).data ?? []) {
      if (d.b64_json) out.push(media(Buffer.from(d.b64_json, "base64"), "image/png"));
      else if (d.url) out.push(await this.download(String(d.url)));
    }
    return out;
  }

  private async openaiSpeech(item: ArtItem, k: string, base: string) {
    const { voice, ...rest } = item.options ?? {};
    const res = await this.post(`${base}/audio/speech`, { Authorization: `Bearer ${k}` }, { model: item.model, input: item.prompt, voice: voice || "alloy", ...this.typed(rest, ["speed"]) });
    return [media(Buffer.from(await res.arrayBuffer()), res.headers.get("content-type") || "audio/mpeg")];
  }

  private async openaiVideo(item: ArtItem, k: string, base: string) {
    const res = await this.post(`${base}/videos`, { Authorization: `Bearer ${k}` }, { model: item.model, prompt: item.prompt, ...item.options });
    const job = await res.json();
    this.startJob(item, `${base}/videos/${job.id}`);
    return this.openaiPoll(item, k, base, job);
  }

  private async openaiPoll(item: ArtItem, k: string, base: string, first?: any) {
    const url = item.job!.url;
    if (!url.startsWith(`${base}/videos/`)) throw new Error("Unexpected job URL");
    const auth = { Authorization: `Bearer ${k}` };
    await this.poll(item, first, () => this.getJson(url, auth), (j) => {
      if (j.status === "failed") throw new Error(j.error?.message ?? "Video failed");
      return j.status === "completed";
    });
    return [await this.download(`${url}/content`, auth, new URL(base).origin)];
  }

  private startJob(item: ArtItem, url: string): void {
    if (!this.items.includes(item)) throw new Error("Deleted");
    item.job = { url, started: Date.now() };
    this.update(item);
  }

  private async poll<T>(item: ArtItem, first: T | undefined, get: () => Promise<T>, done: (s: T) => boolean): Promise<T> {
    let s = first;
    while (true) {
      if (s !== undefined && done(s)) return s;
      if (this.closed) throw new Error("Interrupted");
      if (!this.items.includes(item)) throw new Error("Deleted");
      if (Date.now() - (item.job?.started ?? item.createdAt) > JOB_LIMIT) throw new Error("Timed out");
      await new Promise((r) => setTimeout(r, this.pollMs));
      s = await get();
    }
  }

  // ---- Codex (images on the user's ChatGPT plan) ----

  private codexCli(): { command: string; env: Record<string, string> } | undefined {
    const c = this.deps.codex?.();
    return c && resolveCommand(c.command, c.env) ? c : undefined;
  }

  private codexQueue: Promise<unknown> = Promise.resolve();

  /** One Codex generation at a time: new files in its shared images folder belong to the run that saw them appear. */
  private codexImage(item: ArtItem): Promise<{ data: Buffer; mime: string }[]> {
    const run = this.codexQueue.then(() => {
      if (this.closed || !this.items.includes(item)) throw new Error("Interrupted");
      return this.codexRun(item);
    });
    this.codexQueue = run.catch(() => undefined);
    return run;
  }

  private async codexRun(item: ArtItem) {
    const cli = this.codexCli();
    if (!cli) throw new Error("codex not found on PATH");
    const home = cli.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const generated = path.join(home, "generated_images");
    const before = new Set(await listFiles(generated));
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "somnio-art-"));
    try {
      const run = this.deps.run ?? runCommand;
      // Reference images ride along with -i (from the gallery folder, so the scan below never takes them).
      // --image takes several values, so each goes as --image=<file> and "--" ends the options before the prompt.
      const images = (await this.refs(item)).map((r) => `--image=${r.file}`);
      const stdout = await run(resolveCommand(cli.command, cli.env) ?? cli.command, ["exec", "--skip-git-repo-check", "--color", "never", "--json", ...images, "--", `$imagegen ${item.prompt}`], { cwd, env: cli.env, timeout: 15 * 60_000 });
      // Codex keeps images under generated_images/<thread id>: only this run's thread is taken, so an
      // image another session makes meanwhile under the same profile never lands on this card.
      const thread = /"type"\s*:\s*"thread\.started"[^\n]*?"thread_id"\s*:\s*"([\w-]+)"/.exec(stdout)?.[1];
      const made = thread ? await listFiles(path.join(generated, thread), 1) : (await listFiles(generated)).filter((f) => !before.has(f));
      const fresh = [...made, ...(await listFiles(cwd))].filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f));
      const out = [];
      for (const f of fresh) out.push(media(await fsp.readFile(f), ART_MIME[path.extname(f).slice(1).toLowerCase().replace("jpeg", "jpg")] ?? "image/png"));
      return out;
    } finally {
      await fsp.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** Loopback, private, link-local and unspecified addresses: a provider's result URL never points there. */
export function privateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(":")) return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("::ffff:");
  return false;
}

/** Whether bytes start the way their image type does (types without a fixed signature pass). */
function looksLike(type: string, b: Buffer): boolean {
  const at = (sig: number[], off = 0) => sig.every((v, i) => b[off + i] === v);
  if (type === "image/png") return b.length > 8 && at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (type === "image/jpeg" || type === "image/jpg") return b.length > 3 && at([0xff, 0xd8, 0xff]);
  if (type === "image/gif") return b.length > 6 && (at([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || at([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]));
  if (type === "image/webp") return b.length > 12 && at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8);
  return b.length > 0;
}

/** An image as an OpenRouter content part (data URL). */
function imagePart(r: { data: Buffer; mime: string }) {
  return { type: "image_url", image_url: { url: `data:${r.mime};base64,${r.data.toString("base64")}` } };
}

function keyBase(url: string | undefined, fallback: string): string {
  return url?.replace(/\/+$/, "") || fallback;
}

/** Files under a folder (two levels deep: Codex groups images by session). */
async function listFiles(dir: string, depth = 2): Promise<string[]> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile()) out.push(p);
    else if (e.isDirectory() && depth > 1) out.push(...(await listFiles(p, depth - 1)));
  }
  return out;
}

/** Runs a CLI with its arguments escaped for Windows .cmd shims too (cross-spawn), keeping the output's tail. */
function runCommand(command: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeout: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const keep = (s: string, d: Buffer) => (s + d.toString()).slice(-64 * 1024);
    // The start is kept too: Codex's thread.started event comes first and names where its images go.
    let head = "";
    child.stdout?.on("data", (d: Buffer) => {
      if (head.length < 64 * 1024) head = (head + d.toString()).slice(0, 64 * 1024);
      out = keep(out, d);
    });
    child.stderr?.on("data", (d: Buffer) => (err = keep(err, d)));
    const timer = setTimeout(() => child.kill(), opts.timeout);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(head === out ? out : `${head}\n${out}`);
      else reject(new Error((err || out).trim().split(/\r?\n/).slice(-3).join("\n") || `exit ${code}`));
    });
  });
}
