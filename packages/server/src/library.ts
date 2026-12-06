import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { AgentProfile, CatalogItem, Library, LibraryCommand, LibraryMarketplace, LibraryMcp, LibraryPlugin, LibrarySkill, MarketplacePlugin, RegistryMcp, SlashCommand } from "@somnio/protocol";

import { convertGeminiExtension } from "./library-catalog.js";
import type { McpHost, McpTool } from "./mcp.js";
import { writeAtomic } from "./store.js";

/**
 * Somnio's library: MCP servers, skills and plugins kept once and given to every agent.
 *
 * Nothing is written into a vendor's own config. At each launch the driver adds the library's MCP
 * servers to its CLI (SDK options, thread config, ACP session/new). Plugins use Claude Code's plugin
 * layout: Claude loads them natively (SDK `plugins`); for every other agent their skills are offered
 * through Somnio's MCP server, their MCP servers join the library's, and their slash commands are
 * expanded by Somnio before the prompt is sent. Standalone skills reach Claude as one generated plugin.
 */

export const REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0.1/servers";
export const OFFICIAL_MARKETPLACE = "anthropics/claude-plugins-official";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Marketplace listings: Claude Code's, then Codex's. */
const MARKET_FILES = [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"];
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build"]);

interface StoredSkill {
  name: string;
  enabled: boolean;
  source?: string;
}
interface StoredPlugin {
  id: string;
  enabled: boolean;
  marketplace?: string;
  source?: string;
}
interface LibraryFile {
  version: 1;
  mcps: LibraryMcp[];
  skills: StoredSkill[];
  plugins: StoredPlugin[];
  marketplaces: LibraryMarketplace[];
  /** Per project folder: items turned on or off there, by "<kind>:<name>" (plugins by id). */
  projects: Record<string, Record<string, boolean>>;
}

/** What a plugin folder holds, read from its files. */
export interface PluginScan {
  name: string;
  description?: string;
  version?: string;
  skills: { name: string; description: string; path: string }[];
  commands: LibraryCommand[];
  agents: string[];
  mcps: Record<string, LibraryMcp>;
  hooks: boolean;
}

/** A server ready to hand to a CLI: variables filled in. */
export interface ResolvedMcp {
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
}

/** What one launch of an agent gets from the library. */
export interface LaunchLibrary {
  servers: ResolvedMcp[];
  /** Plugin folders for agents that load Claude Code plugins natively. */
  plugins: string[];
  /** Skills offered through Somnio's MCP server (agents without native plugins). */
  skills: { name: string; description: string; path: string }[];
  /** Commands Somnio expands itself (agents without native plugins). */
  commands: LibraryCommand[];
}

export const EMPTY_LAUNCH: LaunchLibrary = { servers: [], plugins: [], skills: [], commands: [] };

/** Agents that load Claude Code plugins (skills, commands, agents, hooks, MCP) themselves. */
export function nativePlugins(profile: AgentProfile): boolean {
  return profile.driver === "claude";
}

// ---------------------------------------------------------------------------
// Small parsers
// ---------------------------------------------------------------------------

/** The scalar keys of a Markdown file's YAML front matter (folded/literal blocks joined), and the body after it. */
export function frontMatter(text: string): { data: Record<string, string>; body: string } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    let value = kv[2]!.trim();
    if (/^[>|][+-]?$/.test(value)) {
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1] === "")) parts.push(lines[++i]!.trim());
      value = parts.join(value.startsWith(">") ? " " : "\n").trim();
    } else if ((value.startsWith('"') && value.endsWith('"') && value.length > 1) || (value.startsWith("'") && value.endsWith("'") && value.length > 1)) {
      value = value.startsWith('"') ? safeJson(value, value.slice(1, -1)) : value.slice(1, -1).replace(/''/g, "'");
    }
    data[kv[1]!] = value;
  }
  return { data, body: text.slice(m[0].length) };
}

function safeJson(text: string, fallback: string): string {
  try {
    const v = JSON.parse(text);
    return typeof v === "string" ? v : fallback;
  } catch {
    return fallback;
  }
}

/** `${VAR}` (and `${VAR:-default}`) filled from env; unset ones become empty (or the default). */
export function fill(text: string, env: Record<string, string | undefined>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, def?: string) => env[name] ?? def ?? "");
}

/** A command template with $ARGUMENTS / $1..$9 filled, front matter removed. */
export function expandCommand(template: string, args: string): string {
  const { body } = frontMatter(template);
  const words = args.match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^(["'])(.*)\1$/, "$2")) ?? [];
  let used = false;
  const out = body.replace(/\$(ARGUMENTS|[1-9])\b/g, (_, k: string) => {
    used = true;
    return k === "ARGUMENTS" ? args : (words[Number(k) - 1] ?? "");
  });
  return (used || !args ? out : `${out.trimEnd()}\n\n${args}`).trim();
}

export function cleanName(raw: string): string {
  const n = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64);
  return n;
}

// ---------------------------------------------------------------------------
// Reading skills and plugins on disk
// ---------------------------------------------------------------------------

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function readJson(file: string): any {
  const t = readText(file);
  if (t === undefined) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function isDir(p: string): boolean {
  return !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
}

/** A skill folder's name and description (from SKILL.md), or undefined when it has none. */
export function readSkill(dir: string): { name: string; description: string } | undefined {
  const text = readText(path.join(dir, "SKILL.md"));
  if (text === undefined) return undefined;
  const { data } = frontMatter(text);
  return { name: data.name || path.basename(dir), description: data.description ?? "" };
}

/** Every skill folder at or under root (a folder holding SKILL.md), at most `depth` levels down. */
export function findSkills(root: string, depth = 4): string[] {
  if (fs.existsSync(path.join(root, "SKILL.md"))) return [root];
  const out: string[] = [];
  const walk = (dir: string, d: number) => {
    if (d > depth || out.length >= 500) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
      const sub = path.join(dir, e.name);
      if (fs.existsSync(path.join(sub, "SKILL.md"))) out.push(sub);
      else walk(sub, d + 1);
    }
  };
  walk(root, 1);
  return out.sort();
}

const asList = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** A path from a plugin manifest, kept inside the plugin. */
function inside(root: string, rel: string): string | undefined {
  const p = path.resolve(root, rel);
  const r = path.relative(root, p);
  return r.startsWith("..") || path.isAbsolute(r) ? undefined : p;
}

function mdFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) out.push(p);
    }
  };
  walk(dir, 0);
  return out.sort();
}

