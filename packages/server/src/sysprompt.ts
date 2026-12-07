import fs from "node:fs";
import path from "node:path";

import {
  PROMPT_FAMILIES,
  PROMPT_FEATURES,
  PROMPT_KINDS,
  PROMPT_OS,
  PROMPT_ROLES,
  PROMPT_VARS,
  harnessFamily,
  harnessSupport,
  type AgentHarness,
  type AgentProfile,
  type PromptCondition,
  type PromptDelivery,
  type PromptFeature,
  type PromptKind,
  type PromptPreview,
  type PromptSection,
  type PromptSectionView,
  type SeatRole,
} from "@somnio/protocol";

import { BUILTIN_SECTIONS } from "./sysprompt-sections.js";

/**
 * Somnio's own system prompt. It is built for each session from sections, each loading when its
 * condition matches the session: the CLI family and agent, the model, whether the session is one
 * the person started, one an agent nested under itself, a side chat or a seat (reviewer, judge,
 * swarm worker...), which Somnio features are on, and how the prompt reaches the CLI. Claude Code,
 * Codex and Gemini CLI take it in place of their own prompt; other CLIs keep theirs and get only
 * the sections written for adding to it (Somnio's tools and the session's role).
 */

export interface PromptContext {
  family: (typeof PROMPT_FAMILIES)[number];
  agentId: string;
  agentName: string;
  model?: string;
  effort?: string;
  mode?: string;
  cwd: string;
  kind: PromptKind;
  role?: SeatRole;
  /** The session this one was started from. */
  parent?: string;
  session: string;
  features: ReadonlySet<PromptFeature>;
  delivery: PromptDelivery;
  os: (typeof PROMPT_OS)[number];
  shell?: string;
  git: boolean;
  date: string;
  /** MCP servers the CLI gets this session: Somnio's, the library's and the CLI's own. */
  mcp?: string[];
  /** The project's instruction files this CLI doesn't load itself (project-context.ts). */
  instructions?: string;
}

function regex(src: string): RegExp | undefined {
  try {
    return new RegExp(src, "i");
  } catch {
    return undefined;
  }
}

/** True when a section's condition matches the session. */
export function matches(c: PromptCondition | undefined, ctx: PromptContext): boolean {
  if (!c) return true;
  const has = <T>(list: readonly T[] | undefined, v: T) => !list?.length || list.includes(v);
  if (!has(c.family, ctx.family) || !has(c.agent, ctx.agentId) || !has(c.kind, ctx.kind) || !has(c.delivery, ctx.delivery) || !has(c.os, ctx.os)) return false;
  if (!has(c.role, ctx.role ?? "none")) return false;
  if (c.features?.some((f) => !ctx.features.has(f))) return false;
  if (c.without?.some((f) => ctx.features.has(f))) return false;
  const model = ctx.model ?? "";
  if (c.model?.trim()) {
    const re = regex(c.model);
    if (!re || !model || !re.test(model)) return false;
  }
  if (c.notModel?.trim()) {
    const re = regex(c.notModel);
    if (re && model && re.test(model)) return false;
  }
  return true;
}

const VAR = /\{\{\s*([A-Za-z]+)(?::([A-Za-z0-9_-]+))?\s*\}\}/g;
const KNOWN = new Set<string>(PROMPT_VARS);

/** How the CLI names one of Somnio's MCP tools to its model. */
export function toolName(family: PromptContext["family"], name: string): string {
  return family === "claude" || family === "codex" ? `mcp__somnio__${name}` : name;
}

