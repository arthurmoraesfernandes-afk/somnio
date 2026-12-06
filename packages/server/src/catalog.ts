import type { ChoiceOption } from "@somnio/protocol";

const TTL = 10 * 60_000;
const TIMEOUT = 15_000;
const cache = new Map<string, { at: number; models: ChoiceOption[] }>();
const inflight = new Map<string, Promise<ChoiceOption[]>>();

const key = (url: string, prefix = "") => `${prefix}\u0000${url}`;

/** Parse an OpenAI-style model list (`{ data: [...] }` or a bare array) into picker options. */
export function parseCatalog(body: unknown, prefix = ""): ChoiceOption[] {
  const list: unknown[] = Array.isArray(body) ? body : Array.isArray((body as any)?.data) ? (body as any).data : Array.isArray((body as any)?.models) ? (body as any).models : [];
  const out: ChoiceOption[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    const raw = typeof m === "string" ? m : (m as any)?.id;
    if (typeof raw !== "string" || !raw) continue;
    const id = prefix + raw;
    if (seen.has(id)) continue;
    seen.add(id);
    const name = typeof (m as any)?.name === "string" && (m as any).name ? (m as any).name : raw;
    const description = typeof (m as any)?.description === "string" ? (m as any).description.slice(0, 300) : undefined;
    out.push({ id, label: name, ...(description ? { description } : {}) });
  }
  return out;
}

/** The catalog from the last successful fetch, if any (never blocks). */
export function cachedCatalog(url: string, prefix?: string): ChoiceOption[] | undefined {
  return cache.get(key(url, prefix))?.models;
}

/** Fetch a model catalog, cached for ten minutes. A failed fetch falls back to the last good list. */
export function fetchCatalog(url: string, prefix?: string, fetchImpl: typeof fetch = fetch): Promise<ChoiceOption[]> {
  const k = key(url, prefix);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL) return Promise.resolve(hit.models);
  const running = inflight.get(k);
  if (running) return running;
  const p = (async () => {
    try {
      const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT) });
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

const modelCache = new Map<string, { at: number; models: ChoiceOption[] }>();
const modelInflight = new Map<string, Promise<ChoiceOption[]>>();

/**
 * A CLI's own model list, kept for six hours (an empty answer for ten minutes), so a picker
 * that asks every agent at once starts each CLI at most once. A failure counts as an empty answer.
 */
export function cachedModels(key: string, load: () => Promise<ChoiceOption[]>, now = Date.now): Promise<ChoiceOption[]> {
  const hit = modelCache.get(key);
  if (hit && now() - hit.at < (hit.models.length ? 6 * 3600_000 : 10 * 60_000)) return Promise.resolve(hit.models);
  const running = modelInflight.get(key);
  if (running) return running;
  const p = Promise.resolve()
    .then(load)
    .catch(() => [] as ChoiceOption[])
    .then((models) => {
      modelCache.set(key, { at: now(), models });
      return models;
    })
    .finally(() => modelInflight.delete(key));
  modelInflight.set(key, p);
  return p;
}

export function clearModelCache(): void {
  modelCache.clear();
}
