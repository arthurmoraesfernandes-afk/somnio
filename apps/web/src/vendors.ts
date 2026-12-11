import type { AgentProfile, ChoiceOption } from "@somnio/protocol";

const files = import.meta.glob("./assets/logos/*.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const url = (name: string): string | undefined => files[`./assets/logos/${name}.svg`];

/** A model maker. mono logos are drawn in the text colour; the others keep their brand colours. */
export interface Vendor {
  id: string;
  name: string;
  logo?: string;
  mono?: boolean;
}

/** Colour logos with parts drawn in currentColor, which an <img> renders black: they get flipped on dark themes. */
export const THEMED_LOGOS = new Set(["kimi-color", "aws-color"].map(url).filter(Boolean));

const V = (id: string, name: string, file: string, mono = false): Vendor => ({ id, name, logo: url(file), mono });

export const VENDORS: Record<string, Vendor> = {
  anthropic: V("anthropic", "Anthropic", "claude-color"),
  openai: V("openai", "OpenAI", "openai", true),
  google: V("google", "Google", "gemini-color"),
  xai: V("xai", "xAI", "grok", true),
  moonshot: V("moonshot", "Moonshot", "kimi-color"),
  alibaba: V("alibaba", "Qwen", "qwen-color"),
  deepseek: V("deepseek", "DeepSeek", "deepseek-color"),
  mistral: V("mistral", "Mistral", "mistral-color"),
  meta: V("meta", "Meta", "meta-color"),
  zhipu: V("zhipu", "Z.ai", "zhipu-color"),
  minimax: V("minimax", "MiniMax", "minimax-color"),
  cohere: V("cohere", "Cohere", "cohere-color"),
  nvidia: V("nvidia", "NVIDIA", "nvidia-color"),
  microsoft: V("microsoft", "Microsoft", "microsoft-color"),
  amazon: V("amazon", "Amazon", "aws-color"),
  perplexity: V("perplexity", "Perplexity", "perplexity-color"),
  ai21: V("ai21", "AI21", "ai21", true),
  nous: V("nous", "Nous", "nousresearch", true),
  liquid: V("liquid", "Liquid", "liquid", true),
  baidu: V("baidu", "Baidu", "baidu-color"),
  bytedance: V("bytedance", "ByteDance", "doubao-color"),
  inflection: V("inflection", "Inflection", "inflection", true),
  openrouter: V("openrouter", "OpenRouter", "openrouter", true),
  cursor: V("cursor", "Cursor", "cursor", true),
  github: V("github", "GitHub", "githubcopilot", true),
  kiro: V("kiro", "Kiro", "kiro-color"),
  goose: V("goose", "goose", "goose", true),
  opencode: V("opencode", "OpenCode", "opencode", true),
  ollama: V("ollama", "Ollama", "ollama", true),
  other: { id: "other", name: "Other" },
};

/** Order of vendor groups in the picker. */
const ORDER = Object.keys(VENDORS);

/** A lab's place in the fixed maker order (unknown labs last). */
export const labRank = (lab: string): number => {
  const i = ORDER.indexOf(lab);
  return i < 0 ? ORDER.length : i;
};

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

export function vendorOf(m: ChoiceOption, agentId?: string): string {
  const v = modelVendor(m.id, m.label);
  if (v !== "other") return v;
  return (agentId && AGENT_VENDOR[agentId]) || "other";
}

/** The logo for an agent profile (by its id, or the command it runs). */
const AGENT_LOGO: Record<string, [string, boolean]> = {
  claude: ["claudecode-color", false],
  codex: ["openai", true],
  openai: ["openai", true],
  gemini: ["geminicli-color", false],
  antigravity: ["antigravity-color", false],
  agy: ["antigravity-color", false],
  opencode: ["opencode", true],
  openrouter: ["openrouter", true],
  grok: ["grok", true],
  copilot: ["githubcopilot", true],
  qwen: ["qwen-color", false],
  cursor: ["cursor", true],
  "cursor-agent": ["cursor", true],
  kimi: ["kimi-color", false],
  kiro: ["kiro-color", false],
  "kiro-cli": ["kiro-color", false],
  goose: ["goose", true],
};

export function agentLogo(agent: Pick<AgentProfile, "id" | "command"> | undefined, id?: string): { src: string; mono: boolean } | undefined {
  const key = agent?.id ?? id ?? "";
  const cmd = (agent?.command ?? "").split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, "") ?? "";
  const hit = AGENT_LOGO[key] ?? AGENT_LOGO[cmd];
  if (!hit) return undefined;
  const src = url(hit[0]);
  return src ? { src, mono: hit[1] } : undefined;
}

export interface ModelRow {
  agentId: string;
  model: ChoiceOption;
  vendor: string;
}

/** Group rows by vendor, in the fixed vendor order, keeping each group's own order. */
export function groupByVendor(rows: ModelRow[]): { vendor: Vendor; rows: ModelRow[] }[] {
  const groups = new Map<string, ModelRow[]>();
  for (const r of rows) {
    const g = groups.get(r.vendor) ?? [];
    g.push(r);
    groups.set(r.vendor, g);
  }
  return [...groups.entries()]
    .sort((a, b) => ORDER.indexOf(a[0]) - ORDER.indexOf(b[0]))
    .map(([v, rows]) => ({ vendor: VENDORS[v] ?? VENDORS.other!, rows }));
}

/** A readable name for a bare model id, for when no list names it ("claude-opus-5-5" reads "Opus 5.5"). */
export function prettyModel(id: string): string {
  let m = id.split("/").pop() ?? id;
  m = m.replace(/[-_](\d{8}|latest)$/i, "").replace(/^claude-/i, "");
  // "opus-5-5" -> "opus 5.5"; a bare "-4-7" style version becomes dotted.
  m = m.replace(/-(\d+)-(\d+)(?=$|[-\[])/, " $1.$2").replace(/-(\d+(?:\.\d+)?)(?=$|[-\[])/, " $1");
  if (/^gpt/i.test(m)) return m.replace(/^gpt/i, "GPT").replace(/ (\d)/, "-$1").replace(/-([a-z])/g, (_, c: string) => ` ${c.toUpperCase()}`);
  return m
    .split(/[-\s]+/)
    .filter(Boolean)
    .map((w) => (/^[a-z]/.test(w) ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");
}
