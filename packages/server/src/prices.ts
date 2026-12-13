import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentProfile, ArtKind } from "@somnio/protocol";

/**
 * Short list prices for model pickers: input/output per million tokens for chat models, or the
 * lab's own unit for media (per image, per megapixel, per second, per million characters).
 * Cache and other extra prices are left out on purpose.
 */

type Fetch = typeof fetch;
type Env = Record<string, string | undefined>;

const OPENROUTER = "https://openrouter.ai/api/v1";
const TTL = 6 * 3600_000;
const TIMEOUT = 15_000;

/** "$3", "$0.15", "$0.0075": at most two significant digits below a dollar. */
export function money(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) return "";
  if (usd === 0) return "$0";
  if (usd >= 100) return `$${Math.round(usd)}`;
  if (usd >= 1) return `$${Number(usd.toFixed(2))}`;
  return `$${Number(usd.toPrecision(2))}`;
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** One number for a model's price: three input tokens for every output token, as Artificial Analysis blends it. */
export const blended = (inputPerM: number, outputPerM: number): number => (3 * inputPerM + outputPerM) / 4;

/** Input/output per million tokens ("$3/$15"). Zero is "free" only for a ":free" model: elsewhere it means the price varies (routers). */
export function tokenPrice(pricing: unknown, free = false): string | undefined {
  const p = pricing as Record<string, unknown> | undefined;
  const input = num(p?.prompt);
  const output = num(p?.completion);
  if (input === undefined || output === undefined) return undefined;
  if (input === 0 && output === 0) return free ? "free" : undefined;
  return `${money(input * 1e6)}/${money(output * 1e6)}`;
}

/**
 * Speech models in OpenRouter's catalog: a price on input alone is per character, a large price
 * on output alone is per second of audio, and both together are text and audio tokens.
 */
export function speechPrice(pricing: unknown, free = false): string | undefined {
  const p = pricing as Record<string, unknown> | undefined;
  const input = num(p?.prompt) ?? 0;
  const output = num(p?.completion) ?? 0;
  if (!input && !output) return free && p?.prompt !== undefined ? "free" : undefined;
  if (input && !output) return `${money(input * 1e6)}/M chars`;
  if (!input && output >= 1e-4) return `${money(output * 60)}/min`;
  return `${money(input * 1e6)}/${money(output * 1e6)}`;
}

/** Image models priced by tokens in the chat catalog: the output image price per million tokens. */
function imageTokenPrice(pricing: unknown): string | undefined {
  const p = pricing as Record<string, unknown> | undefined;
  const out = num(p?.image_output);
  return out ? `${money(out * 1e6)}/M tok` : undefined;
}

/** One OpenRouter image endpoint's pricing list: the base output price in its own unit. */
export function imagePrice(list: unknown): string | undefined {
  if (!Array.isArray(list)) return undefined;
  const out = list.filter((x) => x?.billable === "output_image" && num(x?.cost_usd) !== undefined);
  if (!out.length) return undefined;
  const pick = out.reduce((a, b) => (num(b.cost_usd)! < num(a.cost_usd)! ? b : a));
  const cost = num(pick.cost_usd)!;
  // Tiers (resolution, quality) priced differently: the cheapest one, marked as a floor.
  const from = out.some((x) => x.unit === pick.unit && num(x.cost_usd)! > cost) ? "from " : "";
  switch (pick.unit) {
    case "image":
      return `${from}${money(cost)}/img`;
    case "megapixel":
      return `${from}${money(cost)}/MP`;
    case "token":
      return `${from}${money(cost * 1e6)}/M tok`;
    case "request":
      return `${from}${money(cost)}`;
    default:
      return undefined;
  }
}

/** OpenRouter video `pricing_skus`: the lowest price per second of output, else per million video tokens. */
export function videoPrice(skus: unknown): string | undefined {
  if (!skus || typeof skus !== "object") return undefined;
  let perSecond: number | undefined;
  let perToken: number | undefined;
  let perMpSecond: number | undefined;
  const seen = { s: new Set<number>(), t: new Set<number>(), m: new Set<number>() };
  for (const [k, v] of Object.entries(skus as Record<string, unknown>)) {
    let n = num(v);
    if (n === undefined || /input|reference|minimum|continuation|^long_/.test(k)) continue;
    if (k.startsWith("cents_")) n /= 100;
    if (/megapixel/.test(k)) (perMpSecond = Math.min(perMpSecond ?? n, n)), seen.m.add(n);
    else if (/second/.test(k)) (perSecond = Math.min(perSecond ?? n, n)), seen.s.add(n);
    else if (/^video_tokens/.test(k)) (perToken = Math.min(perToken ?? n, n)), seen.t.add(n);
  }
  // Several tiers (resolution, audio): the cheapest, marked as a floor.
  const from = (set: Set<number>) => (set.size > 1 ? "from " : "");
  if (perSecond !== undefined) return `${from(seen.s)}${money(perSecond)}/s`;
  if (perToken !== undefined) return `${from(seen.t)}${money(perToken * 1e6)}/M tok`;
  if (perMpSecond !== undefined) return `${from(seen.m)}${money(perMpSecond)}/MP·s`;
  return undefined;
}

