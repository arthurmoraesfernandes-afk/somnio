import { createHash } from "node:crypto";
import fs from "node:fs";

import type { AgentDefaults, AgentProfile, ChoiceOption } from "@somnio/protocol";

const TTL = 10 * 60_000;
const TIMEOUT = 15_000;
const cache = new Map<string, { at: number; models: ChoiceOption[] }>();
const inflight = new Map<string, Promise<ChoiceOption[]>>();

const key = (url: string, prefix = "", headers?: Record<string, string>) =>
  `${prefix}\u0000${url}\u0000${headers ? createHash("sha256").update(JSON.stringify(headers)).digest("hex") : ""}`;

/** Gemini API models that cannot drive an agent turn (speech, images, music, embeddings, live audio). */
const NOT_CHAT = /(^|[-/])(tts|image|lyria|embedding|transcribe|aqa|live|robotics|imagen|veo|genie)([-/]|$)|banana|native-audio|computer-use|deep-research|translate/;

/** `${VAR}` references in a string, filled from env. Undefined when a referenced variable is unset. */
export function expandEnv(s: string, env: Record<string, string | undefined>): string | undefined {
  let missing = false;
  const out = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const v = env[name];
    if (!v) missing = true;
    return v ?? "";
  });
  return missing ? undefined : out;
}

/** Where a profile's live model catalog lives, with its headers filled from env. Undefined when there is none or a header's variable is unset. */
export function catalogSource(profile: Pick<AgentProfile, "modelsUrl" | "modelPrefix" | "modelsHeaders">, env: Record<string, string | undefined>): { url: string; prefix?: string; headers?: Record<string, string> } | undefined {
  if (!profile.modelsUrl) return undefined;
  const url = expandEnv(profile.modelsUrl, env);
  if (!url) return undefined;
  let headers: Record<string, string> | undefined;
  for (const [k, v] of Object.entries(profile.modelsHeaders ?? {})) {
    if (!k.trim()) continue;
    const value = expandEnv(v, env);
    if (value === undefined) return undefined;
    (headers ??= {})[k.trim()] = value;
  }
  return { url, prefix: profile.modelPrefix, headers };
}

/**
 * Parse a model list into picker options: OpenAI-style (`{ data: [...] }` or a bare array) or the
 * Gemini API's `{ models: [{ name: "models/x", displayName, supportedGenerationMethods }] }`, where
 * only models that can hold a conversation are kept.
 */
export function parseCatalog(body: unknown, prefix = ""): ChoiceOption[] {
  const list: unknown[] = Array.isArray(body) ? body : Array.isArray((body as any)?.data) ? (body as any).data : Array.isArray((body as any)?.models) ? (body as any).models : [];
  const out: ChoiceOption[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    const gemini = typeof (m as any)?.name === "string" && (m as any).name.startsWith("models/") && !(m as any).id;
    const raw = typeof m === "string" ? m : gemini ? (m as any).name.slice("models/".length) : (m as any)?.id;
    if (typeof raw !== "string" || !raw) continue;
    if (gemini) {
      const methods = (m as any).supportedGenerationMethods;
      if (!Array.isArray(methods) || !methods.includes("generateContent") || NOT_CHAT.test(raw)) continue;
    }
    const id = prefix + raw;
    if (seen.has(id)) continue;
    seen.add(id);
    const named = gemini ? (m as any).displayName : (m as any)?.name;
    const name = typeof named === "string" && named ? named : raw;
    const description = typeof (m as any)?.description === "string" ? (m as any).description.slice(0, 300) : undefined;
    out.push({ id, label: name, ...(description ? { description } : {}) });
  }
  return out;
}

/** The catalog from the last successful fetch, if any (never blocks). */
export function cachedCatalog(url: string, prefix?: string, headers?: Record<string, string>): ChoiceOption[] | undefined {
  return cache.get(key(url, prefix, headers))?.models;
}

/** Fetch a model catalog, cached for ten minutes. A failed fetch falls back to the last good list. */
export function fetchCatalog(url: string, prefix?: string, fetchImpl: typeof fetch = fetch, headers?: Record<string, string>): Promise<ChoiceOption[]> {
  const k = key(url, prefix, headers);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL) return Promise.resolve(hit.models);
  const running = inflight.get(k);
  if (running) return running;
  const p = (async () => {
    try {
      const res = await fetchImpl(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT) });
      if (!res.ok) throw new Error(`Model catalog returned ${res.status}`);
      const models = parseCatalog(await res.json(), prefix);
      if (!models.length) throw new Error("Model catalog is empty");
      cache.set(k, { at: Date.now(), models });
      return models;
    } catch (e) {
      if (hit) return hit.models;
      throw e;
    }
  })().finally(() => inflight.delete(k)); // after set(), even when fetch throws synchronously
  inflight.set(k, p);
  return p;
}

/** Merge model lists, keeping the first entry for each id and the order of first appearance. */
export function mergeModels(...lists: (ChoiceOption[] | undefined)[]): ChoiceOption[] {
  const out: ChoiceOption[] = [];
  const seen = new Set<string>();
  for (const list of lists)
    for (const m of list ?? []) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m);
    }
  return out;
}

