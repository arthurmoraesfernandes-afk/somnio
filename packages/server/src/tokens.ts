import fs from "node:fs";
import readline from "node:readline";

import type { TokenLine, TokenUsage, TranscriptItem } from "@somnio/protocol";

import { tokensOf } from "./context.js";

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

async function claudeTotals(file: string): Promise<TokenTotals | null> {
  // Streaming writes one record per content block, each carrying the message's usage so far: the last wins.
  const byMessage = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
  let thinkingChars = 0;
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
    for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "thinking" && typeof b.thinking === "string") thinkingChars += b.thinking.length;
    const u = m.usage;
    if (!u) return;
    byMessage.set(typeof m.id === "string" ? m.id : `anon${anon++}`, {
      input: n(u.input_tokens),
      output: n(u.output_tokens),
      cacheRead: n(u.cache_read_input_tokens),
      cacheWrite: n(u.cache_creation_input_tokens),
    });
  });
  if (!byMessage.size) return null;
  const t: TokenTotals = { model, input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of byMessage.values()) {
    t.input += u.input;
    t.output += u.output;
    t.cacheRead += u.cacheRead;
    t.cacheWrite += u.cacheWrite;
  }
  // Claude bills thinking as output without counting it apart: measured from the thinking text.
  t.thinking = Math.min(t.output, Math.ceil(thinkingChars / 4));
  return t;
}

async function codexTotals(file: string): Promise<TokenTotals | null> {
  let last: any;
  let model: string | undefined;
  await lines(file, (line) => {
    if (line.includes('"token_count"')) {
      try {
        const total = JSON.parse(line)?.payload?.info?.total_token_usage;
        if (total) last = total;
      } catch {
        /* a torn line */
      }
    } else if (line.includes('"turn_context"')) {
      try {
        const m = JSON.parse(line)?.payload?.model;
        if (typeof m === "string") model = m;
      } catch {
        /* a torn line */
      }
    }
  });
  if (!last) return null;
  const cached = n(last.cached_input_tokens);
  return { model, input: Math.max(0, n(last.input_tokens) - cached), output: n(last.output_tokens), thinking: Math.min(n(last.output_tokens), n(last.reasoning_output_tokens)), cacheRead: cached, cacheWrite: 0 };
}

/**
 * Totals counted from the transcript when the vendor recorded none: what was written once (no
 * re-reads of the window), so input is a floor. Marked estimated.
 */
export function transcriptTotals(items: TranscriptItem[], model?: string): TokenTotals {
  const t: TokenTotals = { model, input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, estimated: true };
  for (const it of items) {
    if (it.type === "user") t.input += tokensOf(it.text);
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

/** The breakdown's lines: output shown without its reasoning part, which gets its own line. Costs where a rate is known. */
export function tokenLines(t: TokenTotals, rates?: TokenRates): TokenUsage {
  const cost = (tokens: number, rate?: number) => (rate === undefined ? undefined : tokens * rate);
  const lines: TokenLine[] = [
    { id: "input", name: "Input", tokens: t.input, usd: cost(t.input, rates?.input) },
    { id: "output", name: "Output", tokens: Math.max(0, t.output - t.thinking), usd: cost(Math.max(0, t.output - t.thinking), rates?.output) },
    { id: "thinking", name: "Thinking", tokens: t.thinking, usd: cost(t.thinking, rates?.reasoning ?? rates?.output) },
    { id: "cache_read", name: "Cache read", tokens: t.cacheRead, usd: cost(t.cacheRead, rates?.cacheRead ?? rates?.input) },
    { id: "cache_write", name: "Cache write", tokens: t.cacheWrite, usd: cost(t.cacheWrite, rates?.cacheWrite ?? rates?.input) },
  ];
  const priced = lines.filter((l) => l.usd !== undefined);
  return { model: t.model, lines, usd: priced.length ? priced.reduce((s, l) => s + l.usd!, 0) : undefined, estimated: t.estimated };
}
