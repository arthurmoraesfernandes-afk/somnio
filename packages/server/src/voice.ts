import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { killTree, resolveCommand, spawnOwned } from "./proc.js";

/**
 * Speech to text for the composer's microphone. The engine comes from the `dictation` setting:
 * "auto" (default) takes the first one available, in this order: an OpenAI key, a Groq key, a
 * Gemini key, an OpenRouter key, then a local whisper.cpp / openai-whisper command. Any other
 * value names one engine, or a command run with the WAV file's path (it prints the text).
 */
export type Engine = "openai" | "groq" | "gemini" | "openrouter" | "whisper";

const KEYS: Record<Exclude<Engine, "whisper">, string[]> = {
  openai: ["OPENAI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
};
const CLOUD: Engine[] = ["openai", "groq", "gemini", "openrouter"];
const WHISPER_COMMANDS = ["whisper-cli", "whisper-cpp", "whisper"];
const MAX_AUDIO = 25 * 1024 * 1024;

function key(engine: Exclude<Engine, "whisper">, env: Record<string, string | undefined>): string | undefined {
  for (const k of KEYS[engine]) if (env[k]) return env[k];
  return undefined;
}

/** Every engine "auto" may use, in the order it tries them: cloud first, a local whisper last. */
export function autoEngines(env: Record<string, string | undefined>): Engine[] {
  const out: Engine[] = (["openai", "groq", "gemini", "openrouter"] as const).filter((e) => key(e, env));
  if (WHISPER_COMMANDS.some((c) => resolveCommand(c, env))) out.push("whisper");
  return out;
}

/** The engine "auto" would use, or null when none is set up. */
export function pickEngine(env: Record<string, string | undefined>): Engine | null {
  return autoEngines(env)[0] ?? null;
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function whisperApi(base: string, token: string, model: string, wav: Buffer, words: string[], language?: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
  form.append("model", model);
  // Whisper's prompt is a spelling hint: text it would expect to come before this audio.
  form.append("prompt", words.join(", "));
  if (language) form.append("language", language);
  const res = await fetch(`${base}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form, signal });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return String(JSON.parse(text).text ?? "");
}

/**
 * Names speech models mishear (Somnio as "Sonnet", Claude as "Cloud"). Given to every engine as a
 * spelling hint, with the user's own words from the `dictationWords` setting.
 */
export const VOCABULARY = ["Somnio", "Claude", "Claude Code", "Codex", "ChatGPT", "OpenAI", "Anthropic", "Gemini", "Grok", "OpenRouter", "OpenCode", "Opus", "Sonnet", "Haiku", "GPT", "Kimi", "Qwen", "Copilot", "Cursor", "Kiro", "Goose", "MCP", "dictation", "bullet point"];

export function vocabulary(own?: string): string[] {
  const extra = String(own ?? "").split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);
  return [...new Set([...extra, ...VOCABULARY])];
}

const prompt = (words: string[]) =>
  `Transcribe this speech verbatim, in the language spoken; words from another language stay as spoken, untranslated. Names it may contain: ${words.join(", ")}. Reply with the transcript only, no quotes or commentary. Reply with nothing if there is no speech.`;

/**
 * Run a speech command in a process tree Somnio owns (its own group on POSIX), so stopping it through
 * `signal`, or its 5 minute timeout, ends everything it started: a .cmd runs under cmd.exe on Windows,
 * a script under its shell, and killing that alone would leave the whisper it started transcribing.
 */
export async function runCommand(command: string, args: string[], env: Record<string, string>, signal?: AbortSignal): Promise<string> {
  const resolved = resolveCommand(command, env) ?? command;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawnOwned(resolved, args, { cwd: process.cwd(), env, shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved) });
    child.stdin?.end();
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (e: unknown, text = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      // Whatever it left running goes with it (a no-op when the tree has already ended).
      killTree(child);
      if (e) reject(e);
      else resolve(text);
    };
    const take = (into: Buffer[]) => (b: Buffer) => {
      size += b.length;
      if (size > 8 * 1024 * 1024) return finish(new Error("Transcription output too large"));
      into.push(b);
    };
    child.stdout?.on("data", take(out));
    child.stderr?.on("data", take(err));
    child.once("error", (e) => finish(e));
    child.once("close", (code, sig) => {
      if (code === 0) return finish(undefined, Buffer.concat(out).toString("utf8"));
      const stderr = Buffer.concat(err).toString("utf8");
      finish(new Error(stderr.trim().split(/\r?\n/).slice(-3).join("\n") || `${path.basename(resolved)} exited with ${sig ?? code}`));
    });
    const stop = () => finish(signal?.reason ?? new Error("Transcription stopped"));
    const timer = setTimeout(() => finish(new Error("Transcription timed out")), 300_000);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

async function localWhisper(command: string | undefined, wav: Buffer, env: Record<string, string>, signal?: AbortSignal): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-voice-"));
  const file = path.join(dir, "speech.wav");
  fs.writeFileSync(file, wav);
  try {
    if (command) return (await runCommand(command, [file], env, signal)).trim();
    const cmd = WHISPER_COMMANDS.find((c) => resolveCommand(c, env));
    if (!cmd) throw new Error("No whisper command found");
    if (cmd === "whisper") {
      // openai-whisper writes <name>.txt into the output folder.
      await runCommand(cmd, [file, "--output_format", "txt", "--output_dir", dir, "--fp16", "False"], env, signal);
      return fs.readFileSync(path.join(dir, "speech.txt"), "utf8").trim();
    }
    // whisper.cpp: model from WHISPER_MODEL (its CLI needs one), plain text on stdout.
    const model = env.WHISPER_MODEL;
    return (await runCommand(cmd, [...(model ? ["-m", model] : []), "-nt", "-np", "-f", file], env, signal)).replace(/\s+/g, " ").trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `partial`: a live preview of a recording still going on, sent every second or so. Local engines
 * would hold the CPU for each one, so a preview runs only on a cloud engine and is empty otherwise.
 */
export async function transcribe(wavBase64: string, setting: string | undefined, env: Record<string, string>, language?: string, partial = false, words: string[] = VOCABULARY, signal?: AbortSignal): Promise<{ text: string; engine: string }> {
  const wav = Buffer.from(String(wavBase64 ?? ""), "base64");
  if (!wav.length) return { text: "", engine: "" };
  if (wav.length > MAX_AUDIO) throw new Error("Recording too long");
  const want = (setting ?? "auto").trim() || "auto";
  if (want !== "auto") return partial && !CLOUD.includes(want as Engine) ? { text: "", engine: "" } : runEngine(want, wav, env, words, language, signal);
  const engines = partial ? autoEngines(env).filter((e) => CLOUD.includes(e)) : autoEngines(env);
  if (partial && !engines.length) return { text: "", engine: "" };
  if (!engines.length) throw new Error("Dictation needs OPENAI_API_KEY, GROQ_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY in the environment settings, or a whisper command");
  // A provider that is down or out of credit hands over to the next one, and finally to a local whisper.
  let last: unknown;
  for (const e of engines) {
    try {
      return await runEngine(e, wav, env, words, language, signal);
    } catch (err) {
      // Cancelled: no other engine is tried.
      if (signal?.aborted) throw err;
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function runEngine(engine: string, wav: Buffer, env: Record<string, string>, words: string[], language?: string, signal?: AbortSignal): Promise<{ text: string; engine: string }> {
  const audio = wav.toString("base64");
  switch (engine) {
    case "openai":
      return { text: await whisperApi(env.OPENAI_BASE_URL?.replace(/\/+$/, "") || "https://api.openai.com/v1", need(engine, env), env.SOMNIO_OPENAI_STT_MODEL || "gpt-transcribe", wav, words, language, signal), engine };
    case "groq":
      return { text: await whisperApi("https://api.groq.com/openai/v1", need(engine, env), env.SOMNIO_GROQ_STT_MODEL || "whisper-large-v3-turbo", wav, words, language, signal), engine };
    case "gemini": {
      // Google's rolling alias, so a retired model name never breaks dictation.
      const model = env.SOMNIO_GEMINI_STT_MODEL || "gemini-flash-lite-latest";
      const r = await postJson(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { "x-goog-api-key": need(engine, env) }, {
        contents: [{ parts: [{ text: prompt(words) }, { inlineData: { mimeType: "audio/wav", data: audio } }] }],
        generationConfig: { temperature: 0 },
      }, signal);
      return { text: String(r.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "").trim(), engine };
    }
    case "openrouter": {
      const model = env.SOMNIO_OPENROUTER_STT_MODEL || (await openrouterAudioModel());
      const r = await postJson("https://openrouter.ai/api/v1/chat/completions", { Authorization: `Bearer ${need(engine, env)}` }, {
        model,
        temperature: 0,
        messages: [{ role: "user", content: [{ type: "text", text: prompt(words) }, { type: "input_audio", input_audio: { data: audio, format: "wav" } }] }],
      }, signal);
      return { text: String(r.choices?.[0]?.message?.content ?? "").trim(), engine };
    }
    case "whisper":
      return { text: await localWhisper(undefined, wav, env, signal), engine };
    default:
      return { text: await localWhisper(engine, wav, env, signal), engine };
  }
}

let orModel: { at: number; id: string } | null = null;

/** The cheapest OpenRouter model that takes audio input (Google's first), from the live catalog; cached for a day. */
export async function openrouterAudioModel(fetchModels: () => Promise<any[]> = async () => (await (await fetch("https://openrouter.ai/api/v1/models")).json()).data): Promise<string> {
  if (orModel && Date.now() - orModel.at < 86400_000) return orModel.id;
  const models = (await fetchModels()).filter((m) => m?.architecture?.input_modalities?.includes("audio") && !String(m.id).includes(":") && !String(m.id).startsWith("~"));
  const price = (m: any) => Number(m.pricing?.prompt ?? Infinity);
  models.sort((a, b) => Number(!String(a.id).startsWith("google/")) - Number(!String(b.id).startsWith("google/")) || price(a) - price(b));
  const id = models[0]?.id;
  if (!id) throw new Error("No OpenRouter model takes audio; set SOMNIO_OPENROUTER_STT_MODEL");
  orModel = { at: Date.now(), id };
  return id;
}

function need(engine: Exclude<Engine, "whisper">, env: Record<string, string | undefined>): string {
  const k = key(engine, env);
  if (!k) throw new Error(`${KEYS[engine][0]} is not set`);
  return k;
}