/** Ids compare without maker, case, dots or a ":variant" tag ("anthropic/claude-opus-5.5" ~ "claude-opus-5-5"). */
export const priceKey = (id: string): string =>
  id
    .toLowerCase()
    .replace(/:[a-z-]+$/, "")
    .split("/")
    .pop()!
    .replace(/\./g, "-");

interface Entry {
  id: string;
  pricing: Record<string, unknown>;
  outputs: string[];
  /** The catalog record as OpenRouter sent it (the models hub reads the other fields). */
  raw: Record<string, unknown>;
}

/**
 * OpenRouter's public catalog of every model (no key needed), refreshed every six hours: the
 * price source for models a CLI lists without prices.
 */
export class PriceIndex {
  private byId = new Map<string, Entry>();
  private byKey = new Map<string, Entry | null>();
  private at = 0;
  private failedAt = 0;
  private loading: Promise<void> | null = null;
  private imageCache = new Map<string, { at: number; price?: string }>();
  /** Why the last load failed, until one succeeds. */
  error?: string;
  private force = false;

  constructor(private fetchImpl: Fetch = (...a) => fetch(...a)) {}

  /**
   * Loads the catalog when stale; never throws (prices are a nicety). Waits at most `waitMs` so an
   * unreachable catalog never holds a picker; a failure isn't retried for five minutes.
   */
  async ready(waitMs = 1500): Promise<void> {
    if (!this.force && Date.now() - this.at < TTL && this.byId.size) return;
    if (Date.now() - this.failedAt < 5 * 60_000) return;
    this.force = false;
    this.loading ??= (async () => {
      try {
        const res = await this.fetchImpl(`${OPENROUTER}/models?output_modalities=all`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT), redirect: "error" });
        if (!res.ok) {
          this.failedAt = Date.now();
          this.error = `HTTP ${res.status}`;
          return;
        }
        const body = (await res.json()) as { data?: unknown[] };
        const byId = new Map<string, Entry>();
        const byKey = new Map<string, Entry | null>();
        for (const m of body.data ?? []) {
          const id = (m as any)?.id;
          const pricing = (m as any)?.pricing;
          if (typeof id !== "string" || !pricing || typeof pricing !== "object") continue;
          const e: Entry = { id, pricing, outputs: (m as any)?.architecture?.output_modalities ?? [], raw: m as Record<string, unknown> };
          byId.set(id.toLowerCase(), e);
          const k = priceKey(id);
          // The same short name from two makers is ambiguous; ":free" and ":batch" twins don't count.
          if (id.includes(":")) continue;
          byKey.set(k, byKey.has(k) && byKey.get(k)?.id !== id ? null : e);
        }
        if (byId.size) {
          this.byId = byId;
          this.byKey = byKey;
          this.at = Date.now();
          this.error = undefined;
        }
      } catch (e) {
        // Offline or blocked: pickers show no prices.
        this.failedAt = Date.now();
        this.error = e instanceof Error ? e.message : String(e);
      }
    })().finally(() => (this.loading = null));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.loading, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
  }

  /** Every catalog record and when it was fetched (empty until a load succeeds). */
  all(): { at: number; models: Record<string, unknown>[] } {
    return { at: this.at, models: [...this.byId.values()].map((e) => e.raw) };
  }

  /** Force the next ready() to load again; the current catalog and its date stay until a load succeeds. */
  invalidate(): void {
    this.force = true;
    this.failedAt = 0;
  }

  /** The catalog entry for a model id from any CLI or provider ("openrouter/x-ai/grok-4", "claude-opus-5-5", "google/..."). */
  find(id: string, maker?: string): Entry | undefined {
    const lower = id.toLowerCase();
    const parts = lower.split("/");
    // "openrouter/x-ai/grok-4" -> "x-ai/grok-4"; also try the maker the caller knows.
    for (let i = 0; i < parts.length - 1; i++) {
      const hit = this.byId.get(parts.slice(i).join("/"));
      if (hit) return hit;
    }
    if (maker) {
      const hit = this.byId.get(`${maker}/${parts[parts.length - 1]}`);
      if (hit) return hit;
    }
    return this.byKey.get(priceKey(id)) ?? undefined;
  }

  /** A chat model's per-token prices (input, output, cache, reasoning), when the catalog knows them. */
  rates(id: string): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number } | undefined {
    const e = this.find(id);
    if (!e) return undefined;
    const p = e.pricing;
    const r = { input: num(p.prompt), output: num(p.completion), cacheRead: num(p.input_cache_read), cacheWrite: num(p.input_cache_write), reasoning: num(p.internal_reasoning) || undefined };
    return r.input === undefined && r.output === undefined ? undefined : r;
  }

  /** A chat model's list price in USD per million tokens, blended 3:1 input:output (0 for ":free" models). */
  cost(id: string): number | undefined {
    const r = this.rates(id);
    if (r?.input === undefined || r.output === undefined) return undefined;
    // Routers report 0: the price depends on the model they route to.
    if (r.input === 0 && r.output === 0 && !this.find(id)?.id.endsWith(":free")) return undefined;
    return blended(r.input * 1e6, r.output * 1e6);
  }

  /** A chat model's "$in/$out" price, when the catalog knows it. */
  chat(id: string): string | undefined {
    const e = this.find(id);
    return e ? tokenPrice(e.pricing, e.id.endsWith(":free")) : undefined;
  }

  /** A media model's price by kind, from the chat catalog (Gemini and OpenAI direct providers). */
  media(id: string, kind: ArtKind, maker: string): string | undefined {
    const e = this.find(id, maker);
    if (!e) return undefined;
    if (kind === "audio") return speechPrice(e.pricing, e.id.endsWith(":free"));
    if (kind === "image") return imageTokenPrice(e.pricing);
    return undefined;
  }

  /** An OpenRouter image model's price, from its endpoints (cached for six hours). */
  async image(id: string): Promise<string | undefined> {
    const hit = this.imageCache.get(id);
    if (hit && Date.now() - hit.at < TTL) return hit.price;
    try {
      const res = await this.fetchImpl(`${OPENROUTER}/images/models/${id.split("/").map(encodeURIComponent).join("/")}/endpoints`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT), redirect: "error" });
      if (!res.ok) return hit?.price;
      const body = (await res.json()) as { endpoints?: { pricing?: unknown }[] };
      const price = imagePrice(body.endpoints?.[0]?.pricing);
      this.imageCache.set(id, { at: Date.now(), price });
      return price;
    } catch {
      return hit?.price;
    }
  }
}