/** Who makes a model, from its id ("claude-...", "openai/gpt-...") or else the CLI family. */
export function modelMaker(model: string | undefined, family: PromptContext["family"]): string {
  const m = (model ?? "").toLowerCase();
  const known: [RegExp, string][] = [
    [/(^|\/)(claude|anthropic)|^(opus|sonnet|haiku|fable)\b/, "Anthropic"],
    [/(^|\/)(gpt|o\d|codex|openai|chatgpt)/, "OpenAI"],
    [/(^|\/)(gemini|gemma|google)/, "Google"],
    [/(^|\/)(grok|x-ai|xai)/, "xAI"],
    [/(^|\/)(kimi|moonshot)/, "Moonshot AI"],
    [/(^|\/)(qwen)/, "Alibaba"],
    [/(^|\/)(deepseek)/, "DeepSeek"],
    [/(^|\/)(glm|z-ai|zhipu)/, "Z.ai"],
    [/(^|\/)(llama|meta)/, "Meta"],
    [/(^|\/)(mistral|codestral|devstral|magistral)/, "Mistral AI"],
  ];
  for (const [re, who] of known) if (re.test(m)) return who;
  return family === "claude" ? "Anthropic" : family === "codex" ? "OpenAI" : family === "gemini" ? "Google" : "";
}

const UPPER = new Set(["gpt", "glm", "ai", "oss"]);

/** A model's name as people say it: claude-opus-5-5 -> Claude Opus 5.5, gpt-6.2-astra -> GPT 6.2 Astra. */
export function modelName(model: string | undefined, family: PromptContext["family"], agentName: string): string {
  const id = (model ?? "").split("/").pop()!.replace(/\[.*\]$/, "").trim();
  const fallback = family === "claude" ? "Claude" : family === "codex" ? "GPT" : family === "gemini" ? "Gemini" : agentName;
  if (!id || id === "default") return fallback;
  const words: string[] = [];
  for (const t of id.split(/[-_\s]+/).filter(Boolean)) {
    if (/^\d{8}$/.test(t) || t === "latest") continue;
    const prev = words[words.length - 1];
    // Version digits split by dashes (claude-opus-5-5) read as one number.
    if (/^\d+$/.test(t) && prev && /^\d+(\.\d+)*$/.test(prev)) words[words.length - 1] = `${prev}.${t}`;
    else words.push(UPPER.has(t.toLowerCase()) ? t.toUpperCase() : /^\d/.test(t) ? t : t[0]!.toUpperCase() + t.slice(1));
  }
  // Claude Code's aliases (opus, sonnet, haiku) name the family too.
  if (family === "claude" && /^(opus|sonnet|haiku|fable)$/i.test(words[0] ?? "")) words.unshift("Claude");
  return words.join(" ") || fallback;
}

function vars(ctx: PromptContext): Record<string, string> {
  return {
    agent: ctx.agentName,
    family: ctx.family,
    model: ctx.model ?? "",
    modelName: modelName(ctx.model, ctx.family, ctx.agentName),
    maker: modelMaker(ctx.model, ctx.family),
    effort: ctx.effort ?? "",
    mode: ctx.mode ?? "",
    cwd: ctx.cwd,
    git: ctx.git ? "yes" : "no",
    os: ctx.os === "mac" ? "macOS" : ctx.os === "windows" ? "Windows" : "Linux",
    shell: ctx.shell ?? "",
    date: ctx.date,
    session: ctx.session,
    parent: ctx.parent ?? "",
    role: ctx.role ?? "",
    mcp: (ctx.mcp ?? []).join(", "),
    instructions: ctx.instructions ?? "",
  };
}

/**
 * A section's text for this session: {{name}} is filled from the context, {{tool:x}} names Somnio's
 * tool x as this CLI shows it. A line with a variable that is empty is left out, so optional facts
 * (the model, the parent session) need no conditions of their own. Unknown names stay as written.
 */
export function render(body: string, ctx: PromptContext): string {
  const v = vars(ctx);
  const out: string[] = [];
  for (const line of body.split("\n")) {
    let empty = false;
    const text = line.replace(VAR, (all, name: string, arg?: string) => {
      if (name === "tool" && arg) return toolName(ctx.family, arg);
      if (!KNOWN.has(name)) return all;
      const value = v[name] ?? "";
      if (!value) empty = true;
      return value;
    });
    if (!empty) out.push(text);
  }
  return out.join("\n").trim();
}

