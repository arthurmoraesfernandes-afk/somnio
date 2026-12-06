// Builds the Library's catalog: ready-to-install plugins, MCP servers and skills.
//
//   npx tsx scripts/library-catalog.ts [--out <dir>] [--history <file>] [--snapshot]
//
// Sources: Anthropic's plugin marketplaces, OpenAI's Codex plugin marketplace, the Gemini CLI
// extension gallery (Google-owned ones plus the top of the community), verified publishers in the
// MCP registry, and GitHub repositories ranked by stars, star growth and Hacker News buzz. Only
// entries Somnio can install are kept. The weekly workflow (.github/workflows/library-catalog.yml)
// publishes the result to the `catalog` branch, which the app reads; --snapshot also refreshes the
// copy bundled with the server.
//
// Star growth comes from earlier runs (history.json on the same branch); without enough history it
// is read from the stargazer timeline when the token allows, else estimated from the repo's age.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CatalogItem, CatalogSource, LibraryCatalog } from "../packages/protocol/src/index.ts";
import { catalogScore, githubRepo } from "../packages/server/src/library-catalog.ts";
import { fromRegistry } from "../packages/server/src/library.ts";

const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const OUT = path.resolve(flag("--out") ?? "catalog-out");
const HISTORY = flag("--history");
const SNAPSHOT = args.includes("--snapshot");
// In Actions the workflow's token; elsewhere only an explicit one (a proxy may authenticate for us).
const TOKEN = process.env.CATALOG_TOKEN || (process.env.GITHUB_ACTIONS ? process.env.GITHUB_TOKEN : "") || "";
const RAW = "https://raw.githubusercontent.com";
const DAY = 86_400_000;
const NOW = Date.now();

