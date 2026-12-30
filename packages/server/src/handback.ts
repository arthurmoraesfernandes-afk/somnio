import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { additions } from "./focus.js";
import type { Helpers } from "./helper-models.js";

/**
 * Focus handbacks: each turn's answer, as the Focus view shows it (its Final Message, else its last
 * message), retold by a helper model in plain prose of at most ~500 words: what the goal was, what
 * was done and what is pending. Made when a turn is first shown in Focus, live or from history, for
 * every vendor alike; cached per turn and answer on disk. The full answer stays one click away.
 */

/** Answers shorter than this are shown as they are: a handback would be no shorter. */
export const HANDBACK_MIN_WORDS = 150;
/** The handback's length the prompt asks for, and the most a reply may run before it is refused. */
export const HANDBACK_WORDS = 500;
const HANDBACK_REFUSE_WORDS = 600;

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
/** Words in a text; scripts written without spaces (Chinese, Japanese, Korean) count two characters as a word. */
export const words = (s: string) => s.replace(CJK, " ").split(/\s+/).filter(Boolean).length + Math.ceil((s.match(CJK)?.length ?? 0) / 2);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** A long answer's head and tail: what is pending and the questions usually come last. */
const ends = (s: string, head: number, tail: number) => (s.length > head + tail ? `${s.slice(0, head)}\n\n[…]\n\n${s.slice(-tail)}` : s);

/** The helper model's input: the request and the answer, fenced. */
export function handbackInput(prompt: string, answer: string): string {
  const esc = (s: string) => s.replace(/<\/?(request|answer)\b[^>]*>/gi, (m) => m.replace(/</g, "&lt;"));
  return `<request>\n${esc(clip(prompt, 3000))}\n</request>\n\n<answer>\n${esc(ends(answer, 6000, 10_000))}\n</answer>`;
}

/**
 * A reply as plain prose: no fences, headings, list markers or leading labels ("Goal:", "**Done:**"),
 * which some models add whatever the prompt says.
 */
export function plainHandback(reply: string): string {
  const label = /^(?:\*\*|__)?(?:goal|objective|what was done|done|work done|completed|pending|next steps?|status|summary|handback|remaining|outstanding|to do|todo)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*/i;
  return reply
    .trim()
    .replace(/^```(?:\w+)?\n([\s\S]*)\n```$/, "$1")
    .split(/\r?\n/)
    .map((l) =>
      l
        // A heading goes whole: its words would read as a sentence fragment.
        .replace(/^\s{0,3}#{1,6}\s.*$/, "")
        .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "")
        .replace(label, "")
        .trimEnd()
    )
    // A line that was only a heading or a label is gone now.
    .filter((l, i, all) => l.trim() || (i > 0 && all[i - 1]!.trim()))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A handback from a helper model, checked; throws when no model answered or the reply fails the checks. */
export async function makeHandback(h: Helpers, prompt: string, answer: string, prefer?: string): Promise<{ text: string; engine: string }> {
  const res = await h.ask(h.prompt("handback"), handbackInput(prompt, answer), 1000, prefer, "handback");
  const text = plainHandback(res.text);
  if (!text) throw new Error(`${res.engine} wrote no handback`);
  if (words(text) > HANDBACK_REFUSE_WORDS) throw new Error(`${res.engine}'s handback ran ${words(text)} words`);
  // A handback leaves things out by design; it may not make any up, nor drop a question to the person.
  const f = additions([answer], text, prompt);
  if (f.invented.length || f.droppedQuestion) throw new Error(`${res.engine}'s handback failed the check: ${[f.invented.length && `added ${f.invented.slice(0, 5).join(", ")}`, f.droppedQuestion && "dropped the question"].filter(Boolean).join("; ")}`);
  return { text, engine: res.engine };
}

export const handbackKey = (prompt: string, answer: string) => createHash("sha256").update(prompt).update("\0").update(answer).digest("hex").slice(0, 32);

interface Entry {
  text: string;
  engine: string;
  at: number;
}

/**
 * Handbacks by turn and answer (handbackKey), oldest dropped past `max`, kept in `file` so history
 * shown again costs nothing. A failure is remembered for a while so a turn isn't asked for again on
 * every render.
 */
export class HandbackCache {
  private readonly entries = new Map<string, Entry>();
  private readonly failed = new Map<string, number>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly file?: string,
    private readonly max = 2000,
    private readonly retryMs = 10 * 60_000
  ) {
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const [k, v] of Array.isArray(raw?.entries) ? raw.entries : []) {
        if (typeof k === "string" && typeof v?.text === "string" && typeof v?.engine === "string") this.entries.set(k, { text: v.text, engine: v.engine, at: Number(v.at) || 0 });
      }
      this.trim();
    } catch {
      // No cache yet, or an unreadable one: start empty.
    }
  }

  get(key: string): Entry | undefined {
    const e = this.entries.get(key);
    if (e) {
      // Most recently used goes last, so the oldest unused are dropped first.
      this.entries.delete(key);
      this.entries.set(key, e);
    }
    return e;
  }

  set(key: string, text: string, engine: string): void {
    this.failed.delete(key);
    this.entries.delete(key);
    this.entries.set(key, { text, engine, at: Date.now() });
    this.trim();
    this.save();
  }

  /** Whether a recent attempt failed: not tried again until `retryMs` passed. */
  failedLately(key: string): boolean {
    const until = this.failed.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.failed.delete(key);
    return false;
  }

  fail(key: string): void {
    this.failed.set(key, Date.now() + this.retryMs);
    while (this.failed.size > this.max) this.failed.delete(this.failed.keys().next().value!);
  }

  get size(): number {
    return this.entries.size;
  }

  private trim(): void {
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }

  private save(): void {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 2000);
    this.timer.unref?.();
  }

  /** Write the cache now (also at shutdown). */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, entries: [...this.entries] }));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.warn(`[somnio] could not save handbacks: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