/** Run tasks with at most `limit` in flight. */
export async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/** Codex's sign-in kind from auth.json in its home: "apikey" or "chatgpt". */
function codexAuthMode(env: Env): string | undefined {
  try {
    const home = env.CODEX_HOME || path.join(env.HOME || env.USERPROFILE || os.homedir(), ".codex");
    const auth = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"));
    if (typeof auth?.auth_mode === "string") return auth.auth_mode.toLowerCase();
    return auth?.tokens ? "chatgpt" : auth?.OPENAI_API_KEY ? "apikey" : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a CLI runs its models on the user's subscription, so its picker shows "plan" instead of
 * list prices: Claude and Codex unless an API key is set, Copilot, Cursor and Kiro always, Grok
 * and Kimi unless their API key is set.
 */
export function onPlan(agent: Pick<AgentProfile, "id" | "driver" | "command">, env: Env): boolean {
  const cli = (agent.command || "")
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, "");
  if (agent.driver === "claude") return !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_BASE_URL && !env.CLAUDE_CODE_USE_BEDROCK && !env.CLAUDE_CODE_USE_VERTEX;
  if (agent.driver === "codex") {
    // auth.json says how Codex signed in; a shell-wide OPENAI_API_KEY alone doesn't switch it off the plan.
    const mode = codexAuthMode(env);
    return mode ? mode !== "apikey" : !env.OPENAI_API_KEY;
  }
  if (cli === "copilot" || cli === "cursor-agent" || cli === "kiro-cli") return true;
  if (cli === "grok") return !env.XAI_API_KEY && !env.GROK_API_KEY;
  if (cli === "kimi") return !env.KIMI_API_KEY && !env.MOONSHOT_API_KEY;
  return false;
}
