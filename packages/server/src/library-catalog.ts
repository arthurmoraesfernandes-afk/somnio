import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { CatalogItem, Library, LibraryCatalog } from "@somnio/protocol";

import snapshot from "./library-catalog.json" with { type: "json" };
import { writeAtomic } from "./store.js";

/**
 * The Library's catalog: ready-to-install plugins, MCP servers and skills from the vendors'
 * official sources and a ranked GitHub list. scripts/library-catalog.ts builds it; a weekly
 * workflow publishes it on the repository's `catalog` branch. The app fetches that copy at most
 * twice a day, keeps the last good one on disk and falls back to the copy bundled at build time.
 */

export const CATALOG_URL = "https://raw.githubusercontent.com/arthurmoraesfernandes-afk/somnio/catalog/library-catalog.json";
const MAX_AGE = 12 * 3_600_000;

/** owner/repo from a GitHub URL. */
export function githubRepo(url: string): string | undefined {
  const m = /^(?:https?:\/\/|git@)(?:www\.)?github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** 0-100: stars weigh most, then the last 30 days' growth, then Hacker News buzz (all log scaled). */
export function catalogScore(stars?: number, growth?: number, buzz?: number): number | undefined {
  if (stars == null) return undefined;
  const part = (v: number | undefined, top: number) => Math.min(1, Math.log10((v ?? 0) + 1) / top);
  return Math.round(100 * (0.5 * part(stars, 5.3) + 0.35 * part(growth, 4) + 0.15 * part(buzz, 3.5)));
}

function valid(c: any): c is LibraryCatalog {
  return !!c && typeof c.at === "number" && Array.isArray(c.items);
}

type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export class CatalogCache {
  private mem?: { catalog: LibraryCatalog; read: number; stale?: boolean };
  private pending?: Promise<LibraryCatalog>;
  fetch: FetchLike = (url) => fetch(url, { signal: AbortSignal.timeout(20_000) }) as never;
  url = process.env.SOMNIO_CATALOG_URL || CATALOG_URL;

  constructor(private readonly dir: string) {}

  private get file(): string {
    return path.join(this.dir, "catalog.json");
  }

  /** The newest catalog available: fetched when the cached one is older than 12 hours or on refresh. */
  get(refresh = false): Promise<LibraryCatalog> {
    if (!this.mem) {
      try {
        const disk = JSON.parse(fs.readFileSync(this.file, "utf8"));
        if (valid(disk.catalog) && typeof disk.read === "number") this.mem = { catalog: disk.catalog, read: disk.read };
      } catch {
        /* none yet */
      }
    }
    const bundled = snapshot as unknown as LibraryCatalog;
    const best = () => {
      const m = this.mem;
      const c = m && (!valid(bundled) || m.catalog.at >= bundled.at) ? m.catalog : bundled;
      return { ...c, stale: m?.stale || undefined };
    };
    if (!refresh && this.mem && Date.now() - this.mem.read < MAX_AGE) return Promise.resolve(best());
    this.pending ??= (async () => {
      try {
        const res = await this.fetch(this.url);
        if (!res.ok) throw new Error(String(res.status));
        const c = await res.json();
        if (!valid(c)) throw new Error("invalid catalog");
        this.mem = { catalog: c, read: Date.now() };
        await fsp.mkdir(this.dir, { recursive: true });
        writeAtomic(this.file, JSON.stringify(this.mem));
      } catch {
        // Try again in an hour; meanwhile the last good copy (or the bundled one) stands.
        this.mem = { catalog: this.mem?.catalog ?? bundled, read: Date.now() - MAX_AGE + 3_600_000, stale: true };
      } finally {
        this.pending = undefined;
      }
      return best();
    })();
    return this.pending;
  }
}

/** Marks what the library already has. */
export function markInstalled(items: CatalogItem[], lib: Library): CatalogItem[] {
  const sources = new Set(lib.marketplaces.map((m) => m.source.toLowerCase()));
  const plugins = new Set(lib.plugins.map((p) => p.id));
  const marketName = new Map(lib.marketplaces.map((m) => [m.source.toLowerCase(), m.name]));
  const origins = new Set([...lib.skills.map((s) => s.source), ...lib.mcps.map((m) => m.source)].filter(Boolean));
  return items.map((it) => {
    const i = it.install;
    let installed = false;
    if (i.type === "plugin") installed = plugins.has(`${i.plugin}@${marketName.get(i.marketplace.toLowerCase()) ?? ""}`);
    else if (i.type === "marketplace") installed = sources.has(i.source.toLowerCase());
    else if (i.type === "mcp") installed = origins.has(i.server.source);
    else installed = origins.has(`catalog:${it.id}`) || lib.plugins.some((p) => p.source === `catalog:${it.id}`);
    return installed ? { ...it, installed } : it;
  });
}

// ---------------------------------------------------------------------------
// Gemini CLI extensions as plugins
// ---------------------------------------------------------------------------

/** The string values of a Gemini command file (TOML: basic, literal and multi-line strings). */
export function tomlStrings(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /^[ \t]*([A-Za-z0-9_-]+)[ \t]*=[ \t]*("""([\s\S]*?)"""|'''([\s\S]*?)'''|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')/gm;
  const unescape = (s: string) =>
    s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[btnfr"\\]|\r?\n\s*)/g, (_m, e: string) => {
      if (e[0] === "u" || e[0] === "U") return String.fromCodePoint(parseInt(e.slice(1), 16));
      if (e[0] === "\n" || e[0] === "\r") return "";
      return ({ b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" } as Record<string, string>)[e] ?? e;
    });
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const [, k, , mlBasic, mlLiteral, basic, literal] = m;
    if (mlBasic != null) out[k!] = unescape(mlBasic.replace(/^\r?\n/, ""));
    else if (mlLiteral != null) out[k!] = mlLiteral.replace(/^\r?\n/, "");
    else if (basic != null) out[k!] = unescape(basic);
    else out[k!] = literal ?? "";
  }
  return out;
}

function walk(dir: string, ext: string, base = dir): string[] {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p, ext, base);
    return e.isFile() && e.name.endsWith(ext) ? [path.relative(base, p)] : [];
  });
}