export function clearCatalogCache(): void {
  cache.clear();
}

const modelCache = new Map<string, { at: number; models: ChoiceOption[]; disk?: boolean }>();
const modelInflight = new Map<string, Promise<ChoiceOption[]>>();
const MODEL_TTL = 6 * 3600_000;
let modelFile: string | undefined;
let modelSave: ReturnType<typeof setTimeout> | undefined;
let modelWrite: Promise<void> = Promise.resolve();

/** Cache keys name the agent's env, secrets included: only their digest is kept, and written. */
const modelKey = (key: string) => createHash("sha256").update(key).digest("hex");

/**
 * Keeps non-empty model lists in `file` across launches, so opening the app doesn't start every
 * installed CLI at once just to list its models (each list still expires after six hours).
 */
export async function persistModels(file: string, now = Date.now): Promise<void> {
  modelFile = file;
  try {
    const raw = JSON.parse(await fs.promises.readFile(file, "utf8")) as Record<string, { at?: unknown; models?: unknown }>;
    for (const [k, v] of Object.entries(raw)) {
      if (modelCache.has(k) || typeof v?.at !== "number" || !Array.isArray(v.models) || !v.models.length || now() - v.at >= MODEL_TTL) continue;
      modelCache.set(k, { at: v.at, models: v.models as ChoiceOption[], disk: true });
    }
  } catch {
    /* none yet */
  }
}

function saveModels(): void {
  if (!modelFile || modelSave) return;
  modelSave = setTimeout(() => {
    modelSave = undefined;
    const file = modelFile;
    if (!file) return;
    const keep = JSON.stringify(Object.fromEntries([...modelCache].filter(([, v]) => v.models.length)));
    const tmp = `${file}.${process.pid}.tmp`;
    // One write at a time: two sharing the tmp file could leave it torn.
    modelWrite = modelWrite.then(() => fs.promises.writeFile(tmp, keep).then(() => fs.promises.rename(tmp, file))).catch(() => undefined);
  }, 2000);
  modelSave.unref?.();
}

/**
 * A CLI's own model list, kept for six hours (an empty answer for ten minutes), so a picker
 * that asks every agent at once starts each CLI at most once. A failure counts as an empty answer.
 * force: ask the CLI now (a refresh), joining a request already running.
 */
export function cachedModels(rawKey: string, load: () => Promise<ChoiceOption[]>, now = Date.now, force = false): Promise<ChoiceOption[]> {
  const key = modelKey(rawKey);
  // A refresh asks the CLI again; an empty answer keeps the list it had.
  if (force) return fetchModels(key, load, now, true);
  const hit = modelCache.get(key);
  if (hit && now() - hit.at < (hit.models.length ? MODEL_TTL : 10 * 60_000)) {
    // A list kept from an earlier launch is shown at once and asked again later, one CLI at a time.
    // Each re-read can briefly hold the app on Windows (starting a native CLI): lists under an hour old stay.
    if (hit.disk && now() - hit.at > 3600_000) {
      hit.disk = false;
      refreshing = refreshing.then(() => new Promise<void>((r) => setTimeout(r, Math.max(1000, quietUntil - Date.now())).unref?.())).then(() => fetchModels(key, load, now, true).then(() => undefined));
    }
    return Promise.resolve(hit.models);
  }
  return fetchModels(key, load, now);
}

/** Lists from an earlier launch are re-read one at a time, after the app has settled. */
let refreshing: Promise<void> = Promise.resolve();
const quietUntil = Date.now() + 20_000;

function fetchModels(key: string, load: () => Promise<ChoiceOption[]>, now: () => number, refresh = false): Promise<ChoiceOption[]> {
  const running = modelInflight.get(key);
  if (running) return running;
  const p = Promise.resolve()
    .then(load)
    .catch(() => [] as ChoiceOption[])
    .then((models) => {
      // A background re-read that came back empty (a CLI that timed out, say) keeps the list it had.
      const prev = modelCache.get(key);
      if (refresh && !models.length && prev?.models.length) return prev.models;
      modelCache.set(key, { at: now(), models });
      if (models.length) saveModels();
      return models;
    })
    .finally(() => modelInflight.delete(key));
  modelInflight.set(key, p);
  return p;
}

const defaultsCache = new Map<string, { at: number; value: Promise<AgentDefaults> }>();

/** A driver's defaults, kept for 30 seconds: they follow config files the user may edit at any time. */
export function cachedDefaults(key: string, load: () => Promise<AgentDefaults>, now = Date.now): Promise<AgentDefaults> {
  const hit = defaultsCache.get(key);
  if (hit && now() - hit.at < 30_000) return hit.value;
  const value = Promise.resolve().then(load).catch(() => ({}) as AgentDefaults);
  defaultsCache.set(key, { at: now(), value });
  return value;
}

export function clearModelCache(): void {
  defaultsCache.clear();
  modelCache.clear();
  saveModels();
}