const log = (...a: unknown[]) => console.error(...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function get(url: string, headers: Record<string, string> = {}): Promise<Response | undefined> {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": "somnio-catalog", ...headers }, signal: AbortSignal.timeout(60_000) });
      if (res.status === 429 || res.status >= 500) {
        await sleep(2000 * (i + 1));
        continue;
      }
      return res;
    } catch {
      await sleep(1000 * (i + 1));
    }
  }
  return undefined;
}
async function json(url: string, headers?: Record<string, string>): Promise<any> {
  const res = await get(url, headers);
  return res?.ok ? res.json().catch(() => undefined) : undefined;
}
const gh = (url: string) => json(url.startsWith("http") ? url : `https://api.github.com/${url}`, { accept: "application/vnd.github+json", ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) });
async function exists(repo: string, file: string): Promise<boolean> {
  const res = await get(`${RAW}/${repo}/HEAD/${file}`);
  if (res) await res.body?.cancel().catch(() => undefined);
  return !!res?.ok;
}
/** Runs `fn` over `list` with at most `n` at a time. */
async function pool<T, R>(list: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await fn(list[i]!, i);
      }
    }),
  );
  return out;
}
const clip = (s: unknown, n = 280): string | undefined => {
  if (typeof s !== "string") return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  return !t ? undefined : t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

// ---------------------------------------------------------------------------
// GitHub repository facts
// ---------------------------------------------------------------------------

interface Repo {
  full: string;
  stars: number;
  description?: string;
  pushed?: number;
  created?: number;
  archived?: boolean;
  topics?: string[];
  homepage?: string;
  growth?: number;
  growthEstimated?: boolean;
  buzz?: number;
}
const repos = new Map<string, Repo>();
const key = (full: string) => full.toLowerCase();
function remember(r: any): void {
  if (!r?.full_name) return;
  repos.set(key(r.full_name), {
    full: r.full_name,
    stars: r.stargazers_count ?? 0,
    description: r.description ?? undefined,
    pushed: r.pushed_at ? Date.parse(r.pushed_at) : undefined,
    created: r.created_at ? Date.parse(r.created_at) : undefined,
    archived: !!r.archived,
    topics: r.topics,
    homepage: r.homepage || undefined,
  });
}

let lastSearch = 0;
let searchGap = 6500;
async function search(q: string, page = 1): Promise<any[]> {
  // The search API allows 30 requests a minute when authenticated, 10 otherwise.
  const gap = searchGap;
  const wait = lastSearch + gap - Date.now();
  if (wait > 0) await sleep(wait);
  lastSearch = Date.now();
  const r = await gh(`search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=100&page=${page}`);
  return Array.isArray(r?.items) ? r.items : [];
}

/** Stars for repositories not seen yet, a few per search query. */
async function lookup(list: string[]): Promise<void> {
  const todo = [...new Set(list.map(key))].filter((k) => !repos.has(k));
  let batch: string[] = [];
  const flush = async () => {
    if (!batch.length) return;
    for (const r of await search(batch.map((b) => `repo:${b}`).join(" "))) remember(r);
    batch = [];
  };
  for (const r of todo) {
    if ([...batch, r].map((b) => `repo:${b}`).join(" ").length > 240) await flush();
    batch.push(r);
  }
  await flush();
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

const items: CatalogItem[] = [];
const taken = new Set<string>();
function add(item: CatalogItem): void {
  if (taken.has(item.id)) return;
  taken.add(item.id);
  items.push(item);
}

/** The repository a Claude marketplace entry installs from, when it is on GitHub. */
function entryRepo(src: any, market: string): string | undefined {
  if (typeof src === "string") return market;
  if (src?.source === "github" && typeof src.repo === "string") return src.repo;
  return typeof src?.url === "string" ? githubRepo(src.url) : undefined;
}

async function claudeMarketplace(repo: string, source: CatalogSource, official: boolean): Promise<void> {
  const m = await json(`${RAW}/${repo}/HEAD/.claude-plugin/marketplace.json`);
  if (!Array.isArray(m?.plugins)) return log(`! ${repo}: no marketplace`);
  const list = m.plugins.filter((p: any) => typeof p?.name === "string");
  await lookup(list.map((p: any) => entryRepo(p.source, repo)).filter(Boolean));
  for (const p of list) {
    const r = entryRepo(p.source, repo);
    const own = r && key(r) !== key(repo) ? repos.get(key(r)) : undefined;
    add({
      id: `${source}:${repo}/${p.name}`,
      kind: "plugin",
      source,
      official,
      name: p.name,
      title: p.displayName,
      description: clip(p.description),
      category: p.category,
      repo: own?.full,
      homepage: p.homepage ?? (own ? `https://github.com/${own.full}` : undefined),
      stars: own?.stars,
      install: { type: "plugin", marketplace: repo, plugin: p.name },
    });
  }
  log(`${repo}: ${list.length}`);
}

async function codexMarketplace(repo: string): Promise<void> {
  const m = await json(`${RAW}/${repo}/HEAD/.agents/plugins/marketplace.json`);
  if (!Array.isArray(m?.plugins)) return log(`! ${repo}: no Codex marketplace`);
  let kept = 0;
  await pool(m.plugins as any[], 8, async (p) => {
    const rel = typeof p?.source?.path === "string" ? p.source.path.replace(/^\.\//, "").replace(/\/$/, "") : undefined;
    if (!rel || typeof p.name !== "string") return;
    const manifest = (await json(`${RAW}/${repo}/HEAD/${rel}/.codex-plugin/plugin.json`)) ?? (await json(`${RAW}/${repo}/HEAD/${rel}/plugin.json`));
    if (!manifest) return;
    // Plugins that are only a ChatGPT app connection carry nothing another agent can run.
    const mcp = typeof manifest.mcpServers === "string" ? await json(`${RAW}/${repo}/HEAD/${rel}/${manifest.mcpServers.replace(/^\.\//, "")}`) : manifest.mcpServers;
    const hasMcp = !!mcp && Object.keys(mcp.mcpServers ?? mcp).length > 0;
    if (!manifest.skills && !hasMcp) return;
    kept++;
    const ui = manifest.interface ?? {};
    add({
      id: `openai:${repo}/${p.name}`,
      kind: "plugin",
      source: "openai",
      official: true,
      name: p.name,
      title: ui.displayName,
      description: clip(ui.shortDescription && manifest.description ? `${ui.shortDescription}. ${manifest.description}` : (manifest.description ?? ui.shortDescription)),
      category: p.category ?? ui.category,
      homepage: manifest.homepage ?? ui.websiteURL,
      install: { type: "plugin", marketplace: repo, plugin: p.name },
    });
  });
  log(`${repo}: ${kept}/${m.plugins.length}`);
}

/** Registry servers by GitHub repository, plus the parsed entries of verified publishers. */
const registryByRepo = new Map<string, any[]>();
let registryAll: any[] = [];
async function readRegistry(): Promise<void> {
  let cursor: string | undefined;
  do {
    const u = `https://registry.modelcontextprotocol.io/v0.1/servers?limit=100&version=latest${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const body = await json(u);
    if (!body) break;
    registryAll.push(...(body.servers ?? []));
    cursor = body.metadata?.nextCursor;
  } while (cursor);
  registryAll = registryAll.filter((e) => (e?._meta?.["io.modelcontextprotocol.registry/official"]?.status ?? "active") === "active");
  for (const e of registryAll) {
    const r = githubRepo(e?.server?.repository?.url ?? "");
    if (!r) continue;
    const list = registryByRepo.get(key(r)) ?? [];
    list.push(e);
    registryByRepo.set(key(r), list);
  }
  log(`registry: ${registryAll.length}`);
}

/** Publishers whose namespace the registry verified (reverse DNS) and that are the service's own vendor. */
const VENDORS: { prefix: string; source: CatalogSource }[] = [
  { prefix: "com.googleapis.", source: "google" },
  { prefix: "io.github.google/", source: "google" },
  { prefix: "io.github.googleapis/", source: "google" },
  { prefix: "io.github.google-gemini/", source: "google" },
  { prefix: "com.anthropic", source: "anthropic" },
  { prefix: "io.github.anthropics/", source: "anthropic" },
  { prefix: "com.openai", source: "openai" },
  { prefix: "io.github.openai/", source: "openai" },
];
const PUBLISHERS = [
  "io.github.modelcontextprotocol/", "io.github.github/", "com.github", "com.microsoft", "io.github.microsoft/", "com.stripe", "com.notion", "app.linear", "com.atlassian",
  "com.supabase", "com.vercel", "com.cloudflare", "com.figma", "com.paypal", "com.shopify", "com.hubspot", "io.sentry", "io.github.getsentry/", "com.mongodb", "co.elastic",
  "com.datadoghq", "com.twilio", "com.zapier", "com.asana", "com.box", "com.canva", "com.monday", "com.wix", "com.squareup", "com.plaid", "com.intercom", "com.upstash",
  "io.github.upstash/", "ai.exa", "ai.perplexity", "com.brave", "dev.firecrawl", "com.tavily", "com.neon", "tech.neon", "io.github.neondatabase/", "com.prisma", "io.prisma",
  "com.postman", "com.airtable", "com.dropbox", "com.gitlab", "com.netlify", "com.render", "app.netlify", "com.railway", "io.github.railwayapp/", "com.pulumi", "com.hashicorp",
  "io.github.hashicorp/", "com.grafana", "io.github.grafana/", "com.pagerduty", "com.redis", "io.github.redis/", "com.snowflake", "com.databricks", "com.clickhouse", "com.docker",
  "io.github.docker/", "com.jetbrains", "com.webflow", "com.mapbox", "com.apify", "io.github.apify/", "com.browserbase", "io.github.browserbase/", "com.playwright", "io.github.microsoft/playwright",
  "com.context7", "io.github.upstash/context7", "com.sanity", "io.sanity", "com.contentful", "com.algolia", "com.square", "com.adyen", "com.mercadopago", "com.auth0", "com.okta",
  "com.zoom", "com.slack", "com.salesforce", "com.oracle", "com.ibm", "com.amazon", "com.aws", "io.github.awslabs/", "com.elevenlabs", "io.github.elevenlabs/", "com.replicate",
  "com.huggingface", "co.huggingface", "io.github.huggingface/", "com.openrouter", "ai.openrouter", "com.x", "ai.x", "com.mistral", "ai.mistral", "com.cohere",
];
function vendorOf(name: string): { source: CatalogSource; official: boolean } | undefined {
  const v = VENDORS.find((x) => name.startsWith(x.prefix));
  if (v) return { source: v.source, official: true };
  if (PUBLISHERS.some((p) => name.startsWith(p))) return { source: "registry", official: true };
  return undefined;
}

function registryItem(e: any, source: CatalogSource, official: boolean, repo?: Repo): CatalogItem | undefined {
  const r = fromRegistry(e);
  if (!r) return undefined;
  return {
    id: `registry:${r.id}`,
    kind: "mcp",
    source,
    official,
    name: r.server.name,
    title: clip(r.title, 80),
    description: clip(r.description),
    repo: repo?.full,
    homepage: r.website ?? r.repository,
    stars: repo?.stars,
    install: { type: "mcp", server: { ...r.server, description: undefined }, inputs: r.inputs.map((i) => ({ ...i, description: clip(i.description, 160) })) },
  };
}

interface GeminiExt {
  fullName: string;
  url: string;
  stars: number;
  lastUpdated?: string;
  extensionName: string;
  extensionDescription?: string;
  repoDescription?: string;
  isGoogleOwned?: boolean;
  hasMCP?: boolean;
  hasSkills?: boolean;
  hasCustomCommands?: boolean;
  hasContext?: boolean;
}
async function geminiGallery(): Promise<GeminiExt[]> {
  const list = await json("https://geminicli.com/extensions.json");
  if (!Array.isArray(list)) {
    log("! gemini gallery unavailable");
    return [];
  }
  log(`gemini gallery: ${list.length}`);
  return list.filter((x: any) => typeof x?.fullName === "string" && typeof x?.extensionName === "string");
}

// ---------------------------------------------------------------------------
// Growth and buzz
// ---------------------------------------------------------------------------

type History = Record<string, [number, number][]>;
const history: History = HISTORY && fs.existsSync(HISTORY) ? JSON.parse(fs.readFileSync(HISTORY, "utf8")) : {};
let stargazersOk = !!TOKEN;

/** Stars gained in the last 30 days. */
async function growth(r: Repo): Promise<void> {
  const past = (history[key(r.full)] ?? []).filter(([t]) => NOW - t >= 21 * DAY).sort((a, b) => b[0] - a[0])[0];
  if (past) {
    r.growth = Math.max(0, Math.round(((r.stars - past[1]) * 30 * DAY) / (NOW - past[0])));
    return;
  }
  // The stargazer list (oldest first, at most 400 pages) dates the newest stars.
  if (stargazersOk && r.stars > 0 && r.stars <= 40_000) {
    const last = Math.ceil(r.stars / 100);
    const dates: number[] = [];
    for (let page = last; page > Math.max(0, last - 3); page--) {
      const res = await get(`https://api.github.com/repos/${r.full}/stargazers?per_page=100&page=${page}`, { accept: "application/vnd.github.star+json", authorization: `Bearer ${TOKEN}` });
      if (!res?.ok) {
        if (res?.status === 403 || res?.status === 401) stargazersOk = false;
        break;
      }
      const list = (await res.json()) as { starred_at?: string }[];
      dates.push(...list.map((s) => Date.parse(s.starred_at ?? "")).filter((t) => !Number.isNaN(t)));
      if (!list.length || Math.min(...dates) < NOW - 30 * DAY) break;
    }
    if (dates.length) {
      const recent = dates.filter((t) => t >= NOW - 30 * DAY).length;
      const span = NOW - Math.min(...dates);
      r.growth = recent < dates.length || span >= 30 * DAY ? recent : Math.round((recent * 30 * DAY) / Math.max(span, DAY));
      r.growthEstimated = recent === dates.length && span < 30 * DAY;
      return;
    }
  }
  if (r.created) {
    const age = Math.max(30 * DAY, NOW - r.created);
    r.growth = Math.round((r.stars * 30 * DAY) / age);
    r.growthEstimated = true;
  }
}

/** Points and comments on Hacker News stories that link the repository. */
async function buzz(r: Repo): Promise<void> {
  const q = encodeURIComponent(`github.com/${r.full}`);
  const body = await json(`https://hn.algolia.com/api/v1/search?query=${q}&restrictSearchableAttributes=url&tags=story&hitsPerPage=50`);
  const hits = (Array.isArray(body?.hits) ? body.hits : []).filter((h: any) => typeof h?.url === "string" && githubRepo(h.url)?.toLowerCase() === key(r.full));
  r.buzz = hits.reduce((n: number, h: any) => n + (h.points ?? 0) + (h.num_comments ?? 0), 0);
}

// ---------------------------------------------------------------------------
// What a repository installs as
// ---------------------------------------------------------------------------

function git(argv: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile("git", argv, { cwd, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, out) => (err ? reject(err) : resolve(String(out)))),
  );
}
/** Whether the repository holds a SKILL.md, read from a blobless clone's tree. */
async function hasSkills(repo: string): Promise<boolean> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
  try {
    await git(["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "--filter=blob:none", "--no-checkout", "--quiet", "--", `https://github.com/${repo}.git`, "r"], dir);
    const files = await git(["ls-tree", "-r", "--name-only", "HEAD"], path.join(dir, "r"));
    return files.split("\n").some((f) => /(^|\/)SKILL\.md$/.test(f));
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

type Layout = { kind: CatalogItem["kind"]; install: CatalogItem["install"] } | undefined;
async function layout(r: Repo, skillsHint: boolean): Promise<Layout> {
  if (await exists(r.full, ".claude-plugin/marketplace.json")) return { kind: "marketplace", install: { type: "marketplace", source: r.full } };
  if (await exists(r.full, ".agents/plugins/marketplace.json")) return { kind: "marketplace", install: { type: "marketplace", source: r.full } };
  for (const f of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "gemini-extension.json"]) if (await exists(r.full, f)) return { kind: "plugin", install: { type: "repo", source: r.full } };
  if (skillsHint && (await hasSkills(r.full))) return { kind: "skills", install: { type: "skills", source: r.full } };
  return undefined;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const limit = (await gh("rate_limit"))?.resources?.search?.limit ?? 10;
  searchGap = Math.ceil(62_000 / limit);
  log(`token: ${TOKEN ? "yes" : "no"}, search: ${limit}/min`);

  // Official marketplaces.
  await claudeMarketplace("anthropics/claude-plugins-official", "anthropic", true);
  await claudeMarketplace("anthropics/knowledge-work-plugins", "anthropic", true);
  await claudeMarketplace("anthropics/financial-services-plugins", "anthropic", true);
  await claudeMarketplace("anthropics/skills", "anthropic", true);
  await codexMarketplace("openai/plugins");

  await readRegistry();
  const gallery = await geminiGallery();

  // GitHub candidates: the topics agents' add-ons are tagged with, plus fast risers.
  const since = new Date(NOW - 90 * DAY).toISOString().slice(0, 10);
  const queries: [string, number][] = [
    ["topic:mcp-server", 5],
    ["topic:model-context-protocol", 3],
    ["topic:mcp", 3],
    ["topic:mcp-servers", 2],
    ["topic:claude-code-plugin", 2],
    ["topic:claude-code-plugins", 1],
    ["topic:claude-skills", 2],
    ["topic:agent-skills", 2],
    ["topic:claude-code", 3],
    ["topic:codex-plugin", 1],
    ["topic:codex-skills", 1],
    ["topic:gemini-cli-extension", 2],
    [`topic:mcp-server created:>${since}`, 2],
    [`topic:claude-skills created:>${since}`, 1],
    [`topic:agent-skills created:>${since}`, 1],
    [`topic:claude-code created:>${since}`, 1],
  ];
  const fromSearch = new Set<string>();
  for (const [q, pages] of queries) {
    for (let p = 1; p <= pages; p++) {
      const list = await search(`${q} archived:false`, p);
      for (const r of list) {
        remember(r);
        fromSearch.add(key(r.full_name));
      }
      if (list.length < 100) break;
    }
  }
  for (const g of gallery) {
    const k = key(g.fullName);
    if (!repos.has(k)) repos.set(k, { full: g.fullName, stars: g.stars, description: g.repoDescription, pushed: g.lastUpdated ? Date.parse(g.lastUpdated) : undefined });
  }
  log(`repos known: ${repos.size}`);

  // Fresh, popular repositories only.
  const fresh = (r: Repo) => !r.archived && (!r.pushed || NOW - r.pushed < 180 * DAY);
  const candidates = [...repos.values()].filter((r) => fresh(r) && r.stars >= 150);
  candidates.sort((a, b) => b.stars - a.stars);
  const top = candidates.slice(0, 1400);
  log(`candidates: ${top.length}`);
  await pool(top, 6, async (r, i) => {
    await growth(r);
    if (i < 700) await buzz(r);
  });
  for (const r of top) (r as Repo & { score?: number }).score = catalogScore(r.stars, r.growth, r.buzz);
  const scoreOf = (r?: Repo) => (r ? catalogScore(r.stars, r.growth, r.buzz) : undefined);

  // Gemini gallery: every Google-owned extension, then the best of the community.
  const gal = gallery.filter((g) => repos.has(key(g.fullName)));
  const geminiItem = (g: GeminiExt, source: CatalogSource): CatalogItem => {
    const r = repos.get(key(g.fullName))!;
    return {
      id: `gemini:${g.fullName}`,
      kind: "plugin",
      source,
      official: !!g.isGoogleOwned,
      name: g.extensionName,
      description: clip(g.extensionDescription || g.repoDescription),
      repo: r.full,
      homepage: g.url,
      stars: r.stars,
      growth: r.growth,
      growthEstimated: r.growthEstimated,
      buzz: r.buzz,
      score: scoreOf(r),
      install: { type: "repo", source: r.full },
    };
  };
  for (const g of gal.filter((g) => g.isGoogleOwned)) add(geminiItem(g, "google"));
  const community = gal.filter((g) => !g.isGoogleOwned && fresh(repos.get(key(g.fullName))!) && g.stars >= 50 && (g.hasMCP || g.hasSkills || g.hasCustomCommands || g.hasContext));
  community.sort((a, b) => (scoreOf(repos.get(key(b.fullName))) ?? 0) - (scoreOf(repos.get(key(a.fullName))) ?? 0));
  for (const g of community.slice(0, 200)) add(geminiItem(g, "google"));

  // Registry: vendor servers, then servers whose repository is popular.
  for (const e of registryAll) {
    const v = vendorOf(String(e?.server?.name ?? ""));
    if (!v) continue;
    const full = githubRepo(e.server.repository?.url ?? "");
    const owner = full?.split("/")[0]!.toLowerCase();
    const name = String(e.server.name).toLowerCase();
    // Stars only when the repository belongs to the publisher (same GitHub owner or domain).
    const mine = !!owner && (name.startsWith(`io.github.${owner}/`) || name.split("/")[0]!.split(".").includes(owner));
    const r = mine ? repos.get(key(full!)) : undefined;
    const it = registryItem(e, v.source, v.official, r);
    if (it) add({ ...it, growth: r?.growth, growthEstimated: r?.growthEstimated, buzz: r?.buzz, score: scoreOf(r) });
  }
  // Anyone can name any repository in a registry entry, so a repository's stars count only for
  // entries in its owner's GitHub-verified namespace (io.github.<owner>/), one per repository.
  let popular = 0;
  for (const r of top) {
    if (popular >= 300) break;
    const owner = `io.github.${r.full.split("/")[0]!.toLowerCase()}/`;
    const list = (registryByRepo.get(key(r.full)) ?? []).filter((e) => String(e?.server?.name ?? "").toLowerCase().startsWith(owner)).slice(0, 1);
    for (const e of list) {
      const it = registryItem(e, "registry", false, r);
      if (!it || taken.has(it.id)) continue;
      add({ ...it, growth: r.growth, growthEstimated: r.growthEstimated, buzz: r.buzz, score: scoreOf(r) });
      popular++;
    }
  }

  // GitHub: the rest of the ranked repositories that install as a plugin, marketplace or skills.
  const inCatalog = new Set(items.map((i) => i.repo && key(i.repo)).filter(Boolean));
  const ranked = top.filter((r) => fromSearch.has(key(r.full)) && !inCatalog.has(key(r.full))).sort((a, b) => (scoreOf(b) ?? 0) - (scoreOf(a) ?? 0));
  const layouts = await pool(ranked.slice(0, 700), 12, (r) => layout(r, (r.topics ?? []).some((t) => /skill/.test(t))));
  let ghCount = 0;
  ranked.slice(0, 700).forEach((r, i) => {
    const l = layouts[i];
    if (!l || ghCount >= 300) return;
    ghCount++;
    add({
      id: `github:${r.full}`,
      kind: l.kind,
      source: "github",
      name: r.full.split("/")[1]!,
      description: clip(r.description),
      repo: r.full,
      homepage: r.homepage ?? `https://github.com/${r.full}`,
      stars: r.stars,
      growth: r.growth,
      growthEstimated: r.growthEstimated,
      buzz: r.buzz,
      score: scoreOf(r),
      install: l.install,
    });
  });

  // Stars and scores for official entries whose repository was looked up.
  for (const it of items) {
    if (it.stars == null || it.score != null) continue;
    const r = it.repo ? repos.get(key(it.repo)) : undefined;
    if (r && r.growth == null) await growth(r);
    Object.assign(it, { growth: r?.growth, growthEstimated: r?.growthEstimated, score: catalogScore(it.stars, r?.growth, r?.buzz) });
  }

  const counts: Record<string, number> = {};
  for (const it of items) counts[it.source] = (counts[it.source] ?? 0) + 1;
  log("items:", items.length, counts);

  const catalog: LibraryCatalog = { at: NOW, items };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "library-catalog.json"), JSON.stringify(catalog));
  // One snapshot of stars per repository per run, a year at most.
  for (const r of repos.values()) {
    if (!r.stars) continue;
    const h = (history[key(r.full)] ??= []);
    const last = h[h.length - 1];
    if (!last || NOW - last[0] > 5 * DAY) h.push([NOW, r.stars]);
    while (h.length > 60) h.shift();
  }
  fs.writeFileSync(path.join(OUT, "history.json"), JSON.stringify(history));
  if (SNAPSHOT) fs.writeFileSync(path.join(import.meta.dirname, "..", "packages", "server", "src", "library-catalog.json"), JSON.stringify(catalog));
}

await main();
