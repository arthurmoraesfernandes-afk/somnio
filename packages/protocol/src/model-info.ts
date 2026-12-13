/**
 * Models hub: one page per model, merged from the CLIs' own model lists, OpenRouter's public
 * catalog, Hugging Face model cards and a curated dataset in the repo. Every figure carries where
 * it came from and when; a field nobody published stays undefined and the UI shows it as unknown.
 */

/** A figure with its source and the date it was published or read (YYYY-MM-DD). */
export interface Sourced<T> {
  value: T;
  source: string;
  url?: string;
  asOf: string;
}

/** USD per million tokens, unless `note` says otherwise. */
export interface ModelPrices {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  /** Long-context tiers, batch discounts, per-request fees. */
  note?: string;
}

export interface ModelBenchmark {
  name: string;
  score: number;
  unit?: string;
  source: string;
  url?: string;
  asOf: string;
  note?: string;
}

export interface ModelRateLimit {
  tier: string;
  rpm?: number;
  /** Requests per second (xAI publishes per-second limits). */
  rps?: number;
  rpd?: number;
  tpm?: number;
  inputTpm?: number;
  outputTpm?: number;
}

export interface ModelLink {
  label: string;
  url: string;
}

export type Modality = "text" | "image" | "audio" | "video" | "file" | (string & {});

/** The fields every source can fill. */
export interface ModelFacts {
  description?: Sourced<string>;
  contextWindow?: Sourced<number>;
  maxOutput?: Sourced<number>;
  inputModalities?: Sourced<Modality[]>;
  outputModalities?: Sourced<Modality[]>;
  pricing?: Sourced<ModelPrices>;
  released?: Sourced<string>;
  knowledgeCutoff?: Sourced<string>;
  deprecated?: Sourced<string>;
  retired?: Sourced<string>;
  architecture?: Sourced<string>;
  parameters?: Sourced<string>;
  openWeights?: Sourced<boolean>;
  license?: Sourced<string>;
  reasoning?: Sourced<boolean>;
  efforts?: Sourced<string[]>;
  tools?: Sourced<boolean>;
  rateLimits?: Sourced<ModelRateLimit[]>;
}

/** One entry of the curated dataset (packages/server/src/model-dataset.json). */
export interface CuratedModel extends ModelFacts {
  key: string;
  name: string;
  vendor: string;
  family?: string;
  /** API ids, dated snapshots and provider ids. */
  ids: string[];
  /** CLI aliases and "-latest" pointers. */
  aliases?: string[];
  benchmarks?: ModelBenchmark[];
  links?: ModelLink[];
}

/** A Somnio agent that lists the model, and the id it uses there. */
export interface ModelRunner {
  agent: string;
  model: string;
}

/** A model as the hub shows it. */
export interface ModelInfo extends ModelFacts {
  /** Stable key: the canonical id, without maker prefix, lower-case, dots as dashes. */
  key: string;
  name: string;
  /** Maker id (apps/web vendors.ts ids: anthropic, openai, google, xai, ...). */
  vendor: string;
  family?: string;
  ids: string[];
  aliases: string[];
  benchmarks: ModelBenchmark[];
  links: ModelLink[];
  /** Somnio agents whose model list holds it. Empty: known from the catalogs only. */
  runners: ModelRunner[];
  /** OpenRouter's id, when its catalog carries the model. */
  openrouterId?: string;
  /** Hugging Face repo, for open-weights models. */
  huggingFaceId?: string;
  /** Which sources filled this entry ("cli", "openrouter", "curated", "huggingface"). */
  sources: string[];
}

export interface ModelSourceStatus {
  id: "cli" | "openrouter" | "curated" | "huggingface" | (string & {});
  name: string;
  url?: string;
  /** When the data was fetched (ISO), or the dataset's version date. */
  asOf?: string;
  ok: boolean;
  error?: string;
  count?: number;
}

export interface ModelHub {
  models: ModelInfo[];
  sources: ModelSourceStatus[];
  /** Curated dataset version (YYYY-MM-DD). */
  dataset: string;
}

/** Hub scope: models Somnio's agents can run, or every model the catalogs know. */
export type ModelHubScope = "available" | "all";

