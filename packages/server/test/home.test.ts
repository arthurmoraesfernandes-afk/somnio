import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { Home, NEWS_TTL, edition, feedUrl, interleave, parseFeed, topicsOf } from "../src/home.js";

const item = (title: string, source: string, link = "https://news.google.com/rss/articles/x?oc=5") =>
  `<item><title>${title} - ${source}</title><link>${link}</link><pubDate>Sat, 05 Dec 2026 18:00:01 GMT</pubDate><source url="https://s.example">${source}</source></item>`;
const feed = (...items: string[]) => `<?xml version="1.0"?><rss><channel><title>t</title>${items.join("")}</channel></rss>`;

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-home-"));

describe("news feeds", () => {
  it("parses Google News items, strips the source suffix and decodes entities", () => {
    const items = parseFeed(feed(item("Chips &amp; AI: what&#39;s next", "TechCrunch"), item("Bad link", "X", "javascript:alert(1)")), "technology");
    expect(items).toEqual([{ title: "Chips & AI: what's next", source: "TechCrunch", url: "https://news.google.com/rss/articles/x?oc=5", topic: "technology", at: Date.parse("Sat, 05 Dec 2026 18:00:01 GMT") }]);
  });

  it("builds edition URLs and falls back to US English", () => {
    expect(edition("BR:pt-419")).toEqual({ country: "BR", lang: "pt-419", ceid: "BR:pt-419" });
    expect(edition("nonsense&x=1").ceid).toBe("US:en");
    expect(feedUrl("top", undefined)).toBe("https://news.google.com/rss?hl=en-US&gl=US&ceid=US%3Aen");
    expect(feedUrl("science", "BR:pt-419")).toBe("https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=pt-419&gl=BR&ceid=BR%3Apt-419");
  });

  it("interleaves topics and drops repeats", () => {
    const a = parseFeed(feed(item("One", "A"), item("Two", "A")), "top");
    const b = parseFeed(feed(item("one", "B"), item("Three", "B")), "technology");
    expect(interleave([a, b]).map((i) => i.title)).toEqual(["One", "Two", "Three"]);
  });

  it("keeps the topic order of NEWS_TOPICS and honours an empty choice", () => {
    expect(topicsOf(undefined)).toEqual(["top", "technology"]);
    expect(topicsOf({ news: ["sports", "world"] })).toEqual(["world", "sports"]);
    expect(topicsOf({ news: [] })).toEqual([]);
  });
});

describe("Home", () => {
  it("fetches once, serves the cache until it expires and keeps it on disk", async () => {
    const dir = tmp();
    let now = 1_000_000;
    const calls: string[] = [];
    const fetch = async (url: string) => {
      calls.push(url);
      return new Response(feed(item(`Headline ${calls.length}`, "Src")));
    };
    const deps = { settings: () => ({ news: ["top" as const] }), claudeHomes: () => [], fetch, now: () => now };
    const home = new Home(dir, deps);
    const first = await home.get();
    expect(first.news.map((n) => n.title)).toEqual(["Headline 1"]);
    expect((await home.get()).news[0]!.title).toBe("Headline 1");
    expect(calls).toHaveLength(1);

    // A restart reads the saved headlines without fetching.
    const again = new Home(dir, deps);
    expect((await again.get()).news[0]!.title).toBe("Headline 1");
    expect(calls).toHaveLength(1);

    now += NEWS_TTL + 1;
    await again.get(); // stale: served while a refresh runs
    await again.refresh();
    expect((await again.get()).news[0]!.title).toBe("Headline 2");
  });

  it("shows no news when no topic is chosen, and backs off after a failure", async () => {
    const dir = tmp();
    let calls = 0;
    const off = new Home(dir, { settings: () => ({ news: [] }), claudeHomes: () => [], fetch: async () => (calls++, new Response("")) });
    expect(await off.get()).toEqual({ news: [], fetchedAt: 0 });
    expect(calls).toBe(0);

    const failing = new Home(dir, { settings: () => undefined, claudeHomes: () => [], fetch: async () => (calls++, new Response("no", { status: 503 })) });
    expect((await failing.get()).news).toEqual([]);
    const after = calls;
    await failing.get();
    expect(calls).toBe(after);
  });

  it("greets by the setting, else the Claude account's first name", async () => {
    const dir = tmp();
    const claude = tmp();
    fs.writeFileSync(path.join(claude, ".claude.json"), JSON.stringify({ oauthAccount: { displayName: "Ada Lovelace" } }));
    let name: string | undefined;
    const home = new Home(dir, { settings: () => ({ news: [], name }), claudeHomes: () => [path.join(dir, "missing"), claude] });
    expect((await home.get()).name).toBe("Ada");
    name = "Countess";
    expect((await home.get()).name).toBe("Countess");
  });
});

describe("Home settings changes", () => {
  it("fetches again for new topics picked while an older fetch runs", async () => {
    let topics: ("top" | "sports")[] = ["top"];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = async (url: string) => {
      if (url.includes("SPORTS")) return new Response(feed(item("Match", "S")));
      await gate;
      return new Response(feed(item("Old", "T")));
    };
    const home = new Home(tmp(), { settings: () => ({ news: topics }), claudeHomes: () => [], fetch });
    const first = home.refresh();
    topics = ["sports"];
    const second = home.refresh();
    release();
    await first;
    await second;
    expect((await home.get()).news.map((n) => n.title)).toEqual(["Match"]);
  });
});