/** MCP servers from a `.mcp.json`-style object ({ mcpServers: {...} } or the map itself). */
export function parseMcpMap(raw: any, source: string): Record<string, LibraryMcp> {
  const map = raw && typeof raw === "object" ? (raw.mcpServers && typeof raw.mcpServers === "object" ? raw.mcpServers : raw) : {};
  const out: Record<string, LibraryMcp> = {};
  for (const [name, v] of Object.entries<any>(map)) {
    if (!v || typeof v !== "object") continue;
    const url = typeof v.url === "string" ? v.url : typeof v.httpUrl === "string" ? v.httpUrl : undefined;
    const strMap = (o: any) => (o && typeof o === "object" ? (Object.fromEntries(Object.entries(o).filter(([, x]) => typeof x === "string")) as Record<string, string>) : undefined);
    // Claude/Gemini/Cursor shape, plus OpenCode (command array, environment, enabled) and Codex/Grok (http_headers, env_http_headers, bearer_token_env_var, enabled).
    const enabled = v.enabled !== false && v.disabled !== true;
    const command = Array.isArray(v.command) ? v.command : typeof v.command === "string" ? [v.command, ...asList(v.args)] : undefined;
    if (command?.length && typeof command[0] === "string") {
      out[name] = { name, enabled, transport: "stdio", command: command[0], args: command.slice(1).filter((a: unknown): a is string => typeof a === "string"), env: strMap(v.env ?? v.environment), source };
      continue;
    }
    if (!url) continue;
    const headers: Record<string, string> = { ...strMap(v.headers), ...strMap(v.http_headers) };
    for (const [h, envName] of Object.entries(strMap(v.env_http_headers) ?? {})) headers[h] = `\${${envName}}`;
    if (typeof v.bearer_token_env_var === "string") headers.Authorization = `Bearer \${${v.bearer_token_env_var}}`;
    out[name] = { name, enabled, transport: v.type === "sse" || v.transport === "sse" ? "sse" : "http", url, headers: Object.keys(headers).length ? headers : undefined, source };
  }
  return out;
}

/** A plugin's manifest: Claude Code's, else the portable Agent Plugins one, else Codex's. */
export function pluginManifest(root: string): any {
  for (const f of [[".claude-plugin", "plugin.json"], ["plugin.json"], [".codex-plugin", "plugin.json"]]) {
    const m = readJson(path.join(root, ...f));
    if (m && typeof m === "object" && !Array.isArray(m)) return m;
  }
  return undefined;
}

/** What a plugin folder (Claude Code or Codex layout) holds. */
export function scanPlugin(root: string): PluginScan {
  const manifest = pluginManifest(root) ?? {};
  const name = typeof manifest.name === "string" && manifest.name ? manifest.name : path.basename(root);
  const skills: PluginScan["skills"] = [];
  const seenSkill = new Set<string>();
  for (const rel of ["skills", ...asList(manifest.skills)]) {
    const dir = inside(root, rel);
    if (!dir || !isDir(dir)) continue;
    for (const s of findSkills(dir, 2)) {
      const info = readSkill(s);
      if (!info || seenSkill.has(s)) continue;
      seenSkill.add(s);
      skills.push({ ...info, path: s });
    }
  }
  const commands: LibraryCommand[] = [];
  const seenCmd = new Set<string>();
  for (const rel of ["commands", ...asList(manifest.commands)]) {
    const p = inside(root, rel);
    if (!p) continue;
    const files = isDir(p) ? mdFiles(p) : p.toLowerCase().endsWith(".md") && fs.existsSync(p) ? [p] : [];
    for (const f of files) {
      const cmd = path.basename(f).replace(/\.md$/i, "");
      if (seenCmd.has(cmd)) continue;
      seenCmd.add(cmd);
      const { data } = frontMatter(readText(f) ?? "");
      commands.push({ name: cmd, description: data.description, argumentHint: data["argument-hint"], path: f, source: `plugin:${name}` });
    }
  }
  const agents: string[] = [];
  for (const rel of ["agents", ...asList(manifest.agents)]) {
    const p = inside(root, rel);
    if (p && isDir(p)) for (const f of mdFiles(p)) agents.push(path.basename(f).replace(/\.md$/i, ""));
  }
  let mcps: Record<string, LibraryMcp> = {};
  const mcpSources: unknown[] = [];
  for (const f of [".mcp.json", "mcp.json"]) if (fs.existsSync(path.join(root, f))) mcpSources.push(readJson(path.join(root, f)));
  for (const m of Array.isArray(manifest.mcpServers) ? manifest.mcpServers : [manifest.mcpServers]) {
    if (typeof m === "string") {
      const p = inside(root, m);
      if (p) mcpSources.push(readJson(p));
    } else if (m && typeof m === "object") mcpSources.push(m);
  }
  for (const src of mcpSources) mcps = { ...mcps, ...parseMcpMap(src, `plugin:${name}`) };
  const hooks = !!manifest.hooks || fs.existsSync(path.join(root, "hooks", "hooks.json"));
  return { name, description: manifest.description, version: manifest.version, skills, commands, agents: [...new Set(agents)], mcps, hooks };
}

// ---------------------------------------------------------------------------
// The MCP registry
// ---------------------------------------------------------------------------

