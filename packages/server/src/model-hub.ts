import { AGENT_VENDOR, modelKey, modelVendor, PREFIX } from "@somnio/protocol";
import type { ChoiceOption, CuratedModel, ModelBenchmark, ModelFacts, ModelHub, ModelHubScope, ModelInfo, ModelLink, ModelPrices, ModelSourceStatus, Sourced } from "@somnio/protocol";

import dataset from "./model-dataset.json" with { type: "json" };

/**
 * The models hub: every model Somnio's agents list, merged with OpenRouter's public catalog (no key
 * needed), the curated dataset in model-dataset.json and, on a model's page, its Hugging Face card.
 * Precedence per field: curated (vendor docs) > Hugging Face > OpenRouter > the CLI's own list.
 * Nothing is guessed: a field no source fills stays undefined.
 */

type Fetch = typeof fetch;
type Raw = Record<string, any>;

export interface CuratedDataset {
  version: string;
  models: CuratedModel[];
}

export const CURATED = dataset as unknown as CuratedDataset;

export interface AgentModels {
  agent: string;
  /** The agent's display name, for the source line of facts only its list gives. */
  name?: string;
  models: ChoiceOption[];
  error?: string;
}

export interface HubInput {
  agents: AgentModels[];
  /** OpenRouter's catalog records and when they were fetched (ms); empty when unreachable. */
  openrouter: { at: number; models: Raw[]; error?: string };
  curated?: CuratedDataset;
  scope?: ModelHubScope;
  /** Today's date for facts read now (tests pin it). */
  today?: string;
}

/** Ids a CLI offers that name a setting, not a model, unless the CLI resolves them. */
const GENERIC = new Set(["default", "auto", "best", "fast", "smart", "latest", "plan", "opusplan", "inherit", "custom"]);

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** USD per token as a string -> USD per million tokens, rounded off float noise. */
const perM = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : Number((n * 1e6).toPrecision(6));
};

const money = (n: number): string => `$${Number(n.toPrecision(4))}`;

const s = <T>(value: T, source: string, asOf: string, url?: string): Sourced<T> => ({ value, source, asOf, ...(url ? { url } : {}) });

/** OpenRouter's "Maker: Model" display name without the maker. */
const orName = (name: unknown, id: string): string => (typeof name === "string" && name ? name.replace(/^[^:]{1,40}:\s+/, "") : id.split("/").pop()!);

/** Maker id for an OpenRouter id: the known vendor, else OpenRouter's own maker prefix. */
function orVendor(id: string): string {
  return idVendor(id) ?? "other";
}

/** Prefixes that route to other makers' models rather than name a maker. */
const ROUTERS = new Set(["openrouter", "opencode", "copilot", "github", "models", "cursor", "kiro"]);

const AA_INDEX: Record<string, string> = {
  intelligence_index: "Intelligence Index",
  coding_index: "Coding Index",
  agentic_index: "Agentic Index",
};

