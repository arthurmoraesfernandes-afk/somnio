import type { CloudTokens } from "@somnio/protocol";

import { modelWindow } from "./context.js";

/**
 * Token use of a cloud session, from the usage fields its own events carry, so the context meter and
 * the lifetime totals show what the vendor reports rather than a count of the transcript.
 */

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

const realModel = (m: unknown): string | undefined => (typeof m === "string" && m && m !== "<synthetic>" ? m : undefined);

/** What a Claude cloud conversation's records say about its window now and its tokens so far. */
export interface ClaudeCloudUsage {
  /** The window as the newest main-conversation response left it (input, cache and output tokens), and its size. */
  context?: { used: number; max?: number };
  usage?: CloudTokens;
}

/**
 * Claude Code records (from the events endpoint or a teleported copy): each API message's usage,
 * counted once however many records repeat it (streaming writes one record per content block, the last
 * wins). The window is the newest main-conversation message's usage, the way Claude Code's own /context
 * reads it; its size is the one a turn's result reports for that model (modelUsage.contextWindow), else
 * the model's known window.
 */
export function claudeCloudUsage(records: readonly any[]): ClaudeCloudUsage {
  const byMessage = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
  let thinkingChars = 0;
  let model: string | undefined;
  let anon = 0;
  let last: { used: number; model?: string } | undefined;
  const windows = new Map<string, number>();
  let anyWindow: number | undefined;
  for (const r of records) {
    if (r?.type === "result" && r.modelUsage && typeof r.modelUsage === "object") {
      for (const [m, u] of Object.entries(r.modelUsage as Record<string, any>)) {
        const w = n(u?.contextWindow);
        if (!w) continue;
        windows.set(m, w);
        anyWindow = w;
      }
      continue;
    }
    const m = r?.message;
    if (r?.type !== "assistant" || !m || typeof m !== "object" || r.isApiErrorMessage) continue;
    const mm = realModel(m.model);
    if (mm) model = mm;
    for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "thinking" && typeof b.thinking === "string") thinkingChars += b.thinking.length;
    const u = m.usage;
    if (!u || typeof u !== "object") continue;
    const c = { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) };
    byMessage.set(typeof m.id === "string" ? m.id : `anon${anon++}`, c);
    const used = c.input + c.output + c.cacheRead + c.cacheWrite;
    // A subagent's messages (a copy's sidechain) fill its own window, not this one.
    if (used > 0 && !r.isSidechain && mm) last = { used, model: mm };
  }
  const out: ClaudeCloudUsage = {};
  if (byMessage.size) {
    const t: CloudTokens = { model, input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 };
    for (const c of byMessage.values()) {
      t.input += c.input;
      t.output += c.output;
      t.cacheRead += c.cacheRead;
      t.cacheWrite += c.cacheWrite;
    }
    // Claude bills thinking as output without counting it apart: measured from the thinking text.
    t.thinking = Math.min(t.output, Math.ceil(thinkingChars / 4));
    out.usage = t;
  }
  if (last) {
    const max = (last.model && windows.get(last.model)) || (windows.size === 1 ? anyWindow : undefined) || modelWindow(last.model);
    out.context = max ? { used: last.used, max } : { used: last.used };
  }
  return out;
}

/**
 * A Codex cloud turn's `turn.completed` usage folded into the thread's totals so far. Codex reports
 * the thread's running total (input counts cached input too); a report below the totals already held
 * is a count that started again (a new process), so it adds to them instead.
 */
export function codexCloudUsage(prev: CloudTokens | undefined, usage: unknown, model?: string): CloudTokens | undefined {
  if (!usage || typeof usage !== "object") return prev;
  const u = usage as Record<string, unknown>;
  const cached = n(u.cached_input_tokens);
  const output = n(u.output_tokens);
  const now: CloudTokens = { model: model || prev?.model, input: Math.max(0, n(u.input_tokens) - cached), output, thinking: Math.min(output, n(u.reasoning_output_tokens)), cacheRead: cached, cacheWrite: 0 };
  const sum = (t: CloudTokens) => t.input + t.output + t.cacheRead + t.cacheWrite;
  if (!sum(now)) return prev;
  if (!prev || sum(now) >= sum(prev)) return now;
  return { model: now.model, input: prev.input + now.input, output: prev.output + now.output, thinking: prev.thinking + now.thinking, cacheRead: prev.cacheRead + now.cacheRead, cacheWrite: prev.cacheWrite };
}

export function sameTokens(a: CloudTokens | undefined, b: CloudTokens | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
