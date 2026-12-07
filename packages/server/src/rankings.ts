/**
 * Artificial Analysis Intelligence Index for model pickers that sort by ranking. The numbers come
 * from the public leaderboard page (no key needed), refreshed every six hours. A model's score is
 * its best variant's (the reasoning effort AA ranks highest).
 */

type Fetch = typeof fetch;

const PAGE = "https://artificialanalysis.ai/leaderboards/models";
const TTL = 6 * 3600_000;
const TIMEOUT = 20_000;

export interface Ranking {
  slug: string;
  name: string;
  /** Intelligence Index (higher is smarter). */
  index?: number;
  /** List price per million tokens, input and output, as AA reports it. */
  input?: number;
  output?: number;
}

const field = (chunk: string, name: string): string | undefined => new RegExp(`"${name}":("(?:[^"\\\\]|\\\\.)*"|-?[0-9.eE+-]+|null|true|false)`).exec(chunk)?.[1];
const numField = (chunk: string, name: string): number | undefined => {
  const v = field(chunk, name);
  const n = v && v !== "null" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/**
 * Model rows from the leaderboard page's embedded data. The page streams its data as escaped JSON
 * inside script tags; each model row starts with `"release":{"slug":...}`.
 */
export function parseLeaderboard(html: string): Map<string, Ranking> {
  const text = html.replace(/\\"/g, '"');
  const out = new Map<string, Ranking>();
  const parts = text.split('"release":{"slug":"');
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    const slug = part.slice(0, part.indexOf('"'));
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) continue;
    // The row ends where the next one begins.
    const end = part.indexOf('{"id":"');
    const chunk = end > 0 ? part.slice(0, end) : part.slice(0, 4000);
    const name = /"name":"([^"]*)"/.exec(chunk)?.[1] ?? slug;
    const r: Ranking = { slug, name, index: numField(chunk, "intelligenceIndex"), input: numField(chunk, "price1mInputTokens"), output: numField(chunk, "price1mOutputTokens") };
    const prev = out.get(slug);
    const best = [prev?.index, r.index].filter((n): n is number => n !== undefined);
    out.set(slug, prev ? { ...prev, index: best.length ? Math.max(...best) : undefined, input: prev.input ?? r.input, output: prev.output ?? r.output } : r);
  }
  return out;
}

/** Tags a model id can carry that AA doesn't rank separately: dates, aliases, effort levels. */
const TAG = /^(\d{4,8}|latest|preview|exp|experimental|thinking|reasoning|instruct|chat|it|high|medium|low|xhigh|max|minimal|fast|beta|v\d+|\d+k|\d+m|1m)$/;

/** A model id (or label) as an AA slug: "anthropic/claude-opus-5.5[1m]" -> "claude-opus-5-5". */
export function slugOf(s: string): string {
  return s
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, "")
    .replace(/:[a-z-]+$/, "")
    .split("/")
    .pop()!
    .replace(/\([^)]*\)/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export class RankIndex {
  private bySlug = new Map<string, Ranking>();
  private at = 0;
  private failedAt = 0;
  private loading: Promise<void> | null = null;

  constructor(private fetchImpl: Fetch = (...a) => fetch(...a)) {}

  /** Loads the leaderboard when stale; never throws and never waits more than `waitMs`. */
  async ready(waitMs = 2500): Promise<void> {
    if (Date.now() - this.at < TTL && this.bySlug.size) return;
    if (Date.now() - this.failedAt < 5 * 60_000) return;
    this.loading ??= (async () => {
      try {
        const res = await this.fetchImpl(PAGE, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(TIMEOUT) });
        if (!res.ok) {
          this.failedAt = Date.now();
          return;
        }
        const map = parseLeaderboard(await res.text());
        if (map.size) {
          this.bySlug = map;
          this.at = Date.now();
        } else this.failedAt = Date.now();
      } catch {
        this.failedAt = Date.now();
      }
    })().finally(() => (this.loading = null));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.loading, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
  }

  /** Replace the data (tests). */
  load(map: Map<string, Ranking>): void {
    this.bySlug = map;
    this.at = Date.now();
  }

  /** The ranking for a model id (or, failing that, its label). */
  find(id: string, label?: string): Ranking | undefined {
    for (const s of [id, label]) {
      if (!s) continue;
      const slug = slugOf(s);
      if (!slug) continue;
      const exact = this.bySlug.get(slug);
      if (exact) return exact;
      // "gpt-6-2-sol-2026-11-01" or "gemini-4-neon-preview": drop trailing tags one at a time.
      const tokens = slug.replace(/-\d{4}-\d{2}-\d{2}$/, "-00000000").split("-");
      for (let n = tokens.length - 1; n > 0 && TAG.test(tokens[n]!); n--) {
        const hit = this.bySlug.get(tokens.slice(0, n).join("-"));
        if (hit) return hit;
      }
    }
    return undefined;
  }
}