/** What one OpenRouter catalog record says about a model, each figure marked as OpenRouter's. */
export function fromOpenRouter(m: Raw, asOf: string): { facts: ModelFacts; benchmarks: ModelBenchmark[]; links: ModelLink[] } {
  const id: string = m.id;
  const url = `https://openrouter.ai/${id.replace(/^~/, "")}`;
  const src = "OpenRouter";
  const f: ModelFacts = {};
  if (typeof m.description === "string" && m.description.trim()) f.description = s(m.description.trim().slice(0, 1200), src, asOf, url);
  const ctx = num(m.context_length) || num(m.top_provider?.context_length);
  if (ctx) f.contextWindow = s(ctx, src, asOf, url);
  const out = num(m.top_provider?.max_completion_tokens);
  if (out) f.maxOutput = s(out, src, asOf, url);
  const inputs = m.architecture?.input_modalities;
  const outputs = m.architecture?.output_modalities;
  if (Array.isArray(inputs) && inputs.length) f.inputModalities = s(inputs.map(String), src, asOf, url);
  if (Array.isArray(outputs) && outputs.length) f.outputModalities = s(outputs.map(String), src, asOf, url);
  const p = m.pricing ?? {};
  const prices: ModelPrices = {};
  const set = (k: keyof Omit<ModelPrices, "note">, v: unknown) => {
    const n = perM(v);
    if (n !== undefined) prices[k] = n;
  };
  set("input", p.prompt);
  set("output", p.completion);
  set("cacheRead", p.input_cache_read);
  set("cacheWrite", p.input_cache_write);
  if (perM(p.internal_reasoning)) set("reasoning", p.internal_reasoning);
  const notes: string[] = [];
  for (const o of Array.isArray(p.overrides) ? p.overrides : []) {
    const min = num(o?.min_prompt_tokens);
    const i = perM(o?.prompt);
    const c = perM(o?.completion);
    if (min && i !== undefined && c !== undefined) notes.push(`over ${Math.round(min / 1000)}K input tokens: ${money(i)}/${money(c)}`);
  }
  if (perM(p.request)) notes.push(`${money(num(p.request)!)} per request`);
  if (perM(p.web_search)) notes.push(`${money(num(p.web_search)!)} per web search`);
  if (notes.length) prices.note = notes.join("; ");
  // Routers report zero: their price is the routed model's.
  const zero = prices.input === 0 && prices.output === 0 && !id.endsWith(":free");
  if (!zero && (prices.input !== undefined || prices.output !== undefined)) f.pricing = s(prices, src, asOf, url);
  const created = num(m.created);
  if (created) f.released = s(day(created * 1000), "OpenRouter (date listed)", asOf, url);
  if (typeof m.knowledge_cutoff === "string" && m.knowledge_cutoff) f.knowledgeCutoff = s(m.knowledge_cutoff, src, asOf, url);
  if (typeof m.expiration_date === "string" && m.expiration_date) f.retired = s(m.expiration_date, "OpenRouter (removal date)", asOf, url);
  if (typeof m.is_open_weight === "boolean") f.openWeights = s(m.is_open_weight, src, asOf, url);
  const params: string[] = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
  if (params.length) {
    f.reasoning = s(params.includes("reasoning") || !!m.reasoning, src, asOf, url);
    f.tools = s(params.includes("tools"), src, asOf, url);
  }
  const efforts = m.reasoning?.supported_efforts;
  if (Array.isArray(efforts) && efforts.length) f.efforts = s(efforts.map(String), src, asOf, url);

  const benchmarks: ModelBenchmark[] = [];
  const aa = m.benchmarks?.artificial_analysis;
  if (aa && typeof aa === "object") {
    for (const [k, v] of Object.entries(aa)) {
      const n = num(v);
      if (n === undefined) continue;
      const label = AA_INDEX[k] ?? k.replace(/_index$/, "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) + " Index";
      benchmarks.push({ name: `Artificial Analysis ${label}`, score: n, source: "Artificial Analysis via OpenRouter", url: "https://artificialanalysis.ai/leaderboards/models", asOf });
    }
  }
  for (const d of Array.isArray(m.benchmarks?.design_arena) ? m.benchmarks.design_arena : []) {
    const elo = num(d?.elo);
    if (elo === undefined || typeof d?.category !== "string") continue;
    benchmarks.push({ name: `Design Arena ${d.arena ?? ""} ${d.category}`.replace(/\s+/g, " "), score: elo, unit: "Elo", source: "Design Arena via OpenRouter", url: "https://www.designarena.ai/", asOf, ...(num(d.rank) ? { note: `rank ${d.rank}` } : {}) });
  }
  return { facts: f, benchmarks, links: [{ label: "OpenRouter", url }] };
}

const FACT_KEYS: (keyof ModelFacts)[] = ["description", "contextWindow", "maxOutput", "inputModalities", "outputModalities", "pricing", "released", "knowledgeCutoff", "deprecated", "retired", "architecture", "parameters", "openWeights", "license", "reasoning", "efforts", "tools", "rateLimits"];

/** Fill fields `into` lacks, or replace them when `over` is set. */
function mergeFacts(into: ModelFacts, from: ModelFacts, over: boolean): void {
  for (const k of FACT_KEYS) if (from[k] !== undefined && (over || into[k] === undefined)) (into as any)[k] = from[k];
}

function addLinks(into: ModelLink[], links: ModelLink[] | undefined): void {
  for (const l of links ?? []) if (l?.url && !into.some((x) => x.url === l.url)) into.push(l);
}

const pushUnique = (list: string[], ...items: (string | undefined)[]) => {
  for (const i of items) if (i && !list.includes(i)) list.push(i);
};

/** "claude-opus-5-5-20261001" or "gpt-6-2026-11-01" -> without the date; "x-latest" -> "x". */
const undated = (k: string): string => k.replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "");

