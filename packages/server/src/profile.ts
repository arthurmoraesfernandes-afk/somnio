import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentProfile, AppSettings, ImportKind, ImportOption, VendorHome } from "@somnio/protocol";

import { buildEnv, execQuiet, resolveCommand } from "./proc.js";

/**
 * Somnio's own profile: every vendor CLI runs from a home inside Somnio's data folder
 * (`<dataDir>/homes/<vendor>`), picked through the CLI's own home variable. The user's usual
 * homes are only ever read: settings are copied once on first run (without plugins, skills, MCP
 * servers or memory, which "Import your settings" brings over on request), and history keeps
 * reading them. Credentials are never copied: each CLI signs in again in its Somnio home.
 */

type Env = Record<string, string | undefined>;

/** A file or folder copied from the usual home on first run; `filter` rewrites a file (null skips it). */
interface Item {
  rel: string;
  filter?: (text: string) => string | null;
}

/** What one import kind lists and copies. Paths are resolved from a CLI's config folder and env. */
interface Importer {
  list(src: Side): string[];
  present(dst: Side): string[];
  run(src: Side, dst: Side, items: Set<string>): string[];
  /** MCP importers: the raw server entries by name, for Somnio's library. */
  entries?(src: Side): Record<string, unknown>;
}

interface Side {
  dir: string;
  env: Record<string, string>;
}

interface Vendor {
  /** The CLI's home variables for a Somnio home folder. */
  vars(home: string): Record<string, string>;
  /** The CLI's config folder for an environment (honouring its own variables). */
  dir(env: Env): string;
  settings: Item[];
  imports: Partial<Record<ImportKind, Importer>>;
  login: string[];
  /** A command whose exit code says whether the CLI is signed in (0 yes, 1 no). */
  status?: string[];
  /** The profile's own arguments go before these commands, as its driver starts the CLI (`codex <args> app-server`). */
  argsLead?: boolean;
  /** Otherwise a look at its files and environment; undefined when it can't tell. */
  signedIn?(s: Side): boolean | undefined;
}

const home = () => os.homedir();
const xdgConfig = (env: Env) => env.XDG_CONFIG_HOME || path.join(home(), ".config");

// ---------------------------------------------------------------------------------------------
// Text filters: drop the parts of a settings file that are plugins or MCP servers.

/** Parse JSON that may hold comments and trailing commas (Gemini, OpenCode). */
export function parseJsonc(text: string): any {
  let out = "";
  let i = 0;
  let str = false;
  while (i < text.length) {
    const c = text[i];
    if (str) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') str = false;
      i++;
    } else if (c === '"') {
      str = true;
      out += c;
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(dropTrailingCommas(out));
}

/** Removes commas that close an object or array, leaving string contents alone. */
function dropTrailingCommas(text: string): string {
  let out = "";
  let str = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (str) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') str = false;
      continue;
    }
    if (c === '"') str = true;
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** A JSON settings file without the given top-level keys; null (not copied) when it can't be read. */
export function dropJsonKeys(keys: string[]) {
  return (text: string): string | null => {
    let obj: any;
    try {
      obj = parseJsonc(text);
    } catch {
      return null;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    let changed = false;
    for (const k of keys) if (k in obj) (delete obj[k], (changed = true));
    return changed ? JSON.stringify(obj, null, 2) + "\n" : text;
  };
}

const TOML_HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/;

/** The first segment of a TOML key path (`a.b`, `"a".b`). */
function tomlHead(key: string): string {
  const m = key.trim().match(/^"((?:[^"\\]|\\.)*)"|^'([^']*)'|^([A-Za-z0-9_-]+)/);
  return m ? (m[1] ?? m[2] ?? m[3]) : key.trim();
}

/** The second segment of a TOML key path, if any. */
function tomlSecond(key: string): string | undefined {
  const parts = splitTomlKey(key);
  return parts[1];
}

function splitTomlKey(key: string): string[] {
  const out: string[] = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let m: RegExpExecArray | null;
  while ((m = re.exec(key)) && m[0]) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** Splits a TOML file into a root block and one block per table header. */
function tomlBlocks(text: string): { header?: string; lines: string[] }[] {
  const blocks: { header?: string; lines: string[] }[] = [{ lines: [] }];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(TOML_HEADER);
    if (m && !line.trim().startsWith("#")) blocks.push({ header: m[1], lines: [line] });
    else blocks[blocks.length - 1].lines.push(line);
  }
  return blocks;
}