/** The sections that load for a session, in order. */
export function select(sections: PromptSection[], ctx: PromptContext): PromptSection[] {
  return sections.filter((s) => !s.off && s.body.trim() && matches(s.when, ctx)).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function compose(sections: PromptSection[], ctx: PromptContext): { text: string; ids: string[] } {
  const parts: string[] = [];
  const ids: string[] = [];
  for (const s of select(sections, ctx)) {
    const text = render(s.body, ctx);
    if (!text) continue;
    parts.push(text);
    ids.push(s.id);
  }
  return { text: parts.join("\n\n"), ids };
}

/**
 * The harness a session runs with. An agent harness that replaces the system prompt wins as it is.
 * With Settings on "native", the agent's own harness is all there is. Otherwise Somnio's prompt
 * replaces the CLI's where the CLI allows it, else it is added to the CLI's, and the agent's own
 * harness prompt follows it.
 */
export function sessionHarness(profile: AgentProfile, choice: "somnio" | "native" | undefined, sections: PromptSection[], ctx: Omit<PromptContext, "delivery" | "family">): { harness?: AgentHarness; preview: PromptPreview } {
  const own = profile.harness;
  const sup = harnessSupport(profile);
  const ownText = own?.systemPrompt?.trim();
  const ownVia = (mode?: string): "native" | "inline" => (mode === "replace" ? "native" : sup.append);
  if (ownText && own?.systemPromptMode === "replace" && sup.replace !== "none") return { harness: own, preview: { text: ownText, ids: [], delivery: "own", via: "native" } };
  if (choice === "native") return { harness: own, preview: { text: ownText ?? "", ids: [], delivery: "native", via: ownVia(own?.systemPromptMode) } };
  const delivery: PromptDelivery = sup.replace === "native" ? "replace" : "append";
  const { text, ids } = compose(sections, { ...ctx, family: harnessFamily(profile), delivery });
  const full = [text, ownText].filter(Boolean).join("\n\n");
  const preview: PromptPreview = { text: full, ids, delivery, via: delivery === "replace" ? "native" : sup.append };
  if (!full) return { harness: own, preview };
  return { harness: { ...own, systemPrompt: full, systemPromptMode: delivery }, preview };
}

/** True when the folder is inside a git work tree (a .git entry in it or above it). */
export function inGit(cwd: string): boolean {
  let dir = path.resolve(cwd || ".");
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
  return false;
}

export function osName(platform: NodeJS.Platform = process.platform): PromptContext["os"] {
  return platform === "win32" ? "windows" : platform === "darwin" ? "mac" : "linux";
}

export function shellName(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string | undefined {
  const raw = env.SHELL || (platform === "win32" ? env.ComSpec || env.COMSPEC : "") || "";
  const base = raw.split(/[\\/]/).pop()?.replace(/\.exe$/i, "");
  return base || undefined;
}

export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---------------------------------------------------------------------------
// Stored sections
// ---------------------------------------------------------------------------

const ID = /^[A-Za-z0-9._-]{1,80}$/;
/** Built-ins that were merged into others (one identity block): stored copies of them are dropped. */
const RETIRED = new Set(["identity.claude", "identity.codex", "identity.gemini"]);
const MAX_SECTIONS = 300;
const MAX_BODY = 64 * 1024;

const list = <T extends string>(v: unknown, allowed?: readonly string[]): T[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = [...new Set(v.filter((x): x is string => typeof x === "string" && !!x.trim() && (!allowed || allowed.includes(x))))] as T[];
  return out.length ? out : undefined;
};

/** A condition with unknown keys and values dropped. */
export function cleanCondition(raw: unknown): PromptCondition | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const c: PromptCondition = {
    family: list(r.family, PROMPT_FAMILIES),
    agent: list(r.agent),
    model: typeof r.model === "string" && r.model.trim() ? r.model : undefined,
    notModel: typeof r.notModel === "string" && r.notModel.trim() ? r.notModel : undefined,
    kind: list(r.kind, PROMPT_KINDS),
    role: list(r.role, PROMPT_ROLES),
    features: list(r.features, PROMPT_FEATURES),
    without: list(r.without, PROMPT_FEATURES),
    delivery: list(r.delivery, ["replace", "append"]),
    os: list(r.os, PROMPT_OS),
  };
  for (const k of Object.keys(c) as (keyof PromptCondition)[]) if (c[k] === undefined) delete c[k];
  return Object.keys(c).length ? c : undefined;
}

export function cleanSection(raw: unknown): PromptSection | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !ID.test(r.id) || typeof r.body !== "string") return undefined;
  const s: PromptSection = {
    id: r.id,
    title: typeof r.title === "string" && r.title.trim() ? r.title.slice(0, 120) : r.id,
    body: r.body.slice(0, MAX_BODY),
    order: typeof r.order === "number" && Number.isFinite(r.order) ? r.order : 1000,
  };
  const when = cleanCondition(r.when);
  if (when) s.when = when;
  if (r.off === true) s.off = true;
  return s;
}