/**
 * Who an id says makes the model: its explicit maker prefix first ("independent/gpt-4o" is
 * "independent", not OpenAI), looking through routers ("openrouter/x-ai/grok" is xAI); a bare or
 * router-only id falls back to the name ("opencode/claude-x" is Anthropic). Undefined when nothing says.
 */
function idVendor(id: string, label?: string): string | undefined {
  const parts = id.trim().toLowerCase().replace(/^~/, "").split("/").filter(Boolean);
  const maker = parts.length > 1 ? parts[parts.length - 2]!.replace(/^~/, "") : undefined;
  if (maker && !ROUTERS.has(maker)) return PREFIX[maker] ?? maker;
  const v = modelVendor(parts[parts.length - 1] ?? "", label);
  if (v !== "other") return v;
  return maker ? (PREFIX[maker] ?? maker) : undefined;
}

/** "openrouter/x-ai/grok-4" -> ["x-ai/grok-4"]: every "maker/model" pair an id carries, innermost first. */
function qualifiedKeys(id: string): string[] {
  const parts = id.trim().toLowerCase().replace(/^~/, "").split("/").filter(Boolean);
  const last = modelKey(id);
  const out: string[] = [];
  for (let i = parts.length - 2; i >= 0; i--) out.push(`${parts[i]!.replace(/^~/, "")}/${last}`);
  return out;
}