/**
 * A model id from any CLI or provider as a hub key: "openrouter/anthropic/claude-opus-5.5:batch",
 * "claude-opus-5-5[1m]" and "Claude-Opus-5.5" all become "claude-opus-5-5".
 */
export function modelKey(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/:[a-z0-9-]+$/, "")
    .replace(/^~/, "")
    .split("/")
    .pop()!
    .replace(/[._\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Price blended three input tokens to one output, as Artificial Analysis does (USD per million). */
export function blendedPrice(p: ModelPrices | undefined): number | undefined {
  if (p?.input === undefined || p.output === undefined) return undefined;
  return (3 * p.input + p.output) / 4;
}

/** "200K", "1M", "1.05M", "8,192" -> compact token count. */
export function tokenCount(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "";
  if (n >= 1e6) return `${Number((n / 1e6).toFixed(n % 1e6 ? 2 : 0))}M`;
  if (n >= 1e3) return `${Number((n / 1e3).toFixed(n % 1e3 ? 1 : 0))}K`;
  return String(n);
}

/** OpenRouter-style "maker/model" prefixes. */
export const PREFIX: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  "x-ai": "xai",
  xai: "xai",
  moonshotai: "moonshot",
  moonshot: "moonshot",
  qwen: "alibaba",
  alibaba: "alibaba",
  deepseek: "deepseek",
  mistralai: "mistral",
  mistral: "mistral",
  "meta-llama": "meta",
  meta: "meta",
  "z-ai": "zhipu",
  zai: "zhipu",
  thudm: "zhipu",
  minimax: "minimax",
  cohere: "cohere",
  nvidia: "nvidia",
  microsoft: "microsoft",
  amazon: "amazon",
  perplexity: "perplexity",
  ai21: "ai21",
  nousresearch: "nous",
  liquid: "liquid",
  baidu: "baidu",
  bytedance: "bytedance",
  "bytedance-seed": "bytedance",
  inflection: "inflection",
  openrouter: "openrouter",
  github: "github",
  cursor: "cursor",
};

const NAME_RULES: [RegExp, string][] = [
  [/claude|opus|sonnet|haiku|fable/, "anthropic"],
  [/gpt|codex|\bo[1-9](-|$)|chatgpt|davinci/, "openai"],
  [/gemini|gemma|palm/, "google"],
  [/grok/, "xai"],
  [/kimi|moonshot/, "moonshot"],
  [/qwen|qwq/, "alibaba"],
  [/deepseek/, "deepseek"],
  [/mistral|mixtral|codestral|devstral|magistral|ministral|pixtral/, "mistral"],
  [/llama/, "meta"],
  [/glm|zhipu/, "zhipu"],
  [/minimax|abab/, "minimax"],
  [/command-|cohere/, "cohere"],
  [/nemotron|nvidia/, "nvidia"],
  [/\bphi-|wizardlm/, "microsoft"],
  [/nova-|titan/, "amazon"],
  [/sonar|perplexity/, "perplexity"],
  [/jamba/, "ai21"],
  [/hermes/, "nous"],
  [/\blfm/, "liquid"],
  [/ernie/, "baidu"],
  [/doubao|seed-/, "bytedance"],
];

/** Who makes a model, from its id (and label). Router prefixes such as "openrouter/" are looked through. */
export function modelVendor(id: string, label = ""): string {
  const parts = id.toLowerCase().split("/").filter(Boolean);
  // "openrouter/anthropic/claude-x": the maker is the segment before the model name.
  for (let i = parts.length - 2; i >= 0; i--) {
    const v = PREFIX[parts[i]!];
    if (v && v !== "openrouter") return v;
  }
  const text = `${parts[parts.length - 1] ?? ""} ${label.toLowerCase()}`;
  for (const [re, v] of NAME_RULES) if (re.test(text)) return v;
  if (parts.includes("openrouter")) return "openrouter";
  return "other";
}

/** What a vendor CLI's own models default to when the id says nothing (Claude Code's "default", say). */
export const AGENT_VENDOR: Record<string, string> = {
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
  antigravity: "google",
  grok: "xai",
  kimi: "moonshot",
  qwen: "alibaba",
  openrouter: "openrouter",
  copilot: "github",
  cursor: "cursor",
  kiro: "kiro",
  goose: "goose",
  opencode: "opencode",
};

