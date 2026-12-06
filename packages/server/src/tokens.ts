import fs from "node:fs";
import readline from "node:readline";

import type { TokenLine, TokenUsage, TranscriptItem } from "@somnio/protocol";

import { IMAGE_TOKENS, tokensOf } from "./context.js";

/** Raw totals for a session, before they are split into lines. */
export interface TokenTotals {
  model?: string;
  /** Uncached input. */
  input: number;
  /** All output, reasoning included. */
  output: number;
  /** Reasoning, a part of output. */
  thinking: number;
  cacheRead: number;
  cacheWrite: number;
  estimated?: boolean;
  /** Each model's share, when the session used more than one (or its model is unknown). */
  parts?: (Counts & { model?: string })[];
}

const cache = new Map<string, { key: string; totals: TokenTotals | null }>();

/** Files past this size are not read for totals (a scan must stay bounded). */
const MAX_BYTES = 200 * 1024 * 1024;

/**
 * Totals the vendor recorded in its own transcript: Claude's per-message usage (one entry per API
 * message, counted once however many records repeat it), Codex's running token_count. null when the
 * file holds no usage. Cached by size and mtime.
 */
export async function vendorTotals(file: string, format: "claude" | "codex"): Promise<TokenTotals | null> {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > MAX_BYTES) return null;
  const key = `${format}:${st.size}:${st.mtimeMs}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.totals;
  const totals = format === "claude" ? await claudeTotals(file) : await codexTotals(file);
  cache.set(file, { key, totals });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return totals;
}

async function lines(file: string, each: (line: string) => void): Promise<void> {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) if (line) each(line);
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

type Counts = Pick<TokenTotals, "input" | "output" | "thinking" | "cacheRead" | "cacheWrite">;
const zero = (): Counts => ({ input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 });

function add(into: Counts, c: Counts): void {
  into.input += c.input;
  into.output += c.output;
  into.thinking += c.thinking;
  into.cacheRead += c.cacheRead;
  into.cacheWrite += c.cacheWrite;
}

/** One total over every model, keeping each model's share so each is priced at its own rates. */
function combine(parts: Map<string, Counts>, model: string | undefined): TokenTotals | null {
  if (!parts.size) return null;
  const t: TokenTotals = { model, ...zero() };
  for (const c of parts.values()) add(t, c);
  if (parts.size > 1 || !parts.has(model ?? "")) t.parts = [...parts].map(([m, c]) => ({ model: m || undefined, ...c }));
  return t;
}

async function claudeTotals(file: string): Promise<TokenTotals | null> {
  // Streaming writes one record per content block, each carrying the message's usage so far: the last wins.
  const byMessage = new Map<string, Counts & { model: string }>();
  const thinkingChars = new Map<string, number>();
  let model: string | undefined;
  let anon = 0;
  await lines(file, (line) => {
    if (!line.includes('"usage"') && !line.includes('"thinking"')) return;
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      return;
    }
    const m = r?.message;
    if (r?.type !== "assistant" || !m || typeof m !== "object") return;
    if (typeof m.model === "string" && m.model !== "<synthetic>") model = m.model;
    const key = model ?? "";
    for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "thinking" && typeof b.thinking === "string") thinkingChars.set(key, (thinkingChars.get(key) ?? 0) + b.thinking.length);
    const u = m.usage;
    if (!u) return;
    byMessage.set(typeof m.id === "string" ? m.id : `anon${anon++}`, {
      model: key,
      input: n(u.input_tokens),
      output: n(u.output_tokens),
      thinking: 0,
      cacheRead: n(u.cache_read_input_tokens),
      cacheWrite: n(u.cache_creation_input_tokens),
    });
  });
  const parts = new Map<string, Counts>();
  for (const u of byMessage.values()) {
    const c = parts.get(u.model) ?? zero();
    add(c, u);
    parts.set(u.model, c);
  }
  // Claude bills thinking as output without counting it apart: measured from the thinking text.
  for (const [m, c] of parts) c.thinking = Math.min(c.output, Math.ceil((thinkingChars.get(m) ?? 0) / 4));
  return combine(parts, model);
}

async function codexTotals(file: string): Promise<TokenTotals | null> {
  // token_count is a running total: each step's growth goes to the model of the turn it happened in.
  const parts = new Map<string, Counts>();
  const prev = { input: 0, cached: 0, output: 0, reasoning: 0 };
  let model: string | undefined;
  await lines(file, (line) => {
    if (line.includes('"token_count"')) {
      let total: any;
      try {
        total = JSON.parse(line)?.payload?.info?.total_token_usage;
      } catch {
        return; // a torn line
      }
      if (!total) return;
      const cur = { input: n(total.input_tokens), cached: n(total.cached_input_tokens), output: n(total.output_tokens), reasoning: n(total.reasoning_output_tokens) };
      const d = (k: keyof typeof cur) => Math.max(0, cur[k] - prev[k]);
      const cached = d("cached");
      const c = parts.get(model ?? "") ?? zero();
      add(c, { input: Math.max(0, d("input") - cached), output: d("output"), thinking: Math.min(d("output"), d("reasoning")), cacheRead: cached, cacheWrite: 0 });
      parts.set(model ?? "", c);
      Object.assign(prev, cur);
    } else if (line.includes('"turn_context"')) {
      try {
        const m = JSON.parse(line)?.payload?.model;
        if (typeof m === "string") model = m;
      } catch {
        /* a torn line */
      }
    }
  });
  return combine(parts, model);
}

/**
 * Totals counted from the transcript when the vendor recorded none: what was written once (no
 * re-reads of the window), so input is a floor. Marked estimated.
 */
export function transcriptTotals(items: TranscriptItem[], model?: string): TokenTotals {
  const t: TokenTotals = { model, input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, estimated: true };
  for (const it of items) {
    if (it.type === "user") t.input += tokensOf(it.text) + (it.images?.length ?? 0) * IMAGE_TOKENS;
    else if (it.type === "assistant") t.output += tokensOf(it.text);
    else if (it.type === "thinking") {
      const k = tokensOf(it.text);
      t.thinking += k;
      t.output += k;
    } else if (it.type === "tool") {
      let input = "";
      try {
        input = it.input === undefined ? "" : typeof it.input === "string" ? it.input : JSON.stringify(it.input);
      } catch {
        /* unserializable input counts as nothing */
      }
      t.output += tokensOf(input);
      t.input += tokensOf(it.output);
    }
  }
  return t;
}

/** Per-token prices for one model, in USD (OpenRouter's catalog). */
export interface TokenRates {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

/** The breakdown's lines: output shown without its reasoning part, which gets its own line. Costs where every model's rate is known. */
export function tokenLines(t: TokenTotals, ratesFor?: (model: string) => TokenRates | undefined): TokenUsage {
  const parts: (Counts & { model?: string })[] = t.parts ?? [{ ...t, model: t.model }];
  const priced = (pick: (c: Counts) => number, rate: (r: TokenRates) => number | undefined): number | undefined => {
    let usd = 0;
    for (const p of parts) {
      const tokens = pick(p);
      if (!tokens) continue;
      const r = p.model && ratesFor ? ratesFor(p.model) : undefined;
      const v = r && rate(r);
      if (v === undefined) return undefined;
      usd += tokens * v;
    }
    return usd;
  };
  const visible = (c: Counts) => Math.max(0, c.output - c.thinking);
  const anyRates = parts.some((p) => p.model && ratesFor?.(p.model));
  const lines: TokenLine[] = [
    { id: "input", name: "Input", tokens: t.input, usd: priced((c) => c.input, (r) => r.input) },
    { id: "output", name: "Output", tokens: visible(t), usd: priced(visible, (r) => r.output) },
    { id: "thinking", name: "Thinking", tokens: t.thinking, usd: priced((c) => c.thinking, (r) => r.reasoning ?? r.output) },
    { id: "cache_read", name: "Cache read", tokens: t.cacheRead, usd: priced((c) => c.cacheRead, (r) => r.cacheRead ?? r.input) },
    { id: "cache_write", name: "Cache write", tokens: t.cacheWrite, usd: priced((c) => c.cacheWrite, (r) => r.cacheWrite ?? r.input) },
  ];
  if (!anyRates) for (const l of lines) delete l.usd;
  const known = lines.filter((l) => l.usd !== undefined);
  return { model: t.parts && t.parts.length > 1 ? undefined : t.model, lines, usd: anyRates && known.length === lines.length ? known.reduce((sum, l) => sum + l.usd!, 0) : undefined, estimated: t.estimated };
}