/** Build the hub from what each source gave. Pure: no network, no clock unless `today` is left out. */
export function buildHub(input: HubInput): ModelHub {
  const today = input.today ?? day(Date.now());
  const curated = input.curated ?? CURATED;
  const scope = input.scope ?? "available";
  const byKey = new Map<string, ModelInfo>();
  /** Bare normalized id -> hub key. */
  const index = new Map<string, string>();
  /** Bare ids two makers use ("shared" from maker-a and maker-b): only a maker-qualified id resolves them. */
  const ambiguous = new Set<string>();
  /** "maker/id" -> hub key. */
  const qualified = new Map<string, string>();
  /** "vendor:alias" -> hub key; aliases are short ("opus", "pro") and only count for that vendor's CLI. */
  const aliases = new Map<string, string>();
  const clashing = new Set<string>();
  const curatedKeys = new Set<string>();

  const entry = (key: string, name: string, vendor: string): ModelInfo => {
    let e = byKey.get(key);
    if (!e) {
      e = { key, name, vendor, ids: [], aliases: [], benchmarks: [], links: [], runners: [], sources: [] };
      byKey.set(key, e);
    }
    return e;
  };
  /** `base`, or `base-2`, `base-3`... when another model holds it (an OpenRouter entry for `orId` may keep its own). */
  const freeKey = (base: string, orId?: string): string => {
    let key = base;
    for (let n = 2; byKey.has(key) && !(orId && byKey.get(key)!.openrouterId === orId); n++) key = `${base}-${n}`;
    return key;
  };
  /** A bare match for a maker-qualified id only counts when that entry is the same maker's ("b/shared" is not "a/shared"). */
  const sameMaker = (key: string | undefined, id: string): string | undefined => {
    if (!key || !id.includes("/")) return key;
    const v = idVendor(id);
    return !v || byKey.get(key)?.vendor === v ? key : undefined;
  };
  const bare = (k: string): string | undefined => (ambiguous.has(k) ? undefined : index.get(k) ?? (ambiguous.has(undated(k)) ? undefined : index.get(undated(k))));

  // 1. Curated: vendor docs, every figure sourced and dated.
  for (const c of curated.models) {
    const key = modelKey(c.key);
    const e = entry(key, c.name, c.vendor);
    e.family = c.family;
    const { key: _k, name: _n, vendor: _v, family: _f, ids, aliases: al, benchmarks, links, ...facts } = c;
    mergeFacts(e, facts, true);
    pushUnique(e.ids, ...ids);
    e.benchmarks.push(...(benchmarks ?? []));
    addLinks(e.links, links);
    pushUnique(e.sources, "curated");
    curatedKeys.add(key);
    for (const id of [c.key, ...ids]) {
      index.set(modelKey(id), key);
      for (const q of qualifiedKeys(id)) qualified.set(q, key);
    }
    for (const a of al ?? []) {
      const ak = `${c.vendor}:${modelKey(a)}`;
      // Two models claiming one alias: neither gets it (the CLI's own resolved id decides).
      if (aliases.has(ak) && aliases.get(ak) !== key) clashing.add(ak);
      aliases.set(ak, key);
    }
  }
  for (const ak of clashing) aliases.delete(ak);
  for (const c of curated.models) {
    const e = byKey.get(modelKey(c.key))!;
    pushUnique(e.aliases, ...(c.aliases ?? []).filter((a) => !clashing.has(`${c.vendor}:${modelKey(a)}`)));
  }

  // 2. OpenRouter's catalog: one entry per model. ":free"/":batch" twins fold into their base when it is
  // listed, "~latest" pointers into what they point at; two makers' models with one short name stay apart.
  const orAsOf = input.openrouter.at ? day(input.openrouter.at) : today;
  const pointers: Raw[] = [];
  const variants: Raw[] = [];
  const addOr = (m: Raw) => {
    const id: string = m.id;
    const k = modelKey(id);
    const maker = id.split("/").length > 1 ? id.split("/")[0]!.toLowerCase() : "";
    const vendor = orVendor(id);
    const qualifiedKey = (): string => freeKey(modelKey(`${maker}-${k}`), id);
    let key = qualified.get(`${maker}/${k}`);
    if (!key) {
      const hit = bare(k);
      const other = hit ? byKey.get(hit) : byKey.get(k);
      // A setting-like short name ("openrouter/auto") or one another maker already uses keeps its maker in the key.
      if (GENERIC.has(k)) key = qualifiedKey();
      else if (ambiguous.has(k)) key = qualifiedKey();
      else if (other && (other.openrouterId ? other.openrouterId.split("/")[0]!.toLowerCase() !== maker : other.vendor !== vendor)) {
        ambiguous.add(k);
        key = qualifiedKey();
      } else key = hit ?? k;
    }
    // Whatever the catalog order, a key another OpenRouter model holds (a generated "b-shared" when
    // "b/b-shared" arrives) is never shared: this one takes the next free key.
    const holder = byKey.get(key)?.openrouterId;
    if (holder && holder !== id) key = freeKey(key, id);
    const e = entry(key, orName(m.name, id), vendor);
    if (e.openrouterId) return;
    e.openrouterId = id;
    const { facts, benchmarks, links } = fromOpenRouter(m, orAsOf);
    mergeFacts(e, facts, false);
    // Curated benchmarks first; the live indices after.
    e.benchmarks.push(...benchmarks);
    addLinks(e.links, links);
    if (typeof m.hugging_face_id === "string" && m.hugging_face_id) e.huggingFaceId = m.hugging_face_id;
    pushUnique(e.ids, id, typeof m.canonical_slug === "string" ? m.canonical_slug : undefined);
    pushUnique(e.sources, "openrouter");
    if (!ambiguous.has(k)) index.set(k, key);
    for (const q of [...qualifiedKeys(id), ...(typeof m.canonical_slug === "string" ? qualifiedKeys(m.canonical_slug) : [])]) qualified.set(q, key);
    if (typeof m.canonical_slug === "string" && !ambiguous.has(modelKey(m.canonical_slug))) index.set(modelKey(m.canonical_slug), key);
  };
  for (const m of input.openrouter.models) {
    const id = m?.id;
    if (typeof id !== "string" || !id) continue;
    if (id.startsWith("~")) pointers.push(m);
    else if (id.includes(":")) variants.push(m);
    else addOr(m);
  }
  // A variant with no base listed (only "maker/x:free") is a model of its own.
  for (const m of variants) if (!qualifiedKeys(m.id).some((q) => qualified.has(q))) addOr(m);
  for (const m of pointers) {
    const slug = m.alias_target?.slug;
    const target = typeof slug === "string" ? qualifiedKeys(slug).map((q) => qualified.get(q)).find(Boolean) : undefined;
    if (!target) continue;
    pushUnique(byKey.get(target)!.aliases, m.id.replace(/^~/, ""));
    // An agent listing the pointer itself runs the model it points at.
    for (const q of qualifiedKeys(m.id)) qualified.set(q, target);
  }

  // 3. The agents' own lists: which agent runs what, under which id.
  const resolve = (id: string, agent: string): string | undefined => {
    const k = modelKey(id);
    if (!k) return undefined;
    for (const q of qualifiedKeys(id)) {
      const hit = qualified.get(q);
      if (hit) return hit;
    }
    const vendor = AGENT_VENDOR[agent];
    const alias = vendor ? aliases.get(`${vendor}:${k}`) : undefined;
    // A bare "auto" or "default" in one CLI is not OpenRouter's "openrouter/auto": only that vendor's alias counts.
    if (GENERIC.has(k) && !id.includes("/")) return alias;
    return sameMaker(bare(k), id) ?? alias;
  };
  for (const a of input.agents) {
    for (const m of a.models) {
      if (!m?.id) continue;
      let key = (m.resolved && resolve(m.resolved, a.agent)) || resolve(m.id, a.agent);
      if (!key) {
        const raw = m.resolved || m.id;
        const k = modelKey(raw);
        if (!k || (GENERIC.has(k) && !raw.includes("/"))) continue;
        // A short name another entry already holds (or two makers share): keyed by its maker, else by this agent.
        const maker = raw.includes("/") ? idVendor(raw, m.label) : undefined;
        key = byKey.has(k) || ambiguous.has(k) ? freeKey(modelKey(`${maker ?? a.agent}-${k}`)) : k;
        const e = entry(key, m.label || raw, idVendor(raw, m.label) ?? AGENT_VENDOR[a.agent] ?? "other");
        if (key === k) index.set(k, key);
        for (const q of qualifiedKeys(raw)) qualified.set(q, key);
        pushUnique(e.ids, raw);
      }
      const e = byKey.get(key)!;
      if (!e.runners.some((r) => r.agent === a.agent && r.model === m.id)) e.runners.push({ agent: a.agent, model: m.id });
      if (m.id !== key && !e.ids.includes(m.id) && modelKey(m.id) !== key) pushUnique(e.aliases, m.id);
      if (!e.description && m.description) e.description = s(m.description, `${a.name ?? a.agent} model list`, today);
      pushUnique(e.sources, "cli");
    }
  }

  let models = [...byKey.values()];
  if (scope === "available") models = models.filter((m) => m.runners.length);
  // Vendors in a fixed order would favour some; the list sorts by name within vendor, vendors alphabetically.
  models.sort((a, b) => a.vendor.localeCompare(b.vendor) || a.name.localeCompare(b.name, undefined, { numeric: true }));

  const agentsOk = input.agents.filter((a) => !a.error);
  const sources: ModelSourceStatus[] = [
    { id: "cli", name: "Agent model lists", asOf: today, ok: agentsOk.length > 0 || !input.agents.length, count: input.agents.reduce((n, a) => n + a.models.length, 0), ...(input.agents.some((a) => a.error) ? { error: input.agents.filter((a) => a.error).map((a) => `${a.name ?? a.agent}: ${a.error}`).join("; ") } : {}) },
    { id: "openrouter", name: "OpenRouter", url: "https://openrouter.ai/api/v1/models", ok: input.openrouter.models.length > 0, count: input.openrouter.models.length, ...(input.openrouter.at ? { asOf: new Date(input.openrouter.at).toISOString() } : {}), ...(input.openrouter.error ? { error: input.openrouter.error } : {}) },
    { id: "curated", name: "Curated dataset", asOf: curated.version, ok: true, count: curatedKeys.size },
  ];
  return { models, sources, dataset: curated.version };
}