const same = (a: PromptSection, b: PromptSection) => JSON.stringify(cleanSection(a)) === JSON.stringify(cleanSection(b));

/**
 * Sections as edited in Harness, kept in <dataDir>/system-prompt.json. Only what differs from the
 * shipped built-ins is stored, so built-ins nobody touched follow Somnio's updates.
 */
export class PromptStore {
  private readonly file: string;
  private cache?: { mtime: number; size: number; stored: PromptSection[] };

  constructor(dataDir: string, private readonly builtins: PromptSection[] = BUILTIN_SECTIONS) {
    this.file = path.join(dataDir, "system-prompt.json");
  }

  private stored(): PromptSection[] {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return [];
    }
    if (this.cache && this.cache.mtime === st.mtimeMs && this.cache.size === st.size) return this.cache.stored;
    let stored: PromptSection[] = [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      const items: unknown[] = Array.isArray(raw?.sections) ? raw.sections : [];
      stored = items.map(cleanSection).filter((s): s is PromptSection => !!s && !RETIRED.has(s.id));
    } catch (e) {
      console.warn(`[somnio] system-prompt.json unreadable, using the built-in sections: ${(e as Error).message}`);
    }
    this.cache = { mtime: st.mtimeMs, size: st.size, stored };
    return stored;
  }

  /** The sections in effect: built-ins (or their stored versions), then added ones. */
  sections(): PromptSection[] {
    const stored = new Map(this.stored().map((s) => [s.id, s]));
    const out = this.builtins.map((b) => stored.get(b.id) ?? b);
    const builtinIds = new Set(this.builtins.map((b) => b.id));
    for (const s of stored.values()) if (!builtinIds.has(s.id)) out.push(s);
    return out;
  }

  list(): PromptSectionView[] {
    const base = new Map(this.builtins.map((b) => [b.id, b]));
    return this.sections()
      .map((s) => {
        const b = base.get(s.id);
        return { ...s, builtin: !!b, edited: !!b && !same(s, b), ...(b ? { base: b } : {}) };
      })
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  save(sections: PromptSection[]): PromptSectionView[] {
    if (!Array.isArray(sections)) throw new Error("sections must be a list");
    if (sections.length > MAX_SECTIONS) throw new Error(`At most ${MAX_SECTIONS} sections`);
    const base = new Map(this.builtins.map((b) => [b.id, b]));
    const seen = new Set<string>();
    const keep: PromptSection[] = [];
    for (const raw of sections) {
      const s = cleanSection(raw);
      if (!s) throw new Error(`Invalid section ${JSON.stringify((raw as { id?: unknown })?.id ?? "")}`);
      if (seen.has(s.id)) throw new Error(`Two sections are named ${s.id}`);
      seen.add(s.id);
      const b = base.get(s.id);
      if (!b || !same(s, b)) keep.push(s);
    }
    // A built-in left out of the list is kept, turned off: removing one means not loading it.
    for (const b of this.builtins) if (!seen.has(b.id)) keep.push({ ...b, off: true });
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ v: 1, sections: keep }, null, 2)}\n`);
    fs.renameSync(tmp, this.file);
    this.cache = undefined;
    return this.list();
  }
}