/** A TOML file without tables (and root dotted keys) whose first key segment is one of `heads`. */
export function dropTomlTables(heads: string[]) {
  const drop = new Set(heads);
  return (text: string): string => {
    const kept: string[] = [];
    for (const b of tomlBlocks(text)) {
      if (b.header !== undefined) {
        if (!drop.has(tomlHead(b.header))) kept.push(...b.lines);
        continue;
      }
      // Root lines: drop `mcp_servers.x.command = …` and inline `mcp_servers = { … }` on one line.
      for (const line of b.lines) {
        const key = line.match(/^\s*([^=#\s][^=]*?)\s*=/)?.[1];
        if (key && drop.has(tomlHead(key))) continue;
        kept.push(line);
      }
    }
    return kept.join("\n");
  };
}

/** Names of tables `[head.<name>]` (and `[head.<name>.sub]`) in a TOML file. */
function tomlNames(text: string, head: string): string[] {
  const names = new Set<string>();
  for (const b of tomlBlocks(text)) if (b.header !== undefined && tomlHead(b.header) === head) {
    const n = tomlSecond(b.header);
    if (n) names.add(n);
  }
  return [...names];
}

/** The text of tables `[head.<name>…]` for the given names. */
function tomlExtract(text: string, head: string, names: Set<string>): string {
  const out: string[] = [];
  for (const b of tomlBlocks(text)) if (b.header !== undefined && tomlHead(b.header) === head && names.has(tomlSecond(b.header) ?? "")) out.push(b.lines.join("\n").replace(/\s+$/, ""));
  return out.join("\n\n");
}

/** Lines of a top-level YAML key's block (the key line included); null when absent. */
function yamlBlock(lines: string[], key: string): { start: number; end: number } | null {
  const start = lines.findIndex((l) => new RegExp(`^${key}\\s*:`).test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (/^\s/.test(lines[end]) || lines[end].trim() === "" || lines[end].trim().startsWith("#"))) end++;
  // Trailing blank lines belong to what follows.
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  return { start, end };
}

/** A YAML file without the given top-level keys (goose's `extensions` are its MCP servers). */
export function dropYamlKeys(keys: string[]) {
  return (text: string): string => {
    let lines = text.split(/\r?\n/);
    for (const k of keys) {
      const b = yamlBlock(lines, k);
      if (b) lines = [...lines.slice(0, b.start), ...lines.slice(b.end)];
    }
    return lines.join("\n");
  };
}

/** Child entries of a top-level YAML mapping: name -> its lines. */
function yamlChildren(text: string, key: string): Map<string, string[]> {
  const lines = text.split(/\r?\n/);
  const b = yamlBlock(lines, key);
  const out = new Map<string, string[]>();
  if (!b) return out;
  let indent = -1;
  let cur: string | null = null;
  for (const line of lines.slice(b.start + 1, b.end)) {
    const m = line.match(/^(\s+)([^\s#:][^:]*?)\s*:/);
    if (m && (indent < 0 || m[1].length === indent)) {
      indent = m[1].length;
      cur = m[2].replace(/^["']|["']$/g, "");
      out.set(cur, [line]);
    } else if (cur) out.get(cur)!.push(line);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// File helpers. Copies never overwrite: what Somnio's home already has wins.

function exists(p: string): boolean {
  return fs.existsSync(p);
}

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function writeText(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
}

/** Copies a file or folder tree, keeping whatever already exists at the destination. Symlinks are skipped. */
function copyTree(src: string, dst: string, depth = 0): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(src);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || depth > 32) return false;
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src)) copyTree(path.join(src, e), path.join(dst, e), depth + 1);
    return true;
  }
  if (!st.isFile() || exists(dst)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

function children(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isFile()))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Importers.

/**
 * Files and folders as items, named by their path in the config folder. `each` lists a folder's
 * children one by one; `sub` takes `<child>/<sub>` (Claude's per-project memory folders).
 */
function files(entries: { rel: string; each?: boolean; sub?: string }[]): Importer {
  const list = (s: Side) => {
    const out: string[] = [];
    for (const e of entries) {
      if (!e.each) {
        if (exists(path.join(s.dir, e.rel))) out.push(e.rel);
        continue;
      }
      for (const c of children(path.join(s.dir, e.rel))) {
        const rel = e.sub ? path.posix.join(e.rel, c, e.sub) : path.posix.join(e.rel, c);
        if (exists(path.join(s.dir, rel))) out.push(rel);
      }
    }
    return out;
  };
  return {
    list,
    present: list,
    run(src, dst, items) {
      const done: string[] = [];
      for (const rel of list(src)) if (items.has(rel) && copyTree(path.join(src.dir, rel), path.join(dst.dir, rel))) done.push(rel);
      return done;
    },
  };
}

function readJson(p: string): any {
  const text = readText(p);
  if (text === null) return undefined;
  try {
    return parseJsonc(text);
  } catch {
    return undefined;
  }
}

/** Entries of an object under `key` in a JSON file (MCP servers by name). */
function jsonMap(file: (s: Side) => string, key: string): Importer {
  const read = (s: Side): Record<string, unknown> => {
    const v = readJson(file(s))?.[key];
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  };
  return {
    list: (s) => Object.keys(read(s)),
    present: (s) => Object.keys(read(s)),
    entries: read,
    run(src, dst, items) {
      const from = read(src);
      const target = file(dst);
      const obj = readJson(target);
      if (exists(target) && (!obj || typeof obj !== "object")) throw new Error(`Can't read ${target}`);
      const base = obj ?? {};
      const map = base[key] && typeof base[key] === "object" ? base[key] : {};
      const done: string[] = [];
      for (const [name, v] of Object.entries(from)) if (items.has(name) && !(name in map)) (map[name] = v, done.push(name));
      if (done.length) writeText(target, JSON.stringify({ ...base, [key]: map }, null, 2) + "\n");
      return done;
    },
  };
}

/** Tables `[head.<name>]` of a TOML file (Codex and Grok MCP servers). */
function tomlTables(rel: string, head: string): Importer {
  const read = (s: Side) => readText(path.join(s.dir, rel)) ?? "";
  return {
    list: (s) => tomlNames(read(s), head),
    present: (s) => tomlNames(read(s), head),
    entries: (s) => tomlTablesOf(read(s), head),
    run(src, dst, items) {
      const have = new Set(tomlNames(read(dst), head));
      const names = new Set([...items].filter((n) => !have.has(n) && tomlNames(read(src), head).includes(n)));
      if (!names.size) return [];
      const current = read(dst);
      writeText(path.join(dst.dir, rel), `${current.replace(/\s*$/, "")}${current.trim() ? "\n\n" : ""}${tomlExtract(read(src), head, names)}\n`);
      return [...names];
    },
  };
}

/** One TOML value as JSON: strings, numbers, booleans, arrays and inline tables (enough for MCP server entries). */
export function tomlValue(raw: string): unknown {
  const t = raw.trim();
  let i = 0;
  const ws = () => {
    for (;;) {
      while (i < t.length && /[\s,]/.test(t[i]!)) i++;
      if (t[i] !== "#") return;
      while (i < t.length && t[i] !== "\n") i++;
    }
  };
  const value = (): unknown => {
    ws();
    const c = t[i];
    if (c === '"') {
      const m = /^"(?:[^"\\]|\\.)*"/.exec(t.slice(i));
      if (!m) throw new Error("bad string");
      i += m[0].length;
      return JSON.parse(m[0]);
    }
    if (c === "'") {
      const end = t.indexOf("'", i + 1);
      if (end < 0) throw new Error("bad string");
      const v = t.slice(i + 1, end);
      i = end + 1;
      return v;
    }
    if (c === "[") {
      i++;
      const out: unknown[] = [];
      for (ws(); t[i] !== "]"; ws()) {
        if (i >= t.length) throw new Error("bad array");
        out.push(value());
      }
      i++;
      return out;
    }
    if (c === "{") {
      i++;
      const out: Record<string, unknown> = {};
      for (ws(); t[i] !== "}"; ws()) {
        const k = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=/.exec(t.slice(i));
        if (!k) throw new Error("bad table");
        i += k[0].length;
        out[k[1] !== undefined ? JSON.parse(`"${k[1]}"`) : (k[2] ?? k[3])!] = value();
      }
      i++;
      return out;
    }
    const m = /^[^,\]}\s#]+/.exec(t.slice(i));
    if (!m) throw new Error("bad value");
    i += m[0].length;
    if (m[0] === "true" || m[0] === "false") return m[0] === "true";
    const n = Number(m[0].replace(/_/g, ""));
    if (Number.isNaN(n)) throw new Error("bad value");
    return n;
  };
  const v = value();
  ws();
  if (i < t.length) throw new Error("trailing text");
  return v;
}

/** Tables `[head.<name>]` (and `[head.<name>.<sub>]`) of a TOML file as objects by name; unreadable ones are left out. */
export function tomlTablesOf(text: string, head: string): Record<string, unknown> {
  const out: Record<string, Record<string, unknown>> = {};
  const bad = new Set<string>();
  for (const b of tomlBlocks(text)) {
    if (b.header === undefined || tomlHead(b.header) !== head) continue;
    const [, name, ...sub] = splitTomlKey(b.header);
    if (!name) continue;
    let target = (out[name] ??= {});
    for (const k of sub) target = (target[k] ??= {}) as Record<string, unknown>;
    let pending = "";
    for (const line of b.lines.slice(1)) {
      pending = pending ? `${pending}\n${line}` : line;
      const m = /^\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=\s*([\s\S]*)$/.exec(pending);
      if (!m) {
        if (!pending.trim() || pending.trim().startsWith("#")) pending = "";
        continue;
      }
      try {
        target[m[1] ?? m[2] ?? m[3]!] = tomlValue(m[4]!);
        pending = "";
      } catch {
        // A multi-line array or table continues on the next line.
        if ((m[4]!.match(/[[{]/g)?.length ?? 0) <= (m[4]!.match(/[\]}]/g)?.length ?? 0)) {
          bad.add(name);
          pending = "";
        }
      }
    }
    if (pending.trim()) bad.add(name);
  }
  for (const n of bad) delete out[n];
  return out;
}

/** Children of a top-level YAML mapping (goose extensions). */
function yamlMap(rel: string, key: string): Importer {
  const read = (s: Side) => readText(path.join(s.dir, rel)) ?? "";
  return {
    list: (s) => [...yamlChildren(read(s), key).keys()],
    present: (s) => [...yamlChildren(read(s), key).keys()],
    run(src, dst, items) {
      const from = yamlChildren(read(src), key);
      const current = read(dst);
      const have = yamlChildren(current, key);
      const add = [...from].filter(([n]) => items.has(n) && !have.has(n));
      if (!add.length) return [];
      const block = add.flatMap(([, l]) => l);
      const lines = current ? current.split(/\r?\n/) : [];
      const b = yamlBlock(lines, key);
      const next = b ? [...lines.slice(0, b.end), ...block, ...lines.slice(b.end)] : [...lines.filter((l, i) => l.trim() || i < lines.length - 1), `${key}:`, ...block, ""];
      writeText(path.join(dst.dir, rel), next.join("\n"));
      return add.map(([n]) => n);
    },
  };
}

/**
 * Claude Code plugins: the plugins folder (marketplaces, cache, installed list) plus the
 * settings that turn them on. The plugin indexes hold absolute paths into the usual home,
 * which are pointed at Somnio's copy.
 */
const claudePlugins: Importer = {
  list: (s) => Object.keys(readJson(path.join(s.dir, "settings.json"))?.enabledPlugins ?? {}).concat(exists(path.join(s.dir, "plugins")) && !readJson(path.join(s.dir, "settings.json"))?.enabledPlugins ? ["plugins"] : []),
  present: (s) => Object.keys(readJson(path.join(s.dir, "settings.json"))?.enabledPlugins ?? {}),
  run(src, dst, items) {
    if (!items.size) return [];
    copyTree(path.join(src.dir, "plugins"), path.join(dst.dir, "plugins"));
    for (const f of ["installed_plugins.json", "known_marketplaces.json"]) {
      const p = path.join(dst.dir, "plugins", f);
      const text = readText(p);
      if (text === null) continue;
      const esc = (s: string) => JSON.stringify(s).slice(1, -1);
      writeText(p, text.split(esc(src.dir)).join(esc(dst.dir)));
    }
    const from = readJson(path.join(src.dir, "settings.json")) ?? {};
    const target = path.join(dst.dir, "settings.json");
    const base = readJson(target) ?? {};
    if (exists(target) && !readJson(target)) throw new Error(`Can't read ${target}`);
    const enabled = { ...(base.enabledPlugins ?? {}) };
    const done: string[] = [];
    for (const [k, v] of Object.entries(from.enabledPlugins ?? {})) if (items.has(k) && !(k in enabled)) (enabled[k] = v, done.push(k));
    const markets = { ...(from.extraKnownMarketplaces ?? {}), ...(base.extraKnownMarketplaces ?? {}) };
    writeText(target, JSON.stringify({ ...base, enabledPlugins: enabled, ...(Object.keys(markets).length ? { extraKnownMarketplaces: markets } : {}) }, null, 2) + "\n");
    return done.length ? done : items.has("plugins") ? ["plugins"] : [];
  },
};

const anyEnv = (s: Side, names: string[]) => names.some((n) => !!s.env[n]);

/** Gemini-family homes: GEMINI_CLI_HOME / QWEN_HOME hold the config folder. */
function geminiLike(id: "gemini" | "qwen"): Vendor {
  const memory = id === "gemini" ? "GEMINI.md" : "QWEN.md";
  const keys = id === "gemini" ? ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA"] : ["OPENAI_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY"];
  return {
    vars: (h): Record<string, string> => (id === "gemini" ? { GEMINI_CLI_HOME: h } : { QWEN_HOME: h }),
    dir: (env) => (id === "gemini" ? (env.GEMINI_CLI_HOME ? path.join(env.GEMINI_CLI_HOME, ".gemini") : path.join(home(), ".gemini")) : env.QWEN_HOME || path.join(home(), ".qwen")),
    settings: [{ rel: "settings.json", filter: dropJsonKeys(["mcpServers"]) }, { rel: ".env" }, { rel: "commands" }],
    imports: {
      memory: files([{ rel: memory }]),
      skills: files([{ rel: "skills", each: true }]),
      mcp: jsonMap((s) => path.join(s.dir, "settings.json"), "mcpServers"),
      plugins: files([{ rel: "extensions", each: true }]),
    },
    login: [],
    signedIn: (s) => {
      if (exists(path.join(s.dir, "oauth_creds.json")) || anyEnv(s, keys)) return true;
      const dotenv = readText(path.join(s.dir, ".env")) ?? "";
      if (keys.some((k) => new RegExp(`^\\s*${k}\\s*=\\s*\\S`, "m").test(dotenv))) return true;
      return id === "gemini" ? false : undefined;
    },
  };
}

const MCP_TOML = ["mcp_servers"];

export const VENDORS: Record<string, Vendor> = {
  claude: {
    vars: (h) => ({ CLAUDE_CONFIG_DIR: h }),
    dir: (env) => env.CLAUDE_CONFIG_DIR || path.join(home(), ".claude"),
    settings: [
      { rel: "settings.json", filter: dropJsonKeys(["enabledPlugins", "extraKnownMarketplaces"]) },
      { rel: "keybindings.json" },
      { rel: "commands" },
      { rel: "agents" },
      { rel: "output-styles" },
    ],
    imports: {
      memory: files([{ rel: "CLAUDE.md" }, { rel: "rules", each: true }, { rel: "projects", each: true, sub: "memory" }]),
      skills: files([{ rel: "skills", each: true }]),
      // User-scope servers live in ~/.claude.json, or in the config folder when CLAUDE_CONFIG_DIR is set.
      mcp: jsonMap((s) => (s.env.CLAUDE_CONFIG_DIR ? path.join(s.dir, ".claude.json") : path.join(home(), ".claude.json")), "mcpServers"),
      plugins: claudePlugins,
    },
    login: ["auth", "login"],
    status: ["auth", "status"],
  },
  codex: {
    vars: (h) => ({ CODEX_HOME: h }),
    dir: (env) => env.CODEX_HOME || path.join(home(), ".codex"),
    settings: [{ rel: "config.toml", filter: dropTomlTables([...MCP_TOML, "plugins", "marketplaces"]) }, { rel: "rules" }, { rel: "prompts" }, { rel: "agents" }],
    imports: {
      memory: files([{ rel: "AGENTS.md" }, { rel: "AGENTS.override.md" }]),
      skills: files([{ rel: "skills", each: true }]),
      mcp: tomlTables("config.toml", "mcp_servers"),
      plugins: tomlTables("config.toml", "plugins"),
    },
    login: ["login"],
    status: ["login", "status"],
    argsLead: true,
    // When `codex login status` can't tell (an odd exit code, a slow start), its auth file can.
    signedIn: (s) => exists(path.join(s.dir, "auth.json")) || anyEnv(s, ["OPENAI_API_KEY", "CODEX_API_KEY"]),
  },
  gemini: geminiLike("gemini"),
  qwen: geminiLike("qwen"),
  opencode: {
    // OpenCode has no home variable for its data (sign-ins, sessions): XDG_DATA_HOME moves it.
    vars: (h) => ({ OPENCODE_CONFIG_DIR: path.join(h, "config"), XDG_DATA_HOME: path.join(h, "data") }),
    dir: (env) => env.OPENCODE_CONFIG_DIR || path.join(xdgConfig(env), "opencode"),
    settings: [
      { rel: "opencode.json", filter: dropJsonKeys(["mcp", "plugin"]) },
      { rel: "opencode.jsonc", filter: dropJsonKeys(["mcp", "plugin"]) },
      { rel: "agents" },
      { rel: "agent" },
      { rel: "commands" },
      { rel: "command" },
      { rel: "themes" },
    ],
    imports: {
      memory: files([{ rel: "AGENTS.md" }]),
      skills: files([{ rel: "skills", each: true }]),
      mcp: jsonMap((s) => (exists(path.join(s.dir, "opencode.json")) || !exists(path.join(s.dir, "opencode.jsonc")) ? path.join(s.dir, "opencode.json") : path.join(s.dir, "opencode.jsonc")), "mcp"),
      plugins: files([{ rel: "plugin", each: true }, { rel: "plugins", each: true }]),
    },
    login: ["auth", "login"],
    signedIn: (s) => {
      const data = path.join(s.env.XDG_DATA_HOME || path.join(home(), ".local", "share"), "opencode", "auth.json");
      return exists(data) || anyEnv(s, ["OPENROUTER_API_KEY", "OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) ? true : undefined;
    },
  },
  grok: {
    vars: (h) => ({ GROK_HOME: h }),
    dir: (env) => env.GROK_HOME || path.join(home(), ".grok"),
    settings: [{ rel: "config.toml", filter: dropTomlTables([...MCP_TOML, "plugins"]) }, { rel: "agents" }],
    imports: {
      skills: files([{ rel: "skills", each: true }]),
      mcp: tomlTables("config.toml", "mcp_servers"),
      plugins: files([{ rel: "plugins", each: true }]),
    },
    login: ["login"],
    // No grok command reports sign-in (unknown words become a prompt); `grok login` writes auth.json.
    // Without it Grok may still run on a provider from config.toml, so that stays unknown.
    signedIn: (s) => (exists(path.join(s.dir, "auth.json")) || anyEnv(s, ["XAI_API_KEY"]) ? true : undefined),
  },
  kimi: {
    vars: (h) => ({ KIMI_CODE_HOME: h }),
    dir: (env) => env.KIMI_CODE_HOME || path.join(home(), ".kimi-code"),
    settings: [{ rel: "config.toml", filter: dropTomlTables([...MCP_TOML, "plugins"]) }, { rel: "agents" }],
    imports: {
      memory: files([{ rel: "AGENTS.md" }]),
      skills: files([{ rel: "skills", each: true }]),
      mcp: jsonMap((s) => path.join(s.dir, "mcp.json"), "mcpServers"),
    },
    login: ["login"],
  },
  copilot: {
    vars: (h) => ({ COPILOT_HOME: h }),
    dir: (env) => env.COPILOT_HOME || path.join(home(), ".copilot"),
    settings: [{ rel: "settings.json", filter: dropJsonKeys(["mcpServers", "enabledPlugins"]) }, { rel: "agents" }],
    imports: {
      memory: files([{ rel: "copilot-instructions.md" }]),
      skills: files([{ rel: "skills", each: true }]),
      mcp: jsonMap((s) => path.join(s.dir, "mcp-config.json"), "mcpServers"),
      plugins: files([{ rel: "plugins", each: true }]),
    },
    login: ["login"],
  },
  cursor: {
    vars: (h) => ({ CURSOR_CONFIG_DIR: h, CURSOR_DATA_DIR: h }),
    dir: (env) => env.CURSOR_CONFIG_DIR || path.join(home(), ".cursor"),
    settings: [{ rel: "cli-config.json", filter: dropJsonKeys(["authInfo"]) }],
    imports: {
      skills: files([{ rel: "skills", each: true }]),
      mcp: jsonMap((s) => path.join(s.dir, "mcp.json"), "mcpServers"),
    },
    login: ["login"],
  },
  kiro: {
    vars: (h) => ({ KIRO_HOME: h }),
    dir: (env) => env.KIRO_HOME || path.join(home(), ".kiro"),
    settings: [{ rel: path.join("settings", "cli.json") }, { rel: "agents" }],
    imports: {
      memory: files([{ rel: "steering", each: true }]),
      skills: files([{ rel: "skills", each: true }]),
      mcp: jsonMap((s) => path.join(s.dir, "settings", "mcp.json"), "mcpServers"),
    },
    login: ["login"],
  },
  goose: {
    vars: (h) => ({ GOOSE_PATH_ROOT: h }),
    dir: (env) =>
      env.GOOSE_PATH_ROOT && path.isAbsolute(env.GOOSE_PATH_ROOT)
        ? path.join(env.GOOSE_PATH_ROOT, "config")
        : process.platform === "win32"
          ? path.join(env.APPDATA || path.join(home(), "AppData", "Roaming"), "Block", "goose", "config")
          : path.join(xdgConfig(env), "goose"),
    settings: [{ rel: "config.yaml", filter: dropYamlKeys(["extensions"]) }],
    imports: {
      memory: files([{ rel: ".goosehints" }, { rel: "AGENTS.md" }]),
      mcp: yamlMap("config.yaml", "extensions"),
    },
    login: ["configure"],
  },
};

const ALIASES: Record<string, string> = { "cursor-agent": "cursor", "kiro-cli": "kiro" };

/** Which vendor CLI a profile runs (by driver, then by its command's name). */
export function vendorOf(p: Pick<AgentProfile, "driver" | "command">): string | undefined {
  if (p.driver === "claude") return "claude";
  if (p.driver === "codex") return "codex";
  const cli = (p.command || "")
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(exe|cmd|bat|ps1)$/i, "")
    .toLowerCase();
  const v = ALIASES[cli] ?? cli;
  return Object.hasOwn(VENDORS, v) ? v : undefined;
}

// ---------------------------------------------------------------------------------------------
// The profile itself.

interface ProfileState {
  /** Vendor -> ISO time its first-run migration ran. */
  migrated: Record<string, string>;
  /** Vendor -> what that migration copied. */
  copied?: Record<string, string[]>;
}

export class SomnioProfile {
  readonly root: string;
  private state: ProfileState;

  constructor(
    dataDir: string,
    private settings: () => AppSettings,
  ) {
    this.root = path.join(dataDir, "homes");
    this.state = { migrated: {} };
    try {
      this.state = { migrated: {}, ...JSON.parse(fs.readFileSync(this.statePath, "utf8")) };
    } catch {
      /* first run */
    }
  }

  private get statePath(): string {
    return path.join(this.root, "profile.json");
  }

  homeOf(vendor: string): string {
    return path.join(this.root, vendor);
  }

  /** The CLI's home variables when Somnio rehomes it: off in "shared" mode, or when the user set any of them. */
  homeVars(profile: AgentProfile, sessionEnv?: Record<string, string>): Record<string, string> {
    const vendor = vendorOf(profile);
    if (!vendor || this.settings().profile === "shared") return {};
    const vars = VENDORS[vendor].vars(this.homeOf(vendor));
    const own = { ...this.settings().env, ...profile.env, ...sessionEnv };
    if (Object.keys(vars).some((k) => k in own)) return {};
    return vars;
  }

  /**
   * The environment the CLI runs with: process, Somnio home, global, agent, session. A shell
   * (`shell`) gets only the CLI's own variables: shared ones such as XDG_DATA_HOME would move
   * every other tool's data too.
   */
  env(profile: AgentProfile, sessionEnv?: Record<string, string>, shell = false): Record<string, string> {
    let vars = this.homeVars(profile, sessionEnv);
    if (shell) vars = Object.fromEntries(Object.entries(vars).filter(([k]) => !k.startsWith("XDG_")));
    return buildEnv(vars, this.settings().env, profile.env, sessionEnv);
  }

  /** Names of the MCP servers configured in the CLI's own settings, in the home it runs with. */
  ownMcp(profile: AgentProfile, env: Record<string, string>): string[] {
    const vendor = vendorOf(profile);
    const v = vendor ? VENDORS[vendor] : undefined;
    if (!v?.imports.mcp) return [];
    try {
      return v.imports.mcp.list({ dir: v.dir(env), env });
    } catch {
      return [];
    }
  }

  /** The CLI's home folder when Somnio rehomes it (undefined when it runs from the user's own home). */
  somnioHome(profile: AgentProfile, sessionEnv?: Record<string, string>): string | undefined {
    const vendor = vendorOf(profile);
    if (!vendor || !Object.keys(this.homeVars(profile, sessionEnv)).length) return undefined;
    return VENDORS[vendor].dir(this.env(profile, sessionEnv));
  }

  /** The environment of the CLI's usual home (history and imports read it). */
  originalEnv(profile: AgentProfile, sessionEnv?: Record<string, string>): Record<string, string> {
    return buildEnv(this.settings().env, profile.env, sessionEnv);
  }

  /**
   * Creates the CLI's Somnio home on first use, copying its settings from the usual home.
   * Plugins, skills, MCP servers, memory and sign-ins are left for the user to bring over.
   */
  prepare(profile: AgentProfile): void {
    const vendor = vendorOf(profile);
    if (!vendor || !Object.keys(this.homeVars(profile)).length) return;
    const v = VENDORS[vendor];
    const to = v.dir(this.env(profile));
    if (this.state.migrated[vendor] && exists(this.homeOf(vendor))) return;
    fs.mkdirSync(this.homeOf(vendor), { recursive: true });
    fs.mkdirSync(to, { recursive: true });
    const from = v.dir(this.originalEnv(profile));
    const copied: string[] = [];
    if (path.resolve(from) !== path.resolve(to)) {
      for (const item of v.settings) {
        const src = path.join(from, item.rel);
        const dst = path.join(to, item.rel);
        try {
          if (!exists(src) || exists(dst)) continue;
          if (item.filter) {
            const text = readText(src);
            const out = text === null ? null : item.filter(text);
            if (out === null) continue;
            writeText(dst, out);
          } else if (!copyTree(src, dst)) continue;
          copied.push(item.rel.split(path.sep).join("/"));
        } catch (e) {
          console.warn(`[somnio] couldn't copy ${src}: ${(e as Error).message}`);
        }
      }
    }
    this.state.migrated[vendor] = new Date().toISOString();
    this.state.copied = { ...this.state.copied, [vendor]: copied };
    this.save();
  }

  private save(): void {
    try {
      writeText(this.statePath, JSON.stringify(this.state, null, 2));
    } catch (e) {
      console.warn(`[somnio] couldn't save profile state: ${(e as Error).message}`);
    }
  }

  /** One profile per vendor (the first enabled one that runs it), with both sides of its home. */
  private vendors(agents: AgentProfile[]): Map<string, { agents: AgentProfile[]; src: Side; dst: Side; rehomed: boolean }> {
    const out = new Map<string, { agents: AgentProfile[]; src: Side; dst: Side; rehomed: boolean }>();
    const sorted = [...agents].sort((a, b) => Number(b.enabled) - Number(a.enabled));
    for (const a of sorted) {
      const vendor = vendorOf(a);
      if (!vendor) continue;
      const have = out.get(vendor);
      if (have) {
        have.agents.push(a);
        continue;
      }
      const v = VENDORS[vendor];
      const env = this.env(a);
      const orig = this.originalEnv(a);
      out.set(vendor, { agents: [a], src: { dir: v.dir(orig), env: orig }, dst: { dir: v.dir(env), env }, rehomed: !!Object.keys(this.homeVars(a)).length });
    }
    return out;
  }

  async homes(agents: AgentProfile[]): Promise<VendorHome[]> {
    const list = [...this.vendors(agents)];
    return Promise.all(
      list.map(async ([vendor, { agents: as, src, dst, rehomed }]) => {
        const v = VENDORS[vendor];
        // Probe with a profile whose command is found, so one stale profile can't hide an installed CLI.
        const found = as.map((x) => ({ a: x, path: resolveCommand(x.command, dst.env) })).find((x) => x.path);
        const a = found?.a ?? as[0];
        let signedIn: boolean | undefined;
        const resolved = found?.path ?? null;
        // A CLI that isn't installed can't be signed in, whatever keys or files are around.
        if (resolved) {
          if (v.status) signedIn = await exitsZero(resolved, [...(v.argsLead ? a.args : []), ...v.status], dst.env);
          if (signedIn === undefined) signedIn = v.signedIn?.(dst);
        }
        return {
          vendor,
          agentIds: [a.id, ...as.filter((x) => x !== a).map((x) => x.id)],
          home: rehomed ? this.homeOf(vendor) : dst.dir,
          original: src.dir,
          rehomed,
          ...(resolved ? {} : { installed: false }),
          ...(signedIn === undefined ? {} : { signedIn }),
          ...(this.state.copied?.[vendor]?.length ? { migrated: this.state.copied[vendor] } : {}),
        };
      }),
    );
  }

  /** The sign-in command for a profile, run in its Somnio home. */
  login(profile: AgentProfile): { command: string; args: string[]; env: Record<string, string> } {
    const vendor = vendorOf(profile);
    const v = vendor ? VENDORS[vendor] : undefined;
    const args = profile.login?.length ? profile.login : v ? [...(v.argsLead ? profile.args : []), ...v.login] : [];
    this.prepare(profile);
    return { command: profile.command, args, env: this.env(profile) };
  }

  imports(agents: AgentProfile[]): ImportOption[] {
    const out: ImportOption[] = [];
    for (const [vendor, { src, dst, rehomed }] of this.vendors(agents)) {
      if (!rehomed || path.resolve(src.dir) === path.resolve(dst.dir)) continue;
      for (const [kind, imp] of Object.entries(VENDORS[vendor].imports) as [ImportKind, Importer][]) {
        let items: string[] = [];
        let present: string[] = [];
        try {
          items = imp.list(src);
          present = imp.present(dst).filter((x) => items.includes(x));
        } catch {
          /* unreadable: nothing offered */
        }
        if (items.length) out.push({ vendor, kind, items, present });
      }
    }
    return out;
  }

  /**
   * What an import would bring, in the form Somnio's library takes (skill and plugin folders, MCP
   * server entries), or undefined when the kind has no library form for this CLI and is copied
   * into Somnio's home instead.
   */
  librarySource(agents: AgentProfile[], vendor: string, kind: ImportKind, items?: string[]): { dirs?: string[]; mcps?: Record<string, unknown> } | undefined {
    const entry = this.vendors(agents).get(vendor);
    const imp = VENDORS[vendor]?.imports[kind];
    if (!entry || !imp || kind === "memory") return undefined;
    const want = new Set(items ?? imp.list(entry.src));
    if (kind === "mcp") {
      if (!imp.entries) return undefined;
      const all = imp.entries(entry.src);
      return { mcps: Object.fromEntries(Object.entries(all).filter(([n]) => want.has(n))) };
    }
    if (kind === "skills") return { dirs: imp.list(entry.src).filter((rel) => want.has(rel) && exists(path.join(entry.src.dir, rel, "SKILL.md"))).map((rel) => path.join(entry.src.dir, rel)) };
    if (vendor === "claude") {
      // Installed plugins: their folders, from Claude's own index of installs.
      const index = readJson(path.join(entry.src.dir, "plugins", "installed_plugins.json"))?.plugins ?? {};
      const dirs: string[] = [];
      for (const [id, installs] of Object.entries<any>(index)) {
        if (!want.has(id) && !want.has("plugins")) continue;
        const list = Array.isArray(installs) ? installs : [installs];
        const p = list.map((x: any) => x?.installPath).find((x: unknown): x is string => typeof x === "string" && exists(x));
        if (p) dirs.push(p);
      }
      return { dirs };
    }
    return undefined;
  }

  import(agents: AgentProfile[], vendor: string, kind: ImportKind, items?: string[]): string[] {
    const entry = this.vendors(agents).get(vendor);
    const imp = VENDORS[vendor]?.imports[kind];
    if (!entry || !imp) throw new Error("Nothing to import");
    if (!entry.rehomed) throw new Error("Somnio's profile is off for this CLI");
    this.prepare(entry.agents[0]);
    const want = new Set(items ?? imp.list(entry.src));
    return imp.run(entry.src, entry.dst, want);
  }
}

function exitsZero(command: string, args: string[], env: Record<string, string>): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const win = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const file = win ? env.COMSPEC || "cmd.exe" : command;
    const argv = win ? ["/d", "/c", command, ...args] : args;
    void execQuiet(file, argv, { env, timeout: 20_000 }).then(({ err }) => {
      if (!err) return resolve(true);
      resolve(err.code === 1 ? false : undefined);
    });
  });
}
