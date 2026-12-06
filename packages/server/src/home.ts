import fs from "node:fs";
import path from "node:path";

import { DEFAULT_NEWS_TOPICS, NEWS_TOPICS, type HomeInfo, type HomeSettings, type NewsItem, type NewsTopic } from "@somnio/protocol";

import { writeAtomic } from "./store.js";

/**
 * What the New page shows besides the composer: the greeting's name and the day's headlines.
 * Headlines come from Google News' public RSS feeds (no key, no cost), fetched at most about twice
 * a day and kept on disk so a restart doesn't fetch again.
 */

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Headlines are fetched again after this long. */
export const NEWS_TTL = 12 * 3600_000;
/** After a failed fetch, wait this long before trying again. */
const RETRY_AFTER = 30 * 60_000;
const PER_TOPIC = 12;
const MAX_FEED_BYTES = 2_000_000;

const SECTION: Record<Exclude<NewsTopic, "top">, string> = {
  world: "WORLD",
  nation: "NATION",
  business: "BUSINESS",
  technology: "TECHNOLOGY",
  science: "SCIENCE",
  health: "HEALTH",
  sports: "SPORTS",
  entertainment: "ENTERTAINMENT",
};

/** "COUNTRY:lang" as Google News names its editions; anything else falls back to US English. */
export function edition(raw: string | undefined): { country: string; lang: string; ceid: string } {
  const m = /^([A-Za-z]{2}):([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,4})?)$/.exec((raw ?? "").trim());
  const country = m ? m[1]!.toUpperCase() : "US";
  const lang = m ? m[2]! : "en";
  return { country, lang, ceid: `${country}:${lang}` };
}

export function feedUrl(topic: NewsTopic, ed: string | undefined): string {
  const e = edition(ed);
  const hl = e.lang.includes("-") ? e.lang : `${e.lang}-${e.country}`;
  const q = `hl=${encodeURIComponent(hl)}&gl=${e.country}&ceid=${encodeURIComponent(e.ceid)}`;
  return topic === "top" ? `https://news.google.com/rss?${q}` : `https://news.google.com/rss/headlines/section/topic/${SECTION[topic]}?${q}`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => {
      if (e[0] === "#") {
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
      }
      return ENTITIES[e.toLowerCase()] ?? all;
    })
    .trim();
}
const tag = (item: string, name: string) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(item);
  return m ? decode(m[1]!) : undefined;
};

/** The items of an RSS 2.0 feed, as headlines. Links other than http(s) are dropped. */
export function parseFeed(xml: string, topic: NewsTopic): NewsItem[] {
  const out: NewsItem[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item = m[1]!;
    let title = tag(item, "title")?.replace(/\s+/g, " ");
    const url = tag(item, "link");
    if (!title || !url || !/^https?:\/\//i.test(url)) continue;
    const source = tag(item, "source");
    // Google News appends " - Source" to every title.
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -source.length - 3).trim();
    const at = Date.parse(tag(item, "pubDate") ?? "");
    out.push({ title, url, topic, ...(source ? { source } : {}), ...(Number.isFinite(at) ? { at } : {}) });
    if (out.length >= PER_TOPIC) break;
  }
  return out;
}

/** Topics in turn, so every chosen topic shows early; a headline already shown under another topic is skipped. */
export function interleave(lists: NewsItem[][]): NewsItem[] {
  const seen = new Set<string>();
  const out: NewsItem[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++)
    for (const l of lists) {
      const it = l[i];
      if (!it) continue;
      const k = it.title.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(it);
    }
  return out;
}

export function topicsOf(s: HomeSettings | undefined): NewsTopic[] {
  const t = s?.news ?? DEFAULT_NEWS_TOPICS;
  return NEWS_TOPICS.filter((x) => t.includes(x));
}

interface Cache {
  key: string;
  fetchedAt: number;
  items: NewsItem[];
}

export class Home {
  private cache: Cache | undefined;
  private inflight: { key: string; run: Promise<void> } | undefined;
  private failedAt = -Infinity;
  private nameCache: { at: number; name?: string } | undefined;
  private readonly file: string;

  constructor(
    dataDir: string,
    private deps: { settings: () => HomeSettings | undefined; claudeHomes: () => string[]; fetch?: Fetch; now?: () => number },
  ) {
    this.file = path.join(dataDir, "news.json");
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Cache;
      if (typeof raw?.key === "string" && Array.isArray(raw.items)) this.cache = raw;
    } catch {
      /* none yet */
    }
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private key(): string {
    const s = this.deps.settings();
    return JSON.stringify([topicsOf(s), edition(s?.edition).ceid]);
  }

  async get(): Promise<HomeInfo> {
    const topics = topicsOf(this.deps.settings());
    const name = this.name();
    if (!topics.length) return { ...(name ? { name } : {}), news: [], fetchedAt: 0 };
    const key = this.key();
    const fresh = this.cache?.key === key && this.now() - this.cache.fetchedAt < NEWS_TTL;
    if (!fresh && this.now() - this.failedAt >= RETRY_AFTER) {
      const run = this.refresh();
      // Nothing to show for these topics yet: wait for the first fetch (briefly).
      if (this.cache?.key !== key) await Promise.race([run, new Promise((r) => setTimeout(r, 8000))]);
    }
    const c = this.cache?.key === key ? this.cache : undefined;
    return { ...(name ? { name } : {}), news: c?.items ?? [], fetchedAt: c?.fetchedAt ?? 0 };
  }

  refresh(): Promise<void> {
    const key = this.key();
    if (this.inflight?.key === key) return this.inflight.run;
    // A fetch for older settings: let it finish, then fetch for the current ones.
    if (this.inflight) return this.inflight.run.then(() => this.refresh());
    const s = this.deps.settings();
    const fetcher = this.deps.fetch ?? ((url, init) => fetch(url, init));
    const one = async (topic: NewsTopic): Promise<NewsItem[]> => {
      const res = await fetcher(feedUrl(topic, s?.edition), { signal: AbortSignal.timeout(15_000), headers: { accept: "application/rss+xml, application/xml" } });
      if (!res.ok) throw new Error(`news ${res.status}`);
      const text = await res.text();
      return parseFeed(text.slice(0, MAX_FEED_BYTES), topic);
    };
    const run = Promise.allSettled(topicsOf(s).map(one))
      .then((results) => {
        const lists = results.map((r) => (r.status === "fulfilled" ? r.value : []));
        if (!lists.some((l) => l.length)) {
          this.failedAt = this.now();
          return;
        }
        this.failedAt = -Infinity;
        this.cache = { key, fetchedAt: this.now(), items: interleave(lists) };
        try {
          writeAtomic(this.file, JSON.stringify(this.cache));
        } catch {
          /* kept in memory */
        }
      })
      .finally(() => {
        this.inflight = undefined;
      });
    this.inflight = { key, run };
    return run;
  }

  /** The greeting's name: the setting, else the first name on the Claude account Somnio or the CLI signed in with. */
  name(): string | undefined {
    const own = this.deps.settings()?.name?.trim();
    if (own) return own;
    if (this.nameCache && this.now() - this.nameCache.at < 10 * 60_000) return this.nameCache.name;
    let name: string | undefined;
    for (const dir of this.deps.claudeHomes()) {
      try {
        const acct = JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8"))?.oauthAccount;
        const full = typeof acct?.displayName === "string" ? acct.displayName.trim() : "";
        if (full) {
          name = full.split(/\s+/)[0];
          break;
        }
      } catch {
        /* no account here */
      }
    }
    this.nameCache = { at: this.now(), name };
    return name;
  }
}