/** A registry listing turned into a server entry plus the variables it needs. */
export function fromRegistry(entry: any): RegistryMcp | undefined {
  const s = entry?.server ?? entry;
  if (!s || typeof s.name !== "string") return undefined;
  const short = cleanName(s.name.split("/").pop() || s.name) || "server";
  const base = { id: s.name, title: s.title, description: s.description, version: s.version, website: s.websiteUrl, repository: s.repository?.url };
  const remote = (Array.isArray(s.remotes) ? s.remotes : []).find((r: any) => typeof r?.url === "string" && (r.type === "streamable-http" || r.type === "sse"));
  const pkg = (Array.isArray(s.packages) ? s.packages : []).find((p: any) => (p?.transport?.type ?? "stdio") === "stdio" && ["npm", "pypi", "oci"].includes(p?.registryType));
  const inputs: RegistryMcp["inputs"] = [];
  if (pkg) {
    const id = String(pkg.identifier ?? "");
    const ver = typeof pkg.version === "string" && pkg.version && pkg.version !== "latest" ? pkg.version : "";
    const argVals = (list: any): string[] =>
      (Array.isArray(list) ? list : []).flatMap((a: any) => {
        const v = typeof a?.value === "string" ? a.value : typeof a?.default === "string" ? a.default : typeof a?.valueHint === "string" ? `<${a.valueHint}>` : "";
        if (a?.type === "named") return v ? [a.name, v] : [a.name];
        return v ? [v] : [];
      });
    const runtime = argVals(pkg.runtimeArguments).filter((a) => a !== "-y");
    const pkgArgs = argVals(pkg.packageArguments);
    let command: string;
    let args: string[];
    if (pkg.registryType === "npm") {
      command = "npx";
      args = ["-y", ...runtime, ver ? `${id}@${ver}` : id, ...pkgArgs];
    } else if (pkg.registryType === "pypi") {
      command = "uvx";
      args = [...runtime, ver ? `${id}==${ver}` : id, ...pkgArgs];
    } else {
      command = "docker";
      const envFlags = (Array.isArray(pkg.environmentVariables) ? pkg.environmentVariables : []).flatMap((e: any) => (typeof e?.name === "string" ? ["-e", e.name] : []));
      args = ["run", "-i", "--rm", ...envFlags, ...runtime, ver && !id.includes(":") ? `${id}:${ver}` : id, ...pkgArgs];
    }
    const env: Record<string, string> = {};
    for (const e of Array.isArray(pkg.environmentVariables) ? pkg.environmentVariables : []) {
      if (typeof e?.name !== "string") continue;
      env[e.name] = typeof e.value === "string" ? e.value : typeof e.default === "string" ? e.default : "";
      inputs.push({ name: e.name, description: e.description, required: !!e.isRequired, secret: !!e.isSecret, default: e.default, kind: "env" });
    }
    return { ...base, inputs, server: { name: short, enabled: true, transport: "stdio", command, args, env, description: s.description, source: `registry:${s.name}` } };
  }
  if (remote) {
    const headers: Record<string, string> = {};
    for (const h of Array.isArray(remote.headers) ? remote.headers : []) {
      if (typeof h?.name !== "string") continue;
      headers[h.name] = typeof h.value === "string" && !/\{[^}]+\}/.test(h.value) ? h.value : typeof h.default === "string" ? h.default : "";
      inputs.push({ name: h.name, description: h.description, required: !!h.isRequired, secret: !!h.isSecret, default: h.default, kind: "header" });
    }
    return { ...base, inputs, server: { name: short, enabled: true, transport: remote.type === "sse" ? "sse" : "http", url: remote.url, headers, description: s.description, source: `registry:${s.name}` } };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

function gitRun(cwd: string, args: string[], timeout = 180_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${stderr}`.trim().split(/\r?\n/).slice(-4).join("\n") || err.message));
      resolve(`${stdout}`);
    });
  });
}

/** A source that names a git repository: owner/repo, or a URL git understands. */
export function gitUrl(source: string): string | undefined {
  const s = source.trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) && !fs.existsSync(s)) return `https://github.com/${s.replace(/\.git$/, "")}.git`;
  if (/^(https?:\/\/|git@|ssh:\/\/|git:\/\/|file:\/\/)/.test(s) && !/\.json(\?|$)/.test(s)) return s;
  return undefined;
}

/** Shallow, sparse clone of `url` into a fresh folder; returns the folder (or subdir inside it). */
async function cloneInto(parent: string, url: string, opts: { ref?: string; sha?: string; subdir?: string } = {}): Promise<{ root: string; dir: string }> {
  await fsp.mkdir(parent, { recursive: true });
  const root = path.join(parent, `.clone-${randomUUID().slice(0, 8)}`);
  const ref = opts.ref && !/^[0-9a-f]{40}$/i.test(opts.ref) ? opts.ref : undefined;
  const sub = opts.subdir?.replace(/^\.?\/+/, "").replace(/\/+$/, "");
  if (!gitUrl(url)) throw new Error(`Not a repository URL: ${url}`);
  if (sub?.startsWith("-") || ref?.startsWith("-")) throw new Error("Invalid plugin source");
  if (opts.sha != null && !/^[0-9a-f]{7,40}$/i.test(String(opts.sha))) throw new Error(`Invalid commit ${opts.sha}`);
  // Marketplace data is untrusted: no ext:: transport, and the URL can never read as an option.
  await gitRun(parent, ["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "--filter=blob:none", ...(sub ? ["--sparse"] : []), ...(ref ? ["--branch", ref] : []), "--", url, root]);
  if (sub) await gitRun(root, ["sparse-checkout", "set", "--", sub]);
  const sha = opts.sha ?? (opts.ref && !ref ? opts.ref : undefined);
  if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) {
    // A pin the remote no longer serves fails the install rather than quietly installing the branch tip.
    try {
      const head = (await gitRun(root, ["rev-parse", "HEAD"])).trim();
      if (!head.toLowerCase().startsWith(sha.toLowerCase())) {
        await gitRun(root, ["fetch", "--depth", "1", "origin", sha]).catch(() => undefined);
        await gitRun(root, ["checkout", "--quiet", sha]);
        if (!(await gitRun(root, ["rev-parse", "HEAD"])).trim().toLowerCase().startsWith(sha.toLowerCase())) throw new Error("pin");
      }
    } catch {
      await fsp.rm(root, { recursive: true, force: true });
      throw new Error(`Commit ${sha} not found in ${url}`);
    }
  }
  const dir = sub ? inside(root, sub) : root;
  if (!dir || !isDir(dir)) {
    await fsp.rm(root, { recursive: true, force: true });
    throw new Error(`${sub ?? url} not found in the repository`);
  }
  return { root, dir };
}

/** Copies `from` (which must sit inside `within`, its checkout) without following links out of `within`. */
async function copyDir(from: string, to: string, within = from): Promise<void> {
  const tmp = `${to}.tmp-${randomUUID().slice(0, 6)}`;
  await fsp.rm(tmp, { recursive: true, force: true });
  // A symlink that leads outside the imported folder would pull an unrelated local file into an agent's context.
  const base = await fsp.realpath(within);
  const top = path.relative(base, await fsp.realpath(from));
  if (top.startsWith("..") || path.isAbsolute(top)) throw new Error(`${from} leads outside its source`);
  const filter = async (src: string): Promise<boolean> => {
    if (path.basename(src) === ".git") return false;
    if (!(await fsp.lstat(src)).isSymbolicLink()) return true;
    const real = await fsp.realpath(src).catch(() => undefined);
    const rel = real === undefined ? ".." : path.relative(base, real);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  await fsp.cp(from, tmp, { recursive: true, filter, dereference: true });
  await fsp.rm(to, { recursive: true, force: true });
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.rename(tmp, to);
}

// ---------------------------------------------------------------------------
// The library
// ---------------------------------------------------------------------------

type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text?: () => Promise<string> }>;

export class LibraryStore {
  private data: LibraryFile;
  private scans = new Map<string, PluginScan>();
  private queue: Promise<unknown> = Promise.resolve();
  private listeners: ((lib: Library) => void)[] = [];
  /** Tests install catalog entries from local repositories. */
  allowLocalCatalog = false;
  /** Overridable in tests. */
  fetch: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }) as never;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.data = this.read();
    this.writeClaudePlugin();
  }

  private get file(): string {
    return path.join(this.dir, "library.json");
  }

  private read(): LibraryFile {
    const raw = readJson(this.file) ?? {};
    return {
      version: 1,
      mcps: Array.isArray(raw.mcps) ? raw.mcps : [],
      skills: Array.isArray(raw.skills) ? raw.skills : [],
      plugins: Array.isArray(raw.plugins) ? raw.plugins : [],
      marketplaces: Array.isArray(raw.marketplaces) ? raw.marketplaces : [{ name: "claude-plugins-official", source: OFFICIAL_MARKETPLACE, plugins: [] }],
      projects: raw.projects && typeof raw.projects === "object" && !Array.isArray(raw.projects) ? raw.projects : {},
    };
  }

  onChange(fn: (lib: Library) => void): void {
    this.listeners.push(fn);
  }

  /** Bumped on every change, so generated per-project plugins know to rebuild. */
  private version = Date.now();

  private save(): Library {
    this.version++;
    writeAtomic(this.file, JSON.stringify(this.data, null, 2));
    this.writeClaudePlugin();
    const lib = this.get();
    for (const fn of this.listeners) fn(lib);
    return lib;
  }

  /** One change at a time. */
  private op<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Drops a removed item's project overrides. */
  private forget(key: string): void {
    for (const o of Object.values(this.data.projects)) delete o[key];
  }

  skillDir(name: string): string {
    return path.join(this.dir, "skills", name);
  }

  private pluginPath(p: StoredPlugin): string {
    const [name, market] = p.id.split("@");
    return path.join(this.dir, "plugins", market || "local", name!);
  }

  private scan(p: StoredPlugin): PluginScan {
    const dir = this.pluginPath(p);
    let s = this.scans.get(dir);
    if (!s) {
      s = scanPlugin(dir);
      this.scans.set(dir, s);
    }
    return s;
  }

  get(): Library {
    const skills: LibrarySkill[] = [];
    for (const s of this.data.skills) {
      const info = readSkill(this.skillDir(s.name));
      if (info) skills.push({ name: s.name, description: info.description, path: this.skillDir(s.name), enabled: s.enabled, source: s.source });
    }
    const plugins: LibraryPlugin[] = [];
    const commands: LibraryCommand[] = [];
    for (const p of this.data.plugins) {
      const sc = this.scan(p);
      plugins.push({
        id: p.id,
        name: sc.name,
        description: sc.description,
        version: sc.version,
        path: this.pluginPath(p),
        enabled: p.enabled,
        marketplace: p.marketplace,
        source: p.source,
        skills: sc.skills.map((s) => s.name),
        commands: sc.commands.map((c) => c.name),
        agents: sc.agents,
        mcps: Object.keys(sc.mcps),
        hooks: sc.hooks,
      });
      for (const s of sc.skills) skills.push({ name: s.name, description: s.description, path: s.path, enabled: p.enabled, source: `plugin:${p.id}` });
      for (const c of sc.commands) commands.push({ ...c, source: `plugin:${p.id}` });
    }
    const installed = new Map(this.data.plugins.map((p) => [p.id, p.id]));
    const marketplaces = this.data.marketplaces.map((m) => ({ ...m, plugins: m.plugins.map((pl) => ({ ...pl, installed: installed.get(`${pl.name}@${m.name}`) })) }));
    const projects = Object.entries(this.data.projects).map(([p, overrides]) => ({ path: p, overrides }));
    return { mcps: this.data.mcps, skills, commands, plugins, marketplaces, projects, dir: this.dir };
  }

  /** The project folder whose overrides apply to `cwd`: the deepest one containing it. */
  projectFor(cwd?: string): string | undefined {
    if (!cwd) return undefined;
    const norm = (p: string) => {
      const r = path.resolve(p);
      return process.platform === "win32" ? r.toLowerCase() : r;
    };
    const c = norm(cwd);
    let best: string | undefined;
    for (const p of Object.keys(this.data.projects)) {
      const n = norm(p);
      const rel = path.relative(n, c);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      if (!best || n.length > norm(best).length) best = p;
    }
    return best;
  }

  /** Whether an item is on for sessions in `cwd`: the project's override, else its own switch. */
  private on(kind: "mcp" | "skill" | "plugin", name: string, enabled: boolean, project?: string): boolean {
    const o = project ? this.data.projects[project]?.[`${kind}:${name}`] : undefined;
    return o ?? enabled;
  }

  /** Turn an item on or off in one project folder; null follows the item's own switch again. */
  setProjectOverride(project: string, kind: "mcp" | "skill" | "plugin", name: string, enabled: boolean | null): Promise<Library> {
    return this.op(() => {
      const folder = String(project ?? "").trim();
      if (!folder || !path.isAbsolute(folder)) throw new Error("Pick a project folder");
      const known = kind === "mcp" ? this.data.mcps.some((m) => m.name === name) : kind === "skill" ? this.data.skills.some((x) => x.name === name) : this.data.plugins.some((x) => x.id === name);
      if (!known) throw new Error(`Unknown ${kind}`);
      const o = (this.data.projects[folder] ??= {});
      if (enabled === null) delete o[`${kind}:${name}`];
      else o[`${kind}:${name}`] = !!enabled;
      return this.save();
    });
  }

  /** Add a project folder (with no overrides yet) or forget one. */
  setProject(project: string, keep: boolean): Promise<Library> {
    return this.op(() => {
      const folder = String(project ?? "").trim();
      if (!folder || !path.isAbsolute(folder)) throw new Error("Pick a project folder");
      if (keep) this.data.projects[folder] ??= {};
      else {
        delete this.data.projects[folder];
        fs.rmSync(this.projectPluginDir(folder), { recursive: true, force: true });
      }
      return this.save();
    });
  }

  /** What one launch of `profile` gets, with `${VAR}` filled from the session's env. */
  forLaunch(profile: AgentProfile, env: Record<string, string | undefined>, cwd?: string): LaunchLibrary {
    const native = nativePlugins(profile);
    const project = this.projectFor(cwd);
    const servers: ResolvedMcp[] = [];
    const taken = new Set<string>(["somnio"]);
    const add = (m: LibraryMcp, vars: Record<string, string | undefined>, name = m.name) => {
      if (taken.has(name)) return;
      taken.add(name);
      const f = (t: string) => fill(t, vars);
      const fm = (o?: Record<string, string>) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, f(v)]));
      servers.push({ name, transport: m.transport, command: f(m.command ?? ""), args: (m.args ?? []).map(f), env: fm(m.env), url: f(m.url ?? ""), headers: fm(m.headers) });
    };
    for (const m of this.data.mcps) if (this.on("mcp", m.name, m.enabled, project) && NAME.test(m.name)) add(m, env);
    const plugins: string[] = [];
    const skills: LaunchLibrary["skills"] = [];
    const commands: LibraryCommand[] = [];
    if (native) {
      const on = this.data.skills.filter((s) => this.on("skill", s.name, s.enabled, project));
      const same = on.length === this.data.skills.filter((s) => s.enabled).length && on.every((s) => s.enabled);
      if (on.length) plugins.push(same ? this.claudePluginDir : this.projectPlugin(project!, on));
    } else {
      for (const s of this.data.skills) {
        const info = this.on("skill", s.name, s.enabled, project) ? readSkill(this.skillDir(s.name)) : undefined;
        if (info) skills.push({ name: s.name, description: info.description, path: this.skillDir(s.name) });
      }
    }
    for (const p of this.data.plugins) {
      if (!this.on("plugin", p.id, p.enabled, project)) continue;
      const root = this.pluginPath(p);
      if (native) {
        plugins.push(root);
        continue;
      }
      const sc = this.scan(p);
      const vars = { ...env, CLAUDE_PLUGIN_ROOT: root };
      for (const m of Object.values(sc.mcps)) if (m.enabled) add(m, vars, cleanName(`${sc.name}_${m.name}`));
      for (const s of sc.skills) if (!skills.some((x) => x.name === s.name)) skills.push(s);
      for (const c of sc.commands) if (!commands.some((x) => x.name === c.name)) commands.push(c);
    }
    return { servers, plugins, skills, commands };
  }

  // ---- MCP servers ------------------------------------------------------

  saveMcp(server: LibraryMcp, previous?: string): Promise<Library> {
    return this.op(() => {
      const m = normalizeMcp(server);
      const others = this.data.mcps.filter((x) => x.name !== (previous ?? m.name));
      if (others.some((x) => x.name === m.name) || m.name === "somnio") throw new Error(`${m.name} already exists`);
      const at = this.data.mcps.findIndex((x) => x.name === (previous ?? m.name));
      if (at >= 0) this.data.mcps[at] = m;
      else this.data.mcps.push(m);
      return this.save();
    });
  }

  /** Add servers read from a CLI's own config (raw entries by name); names already in the library are kept. Returns the names added. */
  importMcps(raw: Record<string, unknown>, origin: string): Promise<string[]> {
    return this.op(() => {
      const added: string[] = [];
      for (const m of Object.values(parseMcpMap(raw, origin))) {
        const name = cleanName(m.name);
        if (!NAME.test(name) || name === "somnio" || this.data.mcps.some((x) => x.name === name)) continue;
        try {
          this.data.mcps.push(normalizeMcp({ ...m, name, source: origin }));
          added.push(name);
        } catch {
          /* an entry Somnio can't run is left in the CLI's own config */
        }
      }
      if (added.length) this.save();
      return added;
    });
  }

  deleteMcp(name: string): Promise<Library> {
    return this.op(() => {
      this.data.mcps = this.data.mcps.filter((m) => m.name !== name);
      this.forget(`mcp:${name}`);
      return this.save();
    });
  }

  async searchRegistry(query: string, cursor?: string): Promise<{ servers: RegistryMcp[]; next?: string }> {
    const u = new URL(REGISTRY_URL);
    u.searchParams.set("limit", "30");
    u.searchParams.set("version", "latest");
    if (query.trim()) u.searchParams.set("search", query.trim());
    if (cursor) u.searchParams.set("cursor", cursor);
    const res = await this.fetch(u.toString(), { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`MCP registry answered ${res.status}`);
    const body = await res.json();
    const servers = (Array.isArray(body?.servers) ? body.servers : []).map(fromRegistry).filter((x: RegistryMcp | undefined): x is RegistryMcp => !!x);
    return { servers, next: typeof body?.metadata?.nextCursor === "string" ? body.metadata.nextCursor : undefined };
  }

  // ---- skills -----------------------------------------------------------

  /** Copy every skill found at `source` (a folder, or a git repository) into the library. */
  addSkills(source: string, origin?: string): Promise<Library> {
    return this.op(async () => {
      const src = String(source ?? "").trim();
      if (!src) throw new Error("No source");
      const url = isDir(src) ? undefined : gitUrl(src);
      let clone: { root: string; dir: string } | undefined;
      if (url) clone = await cloneInto(path.join(this.dir, "tmp"), url);
      else if (!isDir(src)) throw new Error("Not a folder or repository");
      try {
        const found = findSkills(clone?.dir ?? path.resolve(src));
        if (!found.length) throw new Error("No SKILL.md found");
        for (const dir of found) {
          const info = readSkill(dir)!;
          const name = cleanName(info.name) || cleanName(path.basename(dir));
          if (!NAME.test(name)) continue;
          await copyDir(dir, this.skillDir(name), clone?.root ?? path.resolve(src));
          const have = this.data.skills.find((s) => s.name === name);
          if (have) have.source = origin ?? src;
          else this.data.skills.push({ name, enabled: true, source: origin ?? src });
        }
        return this.save();
      } finally {
        if (clone) await fsp.rm(clone.root, { recursive: true, force: true });
      }
    });
  }

  deleteSkill(name: string): Promise<Library> {
    return this.op(async () => {
      if (!this.data.skills.some((s) => s.name === name)) throw new Error("Not a library skill");
      this.data.skills = this.data.skills.filter((s) => s.name !== name);
      this.forget(`skill:${name}`);
      await fsp.rm(this.skillDir(name), { recursive: true, force: true });
      return this.save();
    });
  }

  toggle(kind: "mcp" | "skill" | "plugin", name: string, enabled: boolean): Promise<Library> {
    return this.op(() => {
      const list: { enabled: boolean }[] = kind === "mcp" ? this.data.mcps.filter((m) => m.name === name) : kind === "skill" ? this.data.skills.filter((s) => s.name === name) : this.data.plugins.filter((p) => p.id === name);
      if (!list.length) throw new Error(kind === "skill" ? "Plugin skills follow their plugin" : `Unknown ${kind}`);
      for (const x of list) x.enabled = !!enabled;
      return this.save();
    });
  }

  /** Standalone skills as one Claude Code plugin, rebuilt on every change. */
  get claudePluginDir(): string {
    return path.join(this.dir, "claude-plugin");
  }

  /** The standalone skills a project turns on, as their own generated plugin (rebuilt at each launch). */
  private projectPlugin(project: string, skills: StoredSkill[]): string {
    const root = this.projectPluginDir(project);
    // Rebuilt only when the project's skills or the library changed, so a session loading it is not raced.
    const stamp = JSON.stringify([skills.map((x) => x.name), this.version]);
    const mark = path.join(root, ".somnio-stamp");
    if (readText(mark) !== stamp) {
      this.writeClaudePlugin(root, skills);
      try {
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(mark, stamp);
      } catch {
        /* rebuilt next launch */
      }
    }
    return root;
  }

  private projectPluginDir(project: string): string {
    return path.join(this.dir, "claude-plugin-projects", createHash("sha256").update(project).digest("hex").slice(0, 16));
  }

  private writeClaudePlugin(root = this.claudePluginDir, skills = this.data.skills.filter((s) => s.enabled)): void {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      const on = skills.filter((s) => fs.existsSync(path.join(this.skillDir(s.name), "SKILL.md")));
      if (!on.length) return;
      fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "somnio", description: "Skills from Somnio's library", version: "1.0.0" }, null, 2));
      for (const s of on) fs.cpSync(this.skillDir(s.name), path.join(root, "skills", s.name), { recursive: true, dereference: true });
    } catch {
      /* best effort: the next change rebuilds it */
    }
  }

  // ---- plugins and marketplaces -----------------------------------------

  /** Read a marketplace listing from owner/repo, a git URL, a URL to marketplace.json, or a local folder. */
  private async readMarketplace(source: string): Promise<{ json: any; root?: string; cleanup?: () => Promise<void> }> {
    const local = path.resolve(source);
    if (isDir(local)) {
      const json = MARKET_FILES.map((f) => readJson(path.join(local, f))).find(Boolean);
      if (!json) throw new Error("No .claude-plugin/marketplace.json in that folder");
      return { json, root: local };
    }
    if (/^https?:\/\/.+\.json(\?|$)/.test(source)) {
      const res = await this.fetch(source);
      if (!res.ok) throw new Error(`Marketplace answered ${res.status}`);
      return { json: await res.json() };
    }
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source)) {
      for (const f of MARKET_FILES) {
        const res = await this.fetch(`https://raw.githubusercontent.com/${source.replace(/\.git$/, "")}/HEAD/${f}`).catch(() => undefined);
        if (res?.ok) return { json: await res.json() };
      }
    }
    const url = gitUrl(source);
    if (!url) throw new Error("Not a marketplace");
    for (const f of MARKET_FILES) {
      const clone = await cloneInto(path.join(this.dir, "tmp"), url, { subdir: path.posix.dirname(f) }).catch(() => undefined);
      if (!clone) continue;
      const json = readJson(path.join(clone.root, f));
      await fsp.rm(clone.root, { recursive: true, force: true });
      if (json) return { json };
    }
    throw new Error("No .claude-plugin/marketplace.json in that repository");
  }

  private listing(json: any): { name: string; description?: string; plugins: MarketplacePlugin[] } {
    const plugins: MarketplacePlugin[] = (Array.isArray(json?.plugins) ? json.plugins : [])
      .filter((p: any) => typeof p?.name === "string" && NAME.test(p.name))
      .map((p: any) => ({ name: p.name, description: p.description ?? p.interface?.shortDescription, version: p.version, category: p.category, homepage: p.homepage }));
    return { name: typeof json?.name === "string" ? json.name : "", description: json?.description ?? json?.metadata?.description, plugins };
  }

  addMarketplace(source: string): Promise<Library> {
    return this.op(async () => {
      const src = String(source ?? "").trim();
      const { json } = await this.readMarketplace(src);
      const l = this.listing(json);
      const name = cleanName(l.name) || cleanName(src.split(/[\\/]/).filter(Boolean).pop() ?? "") || "marketplace";
      const entry: LibraryMarketplace = { name, source: src, description: l.description, plugins: l.plugins, at: Date.now() };
      const at = this.data.marketplaces.findIndex((m) => m.name === name);
      if (at >= 0) this.data.marketplaces[at] = entry;
      else this.data.marketplaces.push(entry);
      return this.save();
    });
  }

  refreshMarketplace(name: string): Promise<Library> {
    return this.op(async () => {
      const m = this.data.marketplaces.find((x) => x.name === name);
      if (!m) throw new Error("Unknown marketplace");
      try {
        const l = this.listing((await this.readMarketplace(m.source)).json);
        Object.assign(m, { description: l.description, plugins: l.plugins, at: Date.now(), error: undefined });
      } catch (e) {
        m.error = e instanceof Error ? e.message : String(e);
      }
      return this.save();
    });
  }

  deleteMarketplace(name: string): Promise<Library> {
    return this.op(() => {
      this.data.marketplaces = this.data.marketplaces.filter((m) => m.name !== name);
      return this.save();
    });
  }

  installPlugin(marketplace: string, name: string): Promise<Library> {
    return this.op(async () => {
      const m = this.data.marketplaces.find((x) => x.name === marketplace);
      if (!m) throw new Error("Unknown marketplace");
      const { json, root } = await this.readMarketplace(m.source);
      const entry = (Array.isArray(json?.plugins) ? json.plugins : []).find((p: any) => p?.name === name);
      if (!entry || !NAME.test(name)) throw new Error("Unknown plugin");
      const dest = path.join(this.dir, "plugins", m.name, name);
      const tmpParent = path.join(this.dir, "tmp");
      // Codex marketplaces name local plugins as { source: "local", path } relative to the marketplace root.
      const codexLocal = entry.source?.source === "local" && typeof entry.source.path === "string";
      const src = codexLocal ? entry.source.path : entry.source;
      let clone: { root: string; dir: string } | undefined;
      try {
        let from: string;
        if (typeof src === "string") {
          const rel = codexLocal ? path.posix.normalize(src) : path.posix.join(String(json?.metadata?.pluginRoot ?? "."), src);
          if (root) {
            const p = inside(root, rel);
            if (!p || !isDir(p)) throw new Error(`${src} not found`);
            from = p;
          } else {
            const url = gitUrl(m.source);
            if (!url) throw new Error("This marketplace has no repository to fetch the plugin from");
            clone = await cloneInto(tmpParent, url, { subdir: rel === "." ? undefined : rel });
            from = clone.dir;
          }
        } else if (src && typeof src === "object") {
          const url = src.source === "github" && typeof src.repo === "string" ? `https://github.com/${src.repo}.git` : typeof src.url === "string" ? src.url : undefined;
          if (!url || !["github", "url", "git-subdir", "git"].includes(src.source)) throw new Error(`Plugin source "${src.source}" is not supported`);
          clone = await cloneInto(tmpParent, url, { ref: src.ref, sha: src.sha, subdir: src.path });
          from = clone.dir;
        } else throw new Error("Plugin has no source");
        await copyDir(from, dest, clone?.root ?? root);
        // A marketplace entry can describe the plugin itself (strict: false); write it down for Claude.
        const manifest = path.join(dest, ".claude-plugin", "plugin.json");
        if (!fs.existsSync(manifest)) {
          const { source: _s, strict: _st, policy: _p, ...rest } = entry;
          fs.mkdirSync(path.dirname(manifest), { recursive: true });
          fs.writeFileSync(manifest, JSON.stringify({ ...rest, ...claudeManifest(dest) }, null, 2));
        }
      } finally {
        if (clone) await fsp.rm(clone.root, { recursive: true, force: true });
      }
      this.scans.delete(dest);
      const id = `${name}@${m.name}`;
      if (!this.data.plugins.some((p) => p.id === id)) this.data.plugins.push({ id, enabled: true, marketplace: m.name });
      return this.save();
    });
  }

  /** A README for a detail page: a GitHub repository's, or the README.md / SKILL.md in a folder of the library. */
  async readme(p: { repo?: string; path?: string }): Promise<{ text: string; from: string } | null> {
    const cap = (t: string) => (t.length > 200_000 ? `${t.slice(0, 200_000)}\n\n…` : t);
    if (p.path) {
      const root = fs.realpathSync(this.dir);
      const within = (x: string) => {
        const rel = path.relative(root, x);
        return !rel.startsWith("..") && !path.isAbsolute(rel);
      };
      const dir = fs.realpathSync(path.resolve(p.path));
      if (!within(dir)) throw new Error("Not in the library");
      for (const f of ["README.md", "readme.md", "SKILL.md"]) {
        const file = path.join(dir, f);
        // A link out of the library (to a key, a dotfile) is never read.
        const real = fs.existsSync(file) ? fs.realpathSync(file) : undefined;
        const t = real && within(real) ? readText(real) : undefined;
        if (t != null) return { text: cap(f === "SKILL.md" ? frontMatter(t).body : t), from: path.join(dir, f) };
      }
      return null;
    }
    const repo = String(p.repo ?? "");
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return null;
    for (const f of ["README.md", "readme.md", "Readme.md", "README"]) {
      const url = `https://raw.githubusercontent.com/${repo}/HEAD/${f}`;
      const res = await this.fetch(url).catch(() => undefined);
      if (res?.ok && res.text) return { text: cap(await res.text()), from: `https://github.com/${repo}` };
    }
    return null;
  }

  /** Install a plugin, marketplace or skills entry of the catalog. */
  async installCatalog(item: CatalogItem): Promise<Library> {
    const i = item.install;
    const origin = `catalog:${item.id}`;
    // Catalog entries only ever install from GitHub.
    const github = (src: string) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(src) || /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?$/.test(src);
    const src = i.type === "plugin" ? i.marketplace : i.type === "mcp" ? "" : i.source;
    if (i.type !== "mcp" && !github(src) && !this.allowLocalCatalog) throw new Error("Catalog entries install from GitHub only");
    if (i.type === "skills") return this.addSkills(i.source, origin);
    if (i.type === "repo") return this.installRepo(i.source, origin);
    if (i.type === "mcp") throw new Error("MCP servers are saved with their settings");
    const have = () => this.data.marketplaces.find((m) => m.source.toLowerCase() === (i.type === "plugin" ? i.marketplace : i.source).toLowerCase());
    if (!have()) await this.addMarketplace(i.type === "plugin" ? i.marketplace : i.source);
    if (i.type === "marketplace") return this.get();
    return this.installPlugin(have()!.name, i.plugin);
  }

  /** Clone a repository that is one plugin (Claude Code or Codex layout, or a Gemini CLI extension) into the library. */
  installRepo(source: string, origin?: string): Promise<Library> {
    return this.op(async () => {
      const url = gitUrl(String(source ?? ""));
      if (!url) throw new Error("Not a repository");
      const tmp = path.join(this.dir, "tmp");
      const clone = await cloneInto(tmp, url);
      // Work on a filtered copy: links are resolved (or dropped when they lead outside the checkout)
      // before the Gemini conversion reads and writes any file.
      const stage = path.join(tmp, `.stage-${randomUUID().slice(0, 8)}`);
      try {
        await copyDir(clone.dir, stage, clone.root);
        const gemini = !pluginManifest(stage) && fs.existsSync(path.join(stage, "gemini-extension.json"));
        if (gemini && !convertGeminiExtension(stage)) throw new Error("Unreadable gemini-extension.json");
        const sc = scanPlugin(stage);
        const name = cleanName(sc.name);
        if (!NAME.test(name)) throw new Error("Invalid plugin name");
        if (!sc.skills.length && !sc.commands.length && !sc.agents.length && !Object.keys(sc.mcps).length && !sc.hooks) throw new Error("Not a plugin");
        const clash = this.data.plugins.find((p) => p.id === name);
        if (clash && clash.source !== (origin ?? source)) throw new Error(`A plugin named ${name} is already installed`);
        const dest = path.join(this.dir, "plugins", "local", name);
        await copyDir(stage, dest);
        const manifest = path.join(dest, ".claude-plugin", "plugin.json");
        if (!fs.existsSync(manifest)) {
          fs.mkdirSync(path.dirname(manifest), { recursive: true });
          fs.writeFileSync(manifest, JSON.stringify({ name, ...claudeManifest(dest) }, null, 2));
        }
        this.scans.delete(dest);
        const have = this.data.plugins.find((p) => p.id === name);
        if (have) have.source = origin ?? source;
        else this.data.plugins.push({ id: name, enabled: true, source: origin ?? source });
        return this.save();
      } finally {
        await fsp.rm(clone.root, { recursive: true, force: true });
        await fsp.rm(stage, { recursive: true, force: true });
      }
    });
  }

  /** Copy a plugin folder (with .claude-plugin/plugin.json or the usual skills/commands folders) into the library. */
  addPlugin(source: string, origin?: string): Promise<Library> {
    return this.op(async () => {
      const src = path.resolve(String(source ?? ""));
      if (!isDir(src)) throw new Error("Not a folder");
      const sc = scanPlugin(src);
      const name = cleanName(sc.name);
      if (!NAME.test(name)) throw new Error("Invalid plugin name");
      if (!sc.skills.length && !sc.commands.length && !sc.agents.length && !Object.keys(sc.mcps).length && !sc.hooks) throw new Error("Not a plugin");
      const dest = path.join(this.dir, "plugins", "local", name);
      await copyDir(src, dest);
      this.scans.delete(dest);
      if (!this.data.plugins.some((p) => p.id === name)) this.data.plugins.push({ id: name, enabled: true, source: origin ?? src });
      return this.save();
    });
  }

  deletePlugin(id: string): Promise<Library> {
    return this.op(async () => {
      const p = this.data.plugins.find((x) => x.id === id);
      if (!p) throw new Error("Unknown plugin");
      const dir = this.pluginPath(p);
      this.data.plugins = this.data.plugins.filter((x) => x.id !== id);
      this.forget(`plugin:${id}`);
      this.scans.delete(dir);
      await fsp.rm(dir, { recursive: true, force: true });
      return this.save();
    });
  }
}