/**
 * A model by hub key, or by the id an agent lists it under (that agent's runner first, so Gemini
 * CLI's "auto" opens what Gemini CLI runs, not OpenRouter's router), or by any id or alias.
 */
export function findModel(models: ModelInfo[], id: string, agent?: string): ModelInfo | undefined {
  // A picker row: what that agent runs under this id.
  if (agent) {
    const hit = models.find((m) => m.runners.some((r) => r.agent === agent && r.model === id));
    if (hit) return hit;
  }
  // A hub key as the hub list sends it.
  const exact = models.find((m) => m.key === id);
  if (exact) return exact;
  const k = modelKey(id);
  // A bare setting name ("auto", "default") means something else in every CLI: only its agent says what.
  if (GENERIC.has(k) && !id.includes("/")) return undefined;
  const named = models.find((m) => [...m.ids, ...m.aliases].some((x) => x === id) || m.runners.some((r) => r.model === id));
  if (named) return named;
  // By normalized id: a maker-qualified id only finds that maker's model.
  const v = id.includes("/") ? idVendor(id) : undefined;
  const ok = (m: ModelInfo) => !v || m.vendor === v;
  return models.find((m) => m.key === k && ok(m)) ?? models.find((m) => ok(m) && [...m.ids, ...m.aliases].some((x) => modelKey(x) === k));
}