const yamlStr = (s: string) => JSON.stringify(s.replace(/\s+/g, " ").trim());

/**
 * Turns a Gemini CLI extension folder into a Claude Code plugin in place: its MCP servers go to
 * .mcp.json, TOML commands become Markdown commands, the context file becomes a skill, and its
 * hooks (Gemini's own events) are dropped. Returns false when the folder is no extension.
 */
export function convertGeminiExtension(root: string): boolean {
  const file = path.join(root, "gemini-extension.json");
  let ext: any;
  try {
    ext = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
  const name = String(ext?.name ?? path.basename(root)).replace(/[^A-Za-z0-9._-]/g, "-");
  const description = typeof ext?.description === "string" ? ext.description : undefined;
  const vars = (s: string) => s.replaceAll("${extensionPath}", "${CLAUDE_PLUGIN_ROOT}").replaceAll("${/}", "/").replaceAll("${pathSeparator}", "/");
  const deep = (v: unknown): unknown => (typeof v === "string" ? vars(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
  // Settings are environment variables the user fills in; Somnio passes them from the session's environment.
  const settings = (Array.isArray(ext?.settings) ? ext.settings : []).map((s: any) => s?.envVar).filter((v: unknown): v is string => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v));
  const servers: Record<string, unknown> = {};
  for (const [k, v] of Object.entries<any>(ext?.mcpServers && typeof ext.mcpServers === "object" ? ext.mcpServers : {})) {
    if (!v || typeof v !== "object") continue;
    const s = deep(v) as Record<string, unknown>;
    if (typeof s.command === "string") {
      const env = { ...Object.fromEntries(settings.map((e: string) => [e, `\${${e}}`])), ...((s.env as object) ?? {}) };
      servers[k] = { command: s.command, args: s.args ?? [], ...(Object.keys(env).length ? { env } : {}), ...(typeof s.cwd === "string" ? { cwd: s.cwd } : {}) };
    } else if (typeof s.httpUrl === "string") servers[k] = { type: "http", url: s.httpUrl, ...(s.headers ? { headers: s.headers } : {}) };
    else if (typeof s.url === "string") servers[k] = { type: "sse", url: s.url, ...(s.headers ? { headers: s.headers } : {}) };
  }
  if (Object.keys(servers).length) fs.writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2));

  const cmdDir = path.join(root, "commands");
  for (const rel of walk(cmdDir, ".toml")) {
    const t = tomlStrings(fs.readFileSync(path.join(cmdDir, rel), "utf8"));
    if (!t.prompt) continue;
    const cmd = rel.replace(/\.toml$/, "").split(path.sep).join("-");
    const body = t.prompt.replaceAll("{{args}}", "$ARGUMENTS");
    const front = t.description ? `---\ndescription: ${yamlStr(t.description)}\n---\n\n` : "";
    fs.writeFileSync(path.join(cmdDir, `${cmd}.md`), front + body + (body.includes("$ARGUMENTS") ? "" : "\n\n$ARGUMENTS\n"));
    fs.rmSync(path.join(cmdDir, rel));
  }

  const contexts = Array.isArray(ext?.contextFileName) ? ext.contextFileName : [ext?.contextFileName ?? "GEMINI.md"];
  const text = contexts
    .filter((c: unknown): c is string => typeof c === "string" && !c.includes(".."))
    .map((c: string) => {
      try {
        return fs.readFileSync(path.join(root, c), "utf8");
      } catch {
        return "";
      }
    })
    .filter(Boolean)
    .join("\n\n");
  if (text.trim()) {
    const dir = path.join(root, "skills", `${name}-guide`);
    fs.mkdirSync(dir, { recursive: true });
    const desc = `How to use the ${name} extension${description ? `: ${description}` : ""}. Read before using its tools or commands.`;
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}-guide\ndescription: ${yamlStr(desc.slice(0, 1000))}\n---\n\n${text}`);
  }
  fs.rmSync(path.join(root, "hooks"), { recursive: true, force: true });
  fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name, description, version: typeof ext?.version === "string" ? ext.version : undefined }, null, 2));
  return true;
}