/** A Claude Code manifest for a plugin written in another layout (Codex or Agent Plugins). */
function claudeManifest(root: string): Record<string, unknown> {
  const m = pluginManifest(root);
  if (!m) return {};
  const out: Record<string, unknown> = {};
  for (const k of ["name", "version", "description", "author", "homepage", "repository", "license", "keywords"]) if (m[k] != null && (k !== "author" || typeof m[k] === "object")) out[k] = m[k];
  if (typeof m.repository !== "string") delete out.repository;
  if (typeof m.skills === "string" || Array.isArray(m.skills)) out.skills = m.skills;
  return out;
}

function normalizeMcp(s: LibraryMcp): LibraryMcp {
  const name = String(s?.name ?? "").trim();
  if (!NAME.test(name)) throw new Error("Names use letters, digits, '.', '_' and '-'");
  const transport = s.transport === "http" || s.transport === "sse" ? s.transport : "stdio";
  const strMap = (o: unknown) => (o && typeof o === "object" ? (Object.fromEntries(Object.entries(o).filter(([k, v]) => k && typeof v === "string")) as Record<string, string>) : undefined);
  const out: LibraryMcp = { name, enabled: s.enabled !== false, transport, description: typeof s.description === "string" ? s.description : undefined, source: typeof s.source === "string" ? s.source : "manual" };
  if (transport === "stdio") {
    if (!s.command || typeof s.command !== "string") throw new Error("Command required");
    Object.assign(out, { command: s.command, args: Array.isArray(s.args) ? s.args.filter((a) => typeof a === "string") : [], env: strMap(s.env) });
  } else {
    if (!s.url || typeof s.url !== "string" || !/^https?:\/\//.test(fill(s.url, {}) || s.url)) throw new Error("URL required");
    Object.assign(out, { url: s.url, headers: strMap(s.headers) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Serving library skills and commands to agents without native plugins
// ---------------------------------------------------------------------------

const cmdName = (n: string) => n.replace(/^[/$]/, "");

/** The CLI's own commands plus the library's, the CLI's winning on a name clash. */
export function withLibraryCommands(own: SlashCommand[], lib: LibraryCommand[]): SlashCommand[] {
  const have = new Set(own.map((c) => cmdName(c.name)));
  return [...own, ...lib.filter((c) => !have.has(c.name)).map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint }))];
}

/**
 * `/name args` (or `/plugin:name args`) as the expanded prompt when it names a library command the
 * CLI doesn't offer itself; undefined otherwise.
 */
export function libraryCommand(lib: LibraryCommand[], own: SlashCommand[], text: string): string | undefined {
  if (!lib.length) return undefined;
  const m = /^\/([A-Za-z0-9._:-]+)(?:[ \t]+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  const typed = m[1]!;
  if (own.some((c) => cmdName(c.name) === typed)) return undefined;
  const colon = typed.lastIndexOf(":");
  const cmd =
    colon < 0
      ? lib.find((c) => c.name === typed)
      : lib.find((c) => c.name === typed.slice(colon + 1) && (c.source === `plugin:${typed.slice(0, colon)}` || c.source?.startsWith(`plugin:${typed.slice(0, colon)}@`)));
  if (!cmd) return undefined;
  const template = readText(cmd.path);
  if (template === undefined) return undefined;
  return expandCommand(template, (m[2] ?? "").trim());
}

/** The `skill` tool: lists the library's skills and hands one's instructions to the agent that asks. */
export class SkillTools implements McpHost<string> {
  constructor(private readonly skillsFor: (callerId: string) => LaunchLibrary["skills"] | undefined) {}

  readonly instructions = "The skill tool loads a skill's instructions from Somnio's library; use it when a task matches a listed skill.";

  tools(callerId?: string): McpTool[] {
    const skills = callerId ? this.skillsFor(callerId) : undefined;
    if (!skills?.length) return [];
    const list = skills.map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
    return [
      {
        name: "skill",
        description: `Load a skill: its instructions and the folder with its files. Use it when the task matches one of these skills:\n${list}`,
        inputSchema: { type: "object", properties: { name: { type: "string", enum: skills.map((s) => s.name) } }, required: ["name"] },
      },
    ];
  }

  async call(callerId: string, name: string, args: Record<string, unknown>): Promise<string> {
    if (name !== "skill") throw new Error(`Unknown tool ${name}`);
    const skill = this.skillsFor(callerId)?.find((s) => s.name === args.name);
    if (!skill) throw new Error(`No skill named ${String(args.name)}`);
    const text = await fsp.readFile(path.join(skill.path, "SKILL.md"), "utf8");
    const files: string[] = [];
    const walk = (dir: string, rel: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (files.length >= 200 || SKIP_DIRS.has(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else if (r !== "SKILL.md") files.push(r);
      }
    };
    try {
      walk(skill.path, "");
    } catch {
      /* listing is a convenience */
    }
    const body = frontMatter(text).body.trim();
    return `<skill name="${skill.name}" folder="${skill.path}">\n${body}\n</skill>${files.length ? `\n\nFiles in the skill folder (paths relative to it):\n${files.map((f) => `- ${f}`).join("\n")}` : ""}`;
  }
}