/** Hugging Face's public model API (no key): license, parameter count, architecture. */
export function fromHuggingFace(card: Raw, repo: string, asOf: string): ModelFacts {
  const url = `https://huggingface.co/${repo}`;
  const src = "Hugging Face";
  const f: ModelFacts = {};
  const license = typeof card.cardData?.license === "string" ? card.cardData.license : (Array.isArray(card.tags) ? card.tags : []).find((t: unknown) => typeof t === "string" && t.startsWith("license:"))?.slice("license:".length);
  if (license) f.license = s(String(license), src, asOf, url);
  const total = num(card.safetensors?.total);
  if (total) f.parameters = s(paramCount(total), src, asOf, url);
  const arch = Array.isArray(card.config?.architectures) ? card.config.architectures[0] : undefined;
  const type = typeof card.config?.model_type === "string" ? card.config.model_type : undefined;
  if (arch || type) f.architecture = s([arch, type && type !== arch ? `(${type})` : ""].filter(Boolean).join(" "), src, asOf, url);
  // A public repo with weights (gated ones still download after accepting the license).
  if (card.private === false && total) f.openWeights = s(true, src, asOf, url);
  return f;
}

/** 480_000_000_000 -> "480B", 7_615_616_512 -> "7.6B". */
export function paramCount(n: number): string {
  if (n >= 1e12) return `${Number((n / 1e12).toPrecision(3))}T`;
  if (n >= 1e9) return `${Number((n / 1e9).toPrecision(3))}B`;
  if (n >= 1e6) return `${Number((n / 1e6).toPrecision(3))}M`;
  return String(n);
}

const HUB_TTL = 10 * 60_000;
const HF_TTL = 24 * 3600_000;
const HF_FAIL_TTL = 10 * 60_000;
const HF_MAX = 200;
const HF_TIMEOUT = 10_000;

export interface HubDeps {
  /** OpenRouter's catalog, loaded on demand (the PriceIndex the pickers share). */
  openrouter: { ready(waitMs?: number): Promise<void>; all(): { at: number; models: Raw[] }; invalidate(): void; error?: string };
  /** Every enabled agent's model list. */
  agents: (refresh: boolean) => Promise<AgentModels[]>;
  fetchImpl?: Fetch;
  /** The curated dataset (tests swap it). */
  curated?: CuratedDataset;
  /** No network at all: the curated dataset and the agents' lists only (tests). */
  offline?: boolean;
}

/** The hub with its caches: one built hub per scope for ten minutes, Hugging Face cards for a day (at most 200). */
export class ModelHubService {
  private built = new Map<ModelHubScope, { at: number; hub: ModelHub }>();
  private building = new Map<ModelHubScope, Promise<ModelHub>>();
  private hf = new Map<string, { at: number; facts?: ModelFacts; error?: string }>();
  /** Bumped by each refresh: a build started before it never caches its (older) result. */
  private gen = 0;

  constructor(private deps: HubDeps) {}

  async hub(scope: ModelHubScope = "available", refresh = false): Promise<ModelHub> {
    const hit = this.built.get(scope);
    if (!refresh && hit && Date.now() - hit.at < HUB_TTL) return hit.hub;
    if (!refresh) {
      const pending = this.building.get(scope);
      if (pending) return pending;
    }
    // A refresh makes every scope's copy stale, so a model's page (read from "all") follows it.
    if (refresh) {
      this.built.clear();
      this.building.clear();
      this.gen++;
    }
    const gen = this.gen;
    const job = (async () => {
      if (!this.deps.offline) {
        if (refresh) this.deps.openrouter.invalidate();
        await this.deps.openrouter.ready(8000);
      }
      const agents = await this.deps.agents(refresh);
      const or = this.deps.offline ? { at: 0, models: [] } : this.deps.openrouter.all();
      // A failed refresh keeps the last good catalog with its own date, and says it failed.
      const hub = buildHub({ agents, curated: this.deps.curated, openrouter: { ...or, ...(this.deps.openrouter.error ? { error: this.deps.openrouter.error } : {}) }, scope });
      if (this.deps.offline) hub.sources = hub.sources.map((x) => (x.id === "openrouter" ? { ...x, error: "off" } : x));
      if (gen === this.gen) this.built.set(scope, { at: Date.now(), hub });
      return hub;
    })().finally(() => {
      if (this.building.get(scope) === job) this.building.delete(scope);
    });
    this.building.set(scope, job);
    return job;
  }

  /** One model's page: the hub entry, plus its Hugging Face card when it has open weights. */
  async details(key: string, scope: ModelHubScope = "all", agent?: string): Promise<ModelInfo | null> {
    const find = (h: ModelHub) => findModel(h.models, key, agent);
    let m = find(await this.hub(scope)) ?? (scope === "available" ? find(await this.hub("all")) : undefined);
    if (!m) return null;
    m = structuredClone(m);
    if (m.huggingFaceId && !this.deps.offline) {
      const facts = await this.card(m.huggingFaceId);
      if (facts) {
        mergeFacts(m, facts, false);
        // A curated or OpenRouter "open weights: no" stays; HF only adds what's missing.
        pushUnique(m.sources, "huggingface");
      }
      addLinks(m.links, [{ label: "Hugging Face", url: `https://huggingface.co/${m.huggingFaceId}` }]);
    }
    return m;
  }

  private async card(repo: string): Promise<ModelFacts | undefined> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return undefined;
    const hit = this.hf.get(repo);
    if (hit && Date.now() - hit.at < (hit.facts ? HF_TTL : HF_FAIL_TTL)) return hit.facts;
    let entry: { at: number; facts?: ModelFacts; error?: string };
    try {
      const f = this.deps.fetchImpl ?? fetch;
      const res = await f(`https://huggingface.co/api/models/${repo}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(HF_TIMEOUT), redirect: "follow" });
      entry = res.ok ? { at: Date.now(), facts: fromHuggingFace((await res.json()) as Raw, repo, day(Date.now())) } : { at: Date.now(), error: `HTTP ${res.status}` };
    } catch (e) {
      entry = { at: Date.now(), error: e instanceof Error ? e.message : String(e) };
    }
    this.hf.delete(repo);
    this.hf.set(repo, entry);
    // Oldest first out: a Map keeps insertion order.
    while (this.hf.size > HF_MAX) this.hf.delete(this.hf.keys().next().value!);
    return entry.facts;
  }
}
