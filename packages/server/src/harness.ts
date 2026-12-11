import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

import type { AgentProfile, HarnessEntry, HarnessFormat, HarnessKind, HarnessScope } from "@somnio/protocol";

/**
 * Where each vendor CLI keeps the files that shape it: instructions, settings, MCP servers,
 * skills, commands and subagents. Somnio only reads and writes these files; the CLIs stay
 * the source of truth. Unknown agents get the shared project AGENTS.md.
 */
export interface Spec {
  kind: HarnessKind;
  scope: HarnessScope;
  path: string;
  /** A folder of items: `skill` holds <name>/SKILL.md, the others hold <name><ext>. */
  folder?: { ext: string };
}

const MAX_CHILDREN = 200;

function formatOf(p: string): HarnessFormat {
  const ext = path.extname(p).toLowerCase();
  if (ext === ".json") return "json";
  if (ext === ".toml") return "toml";
  if (ext === ".yaml" || ext === ".yml") return "yaml";
  if (ext === ".md" || ext === ".mdc") return "markdown";
  return "text";
}

export function harnessSpecs(profile: AgentProfile, env: Record<string, string | undefined>, cwd: string | undefined): Spec[] {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const out: Spec[] = [];
  const user = (kind: HarnessKind, p: string, folder?: { ext: string }) => out.push({ kind, scope: "user", path: p, folder });
  const proj = (kind: HarnessKind, rel: string, folder?: { ext: string }) => cwd && out.push({ kind, scope: "project", path: path.join(cwd, rel), folder });
  const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const SKILL = { ext: "SKILL.md" };
  const MD = { ext: ".md" };
  // The cross-vendor skills folders several CLIs also read.
  const sharedSkills = () => {
    user("skill", path.join(home, ".agents", "skills"), SKILL);
    proj("skill", path.join(".agents", "skills"), SKILL);
  };
  const id = profile.historyFormat === "claude" || profile.driver === "claude" ? "claude" : profile.driver === "codex" ? "codex" : profile.id;
  switch (id) {
    case "claude": {
      const dir = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
      user("instructions", path.join(dir, "CLAUDE.md"));
      user("settings", path.join(dir, "settings.json"));
      // Shared CLI state that also holds user-scope MCP servers.
      user("mcp", env.CLAUDE_CONFIG_DIR ? path.join(dir, ".claude.json") : path.join(home, ".claude.json"));
      user("rule", path.join(dir, "rules"), MD);
      user("skill", path.join(dir, "skills"), SKILL);
      user("command", path.join(dir, "commands"), MD);
      user("agent", path.join(dir, "agents"), MD);
      user("style", path.join(dir, "output-styles"), MD);
      user("settings", path.join(dir, "keybindings.json"));
      proj("instructions", "CLAUDE.md");
      proj("instructions", path.join(".claude", "CLAUDE.md"));
      proj("instructions", "CLAUDE.local.md");
      proj("settings", path.join(".claude", "settings.json"));
      proj("settings", path.join(".claude", "settings.local.json"));
      proj("mcp", ".mcp.json");
      proj("rule", path.join(".claude", "rules"), MD);
      proj("skill", path.join(".claude", "skills"), SKILL);
      proj("command", path.join(".claude", "commands"), MD);
      proj("agent", path.join(".claude", "agents"), MD);
      proj("style", path.join(".claude", "output-styles"), MD);
      break;
    }
    case "codex": {
      const dir = env.CODEX_HOME || path.join(home, ".codex");
      user("instructions", path.join(dir, "AGENTS.md"));
      user("instructions", path.join(dir, "AGENTS.override.md"));
      user("settings", path.join(dir, "config.toml"));
      user("agent", path.join(dir, "agents"), { ext: ".toml" });
      user("command", path.join(dir, "prompts"), MD);
      // Command approval rules (execpolicy) Codex reads at startup.
      user("rule", path.join(dir, "rules"), { ext: ".rules" });
      // Codex reads AGENTS files from the repository root down to the working folder.
      for (const dir of ancestorsToRoot(cwd)) {
        out.push({ kind: "instructions", scope: "project", path: path.join(dir, "AGENTS.md") });
        out.push({ kind: "instructions", scope: "project", path: path.join(dir, "AGENTS.override.md") });
      }
      proj("instructions", "AGENTS.md");
      proj("instructions", "AGENTS.override.md");
      proj("settings", path.join(".codex", "config.toml"));
      proj("agent", path.join(".codex", "agents"), { ext: ".toml" });
      sharedSkills();
      break;
    }
    case "gemini": {
      const dir = env.GEMINI_CLI_HOME ? path.join(env.GEMINI_CLI_HOME, ".gemini") : path.join(home, ".gemini");
      user("instructions", path.join(dir, "GEMINI.md"));
      user("settings", path.join(dir, "settings.json"));
      // Environment the CLI loads for itself (API keys, model, project).
      user("settings", path.join(dir, ".env"));
      user("skill", path.join(dir, "skills"), SKILL);
      user("command", path.join(dir, "commands"), { ext: ".toml" });
      proj("instructions", "GEMINI.md");
      proj("settings", path.join(".gemini", "settings.json"));
      proj("settings", path.join(".gemini", ".env"));
      proj("skill", path.join(".gemini", "skills"), SKILL);
      proj("command", path.join(".gemini", "commands"), { ext: ".toml" });
      sharedSkills();
      break;
    }
    case "qwen": {
      const dir = env.QWEN_HOME || path.join(home, ".qwen");
      user("instructions", path.join(dir, "QWEN.md"));
      user("settings", path.join(dir, "settings.json"));
      user("settings", path.join(dir, ".env"));
      user("skill", path.join(dir, "skills"), SKILL);
      user("command", path.join(dir, "commands"), { ext: ".toml" });
      proj("instructions", "QWEN.md");
      proj("settings", path.join(".qwen", "settings.json"));
      proj("settings", path.join(".qwen", ".env"));
      proj("skill", path.join(".qwen", "skills"), SKILL);
      proj("command", path.join(".qwen", "commands"), { ext: ".toml" });
      sharedSkills();
      break;
    }
    case "opencode": {
      const dir = env.OPENCODE_CONFIG_DIR || path.join(xdg, "opencode");
      user("instructions", path.join(dir, "AGENTS.md"));
      user("settings", env.OPENCODE_CONFIG || path.join(dir, "opencode.json"));
      if (!env.OPENCODE_CONFIG) user("settings", path.join(dir, "opencode.jsonc"));
      user("skill", path.join(dir, "skills"), SKILL);
      user("agent", path.join(dir, "agents"), MD);
      user("agent", path.join(dir, "agent"), MD);
      user("command", path.join(dir, "commands"), MD);
      user("command", path.join(dir, "command"), MD);
      proj("instructions", "AGENTS.md");
      proj("settings", "opencode.json");
      proj("settings", "opencode.jsonc");
      proj("skill", path.join(".opencode", "skills"), SKILL);
      proj("agent", path.join(".opencode", "agents"), MD);
      proj("agent", path.join(".opencode", "agent"), MD);
      proj("command", path.join(".opencode", "commands"), MD);
      proj("command", path.join(".opencode", "command"), MD);
      break;
    }
    case "grok": {
      const dir = env.GROK_HOME || path.join(home, ".grok");
      user("settings", path.join(dir, "config.toml"));
      user("skill", path.join(dir, "skills"), SKILL);
      user("agent", path.join(dir, "agents"), MD);
      proj("instructions", "AGENTS.md");
      proj("settings", path.join(".grok", "config.toml"));
      proj("skill", path.join(".grok", "skills"), SKILL);
      proj("agent", path.join(".grok", "agents"), MD);
      break;
    }
    case "antigravity": {
      // Antigravity CLI keeps its settings under ~/.gemini/antigravity-cli and its MCP servers beside them.
      user("settings", path.join(home, ".gemini", "antigravity-cli", "settings.json"));
      user("mcp", path.join(home, ".gemini", "config", "mcp_config.json"));
      proj("instructions", "AGENTS.md");
      proj("instructions", "GEMINI.md");
      break;
    }
    case "kimi": {
      const dir = env.KIMI_CODE_HOME || path.join(home, ".kimi-code");
      user("instructions", path.join(dir, "AGENTS.md"));
      user("settings", path.join(dir, "config.toml"));
      user("mcp", path.join(dir, "mcp.json"));
      user("skill", path.join(dir, "skills"), SKILL);
      user("agent", path.join(dir, "agents"), MD);
      proj("instructions", "AGENTS.md");
      proj("mcp", path.join(".kimi-code", "mcp.json"));
      proj("skill", path.join(".kimi-code", "skills"), SKILL);
      proj("agent", path.join(".kimi-code", "agents"), MD);
      sharedSkills();
      break;
    }
    case "copilot": {
      const dir = env.COPILOT_HOME || path.join(home, ".copilot");
      user("instructions", path.join(dir, "copilot-instructions.md"));
      user("settings", path.join(dir, "settings.json"));
      user("mcp", path.join(dir, "mcp-config.json"));
      user("skill", path.join(dir, "skills"), SKILL);
      user("agent", path.join(dir, "agents"), MD);
      proj("instructions", path.join(".github", "copilot-instructions.md"));
      proj("instructions", "AGENTS.md");
      proj("settings", path.join(".github", "copilot", "settings.json"));
      proj("mcp", path.join(".github", "mcp.json"));
      proj("skill", path.join(".github", "skills"), SKILL);
      proj("agent", path.join(".github", "agents"), MD);
      break;
    }
    case "cursor": {
      const dir = env.CURSOR_CONFIG_DIR || path.join(home, ".cursor");
      user("settings", path.join(dir, "cli-config.json"));
      user("mcp", path.join(dir, "mcp.json"));
      user("skill", path.join(dir, "skills"), SKILL);
      proj("instructions", "AGENTS.md");
      proj("settings", path.join(".cursor", "cli.json"));
      proj("mcp", path.join(".cursor", "mcp.json"));
      proj("rule", path.join(".cursor", "rules"), { ext: ".mdc" });
      proj("skill", path.join(".cursor", "skills"), SKILL);
      break;
    }
    case "kiro": {
      const dir = env.KIRO_HOME || path.join(home, ".kiro");
      user("settings", path.join(dir, "settings", "cli.json"));
      user("mcp", path.join(dir, "settings", "mcp.json"));
      user("rule", path.join(dir, "steering"), MD);
      user("agent", path.join(dir, "agents"), { ext: ".json" });
      user("skill", path.join(dir, "skills"), SKILL);
      proj("instructions", "AGENTS.md");
      proj("settings", path.join(".kiro", "settings", "cli.json"));
      proj("mcp", path.join(".kiro", "settings", "mcp.json"));
      proj("rule", path.join(".kiro", "steering"), MD);
      proj("agent", path.join(".kiro", "agents"), { ext: ".json" });
      proj("skill", path.join(".kiro", "skills"), SKILL);
      break;
    }
    case "goose": {
      const dir = env.GOOSE_PATH_ROOT ? path.join(env.GOOSE_PATH_ROOT, "config") : path.join(xdg, "goose");
      user("settings", path.join(dir, "config.yaml"));
      const hints = (env.CONTEXT_FILE_NAMES ? parseNames(env.CONTEXT_FILE_NAMES) : [".goosehints", "AGENTS.md"]).filter(validName);
      for (const h of hints) user("instructions", path.join(dir, h));
      for (const h of hints) proj("instructions", h);
      sharedSkills();
      break;
    }
    default:
      proj("instructions", "AGENTS.md");
  }
  return out;
}

/** Folders above `cwd` up to its repository root (outermost first); none outside a repository. */
function ancestorsToRoot(cwd: string | undefined): string[] {
  if (!cwd) return [];
  const chain: string[] = [];
  let dir = cwd;
  for (let i = 0; i < 128; i++) {
    if (fs.existsSync(path.join(dir, ".git"))) return chain.reverse();
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
    chain.push(dir);
  }
  return [];
}

/** CONTEXT_FILE_NAMES is a JSON array or a comma-separated list. */
function parseNames(v: string): string[] {
  try {
    const a = JSON.parse(v);
    if (Array.isArray(a)) return a.map(String);
  } catch {
    /* plain list */
  }
  return v.split(",").map((x) => x.trim()).filter(Boolean);
}

/** A name usable as one path component on every OS (no separators, devices, hidden or alias forms). */
export function validName(name: string): boolean {
  if (!name || name.length > 128 || name === "." || name === "..") return false;
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) return false;
  if (/[. ]$/.test(name)) return false;
  return !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(name);
}

function exists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Items inside a folder spec: a stable, sorted, bounded page. */
async function children(spec: Spec): Promise<{ name: string; path: string }[]> {
  const ents = await fsp.readdir(spec.path, { withFileTypes: true }).catch(() => []);
  const out: { name: string; path: string }[] = [];
  for (const e of ents) {
    if (e.name.startsWith(".")) continue;
    if (spec.folder!.ext === "SKILL.md") {
      const file = path.join(spec.path, e.name, "SKILL.md");
      if ((e.isDirectory() || e.isSymbolicLink()) && exists(file)) out.push({ name: e.name, path: file });
    } else if ((e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith(spec.folder!.ext)) {
      out.push({ name: e.name.slice(0, -spec.folder!.ext.length), path: path.join(spec.path, e.name) });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_CHILDREN);
}

/** Every harness file and folder for the given agents. A path shared by several agents is listed once per scope. */
export async function listHarness(agents: { profile: AgentProfile; env: Record<string, string | undefined> }[], cwd: string | undefined): Promise<HarnessEntry[]> {
  const byPath = new Map<string, HarnessEntry>();
  const add = (e: Omit<HarnessEntry, "agentIds">, agentId: string) => {
    // Keyed by scope too: a file that is both a user and a project file (project = home) is listed in both.
    const key = `${e.scope}\n${e.path}`;
    const have = byPath.get(key);
    if (have) {
      if (!have.agentIds.includes(agentId)) have.agentIds.push(agentId);
      return;
    }
    byPath.set(key, { ...e, agentIds: [agentId] });
  };
  for (const { profile, env } of agents) {
    for (const spec of harnessSpecs(profile, env, cwd)) {
      if (!spec.folder) {
        // Project files show their path from the folder (".claude/settings.json", "../AGENTS.md").
        const name = spec.scope === "project" && cwd ? path.relative(cwd, spec.path).split(path.sep).join("/") : path.basename(spec.path);
        add({ kind: spec.kind, scope: spec.scope, path: spec.path, exists: exists(spec.path), format: formatOf(spec.path), name }, profile.id);
        continue;
      }
      add({ kind: spec.kind, scope: spec.scope, path: spec.path, exists: fs.existsSync(spec.path), format: "text", name: path.basename(spec.path), folder: spec.folder.ext }, profile.id);
      for (const c of await children(spec)) {
        add({ kind: spec.kind, scope: spec.scope, path: c.path, exists: true, format: formatOf(c.path), name: c.name, parent: spec.path }, profile.id);
      }
    }
  }
  return [...byPath.values()];
}

/** Where a new item named `name` goes inside a folder; the name must be a plain, visible file name. */
export function newItemPath(folder: string, ext: string, name: string): string {
  const clean = name.trim();
  if (!validName(clean) || clean.startsWith(".")) throw new Error("Invalid name");
  return ext === "SKILL.md" ? path.join(folder, clean, "SKILL.md") : path.join(folder, `${clean}${ext}`);
}

/** A starting point for a new item, in the format the CLI expects. */
export function template(kind: HarnessKind, ext: string, name: string): string {
  if (kind === "skill") return `---\nname: ${name}\ndescription: \n---\n\n`;
  if (ext === ".toml") return kind === "agent" ? `name = "${name}"\ndescription = ""\ndeveloper_instructions = """\n\n"""\n` : `description = ""\nprompt = """\n\n"""\n`;
  if (ext === ".json") return "{\n}\n";
  if (kind === "agent" || kind === "style") return `---\nname: ${name}\ndescription: \n---\n\n`;
  if (ext === ".mdc") return `---\ndescription: \nalwaysApply: false\n---\n\n`;
  return "";
}

/** Same path: spelled the same, or (on a case-insensitive volume) the same existing file. */
function same(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const x = fs.statSync(a);
    const y = fs.statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

export interface HarnessTarget {
  spec: Spec;
  path: string;
  /** For a skill: its folder, removed as a whole on delete. */
  itemDir?: string;
}

/**
 * Authorise a path against the harness map itself (not the bounded listing): a listed file, or a
 * correctly named item directly inside a listed folder. Links inside the user's own harness folders
 * are followed, as the CLIs follow them.
 */
export function resolveTarget(specs: Spec[], p: string): HarnessTarget | null {
  if (typeof p !== "string" || !path.isAbsolute(p) || p.includes("\0")) return null;
  const target = path.resolve(p);
  for (const spec of specs) {
    if (!spec.folder) {
      if (same(target, spec.path)) return { spec, path: spec.path };
      continue;
    }
    if (spec.folder.ext === "SKILL.md") {
      if (path.basename(target) !== "SKILL.md") continue;
      const dir = path.dirname(target);
      if (same(path.dirname(dir), spec.path) && validName(path.basename(dir))) return { spec, path: target, itemDir: dir };
    } else if (same(path.dirname(target), spec.path)) {
      const base = path.basename(target);
      if (base.toLowerCase().endsWith(spec.folder.ext) && base.length > spec.folder.ext.length && validName(base)) return { spec, path: target };
    }
  }
  return null;
}

export function resolveFolder(specs: Spec[], p: string): Spec | null {
  if (typeof p !== "string" || !path.isAbsolute(p)) return null;
  const target = path.resolve(p);
  return specs.find((s) => s.folder && same(s.path, target)) ?? null;
}

/**
 * A revision names one file's exact bytes: its identity (device + inode, which survive the rename or
 * link that publishes a save) and a digest of its content. Two files with equal bytes still differ.
 */
const revFor = (st: fs.BigIntStats, bytes: Buffer | string) => `${st.dev}:${st.ino}:${st.birthtimeNs}:${createHash("sha256").update(bytes).digest("base64url")}`;

/** The file's bytes and revision, read through one handle that never blocks on a FIFO or device. */
async function snapshot(p: string): Promise<{ bytes: Buffer; rev: string } | null> {
  let fh: fsp.FileHandle;
  try {
    if (!(await fsp.stat(p)).isFile()) throw new Error("Not a regular file");
    fh = await fsp.open(p, process.platform === "win32" ? "r" : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) throw new Error("Not a regular file");
    const bytes = await fh.readFile();
    return { bytes, rev: revFor(st, bytes) };
  } finally {
    await fh.close();
  }
}

async function revOf(p: string): Promise<string> {
  return (await snapshot(p))?.rev ?? "absent";
}

export class ConflictError extends Error {
  code = "conflict";
}

/**
 * The file a write really lands in: a link's target (so a dotfiles link stays a link), else the path
 * under its folder's real location. One file has one such identity, whatever links lead to it.
 */
async function realTarget(p: string): Promise<string> {
  // The nearest existing ancestor, resolved, plus whatever is still missing below it: the same
  // answer before and after the missing folders are created.
  const missing: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(await fsp.realpath(cur), ...missing.reverse());
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw e;
      const up = path.dirname(cur);
      if (up === cur) return p;
      missing.push(path.basename(cur));
      cur = up;
    }
  }
}

/** Somnio's own mutations of one file run one at a time (keyed by the file they really touch). */
const locks = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => locks.get(key) === tail && locks.delete(key));
  return run;
}

async function check(p: string, expected: string): Promise<void> {
  if ((await revOf(p)) !== expected) throw new ConflictError("Changed on disk");
}

/** Content and the revision of exactly those bytes. */
export async function readHarness(p: string): Promise<{ content: string; exists: boolean; rev: string }> {
  const snap = await snapshot(p);
  return snap ? { content: snap.bytes.toString("utf8"), exists: true, rev: snap.rev } : { content: "", exists: false, rev: "absent" };
}

/**
 * A unique temp file next to `p`, created exclusively, removed if anything fails. `fn` gets the
 * creation handle, still open, so the staged inode can be inspected whatever its final mode.
 */
async function withTemp<T>(p: string, content: string, mode: number | undefined, fn: (tmp: string, fh: fsp.FileHandle) => Promise<T>): Promise<T> {
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.${randomUUID()}.tmp`);
  try {
    // New files get the same default a CLI creating them would (0666 less the umask).
    const fh = await fsp.open(tmp, "wx", mode ?? 0o666);
    try {
      await fh.writeFile(content, "utf8");
      if (mode !== undefined && process.platform !== "win32") await fh.chmod(mode);
      // Deferred write errors surface here, before anything is published; once `fn` has published,
      // closing the handle can no longer turn a committed save into a reported failure.
      await fh.datasync();
      const result = await fn(tmp, fh);
      await fh.close().catch(() => undefined);
      return result;
    } catch (e) {
      await fh.close().catch(() => undefined);
      throw e;
    }
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Atomic write (temp file + rename) of the file the path really names, creating parent folders and
 * keeping its mode. Refused when the file changed since `expected` was read ("absent" for a new
 * file). Returns the revision of the bytes written.
 */
export async function writeHarness(p: string, content: string, expected: string): Promise<string> {
  const real = await realTarget(p);
  return serialized(real, async () => {
    const fresh = async () => {
      // The link may have been pointed elsewhere meanwhile: then this is not the file the user saw.
      if ((await realTarget(p)) !== real) throw new ConflictError("Changed on disk");
      await check(real, expected);
    };
    await fresh();
    await fsp.mkdir(path.dirname(real), { recursive: true });
    const mode = await fsp.stat(real).then((st) => st.mode & 0o7777, () => undefined);
    return withTemp(real, content, mode, async (tmp, fh) => {
      // Re-checked right before publishing. A new file is published exclusively, so one that
      // appeared meanwhile is never replaced. (For an existing file a writer landing between this
      // check and the rename can still be overwritten: no portable conditional rename exists.)
      await fresh();
      if (expected === "absent") {
        await fsp.link(tmp, real).catch((e) => {
          throw e?.code === "EEXIST" ? new ConflictError("Changed on disk") : e;
        });
        // The save is committed: the temp name is tidied (retried once) before the revision is
        // sampled, and a name that still lingers is never reported as a failure.
        await fsp.rm(tmp, { force: true }).catch(() => fsp.rm(tmp, { force: true })).catch(() => undefined);
      } else await fsp.rename(tmp, real);
      // Read from the staged inode after publication and cleanup, since both can change ctime
      // (which stands in for birth time where statx is unavailable).
      return revFor(await fh.stat({ bigint: true }), content);
    });
  });
}

/** Create a new item without ever replacing an existing one; a failed attempt leaves nothing behind. */
export async function createHarness(p: string, content: string, itemDir?: string): Promise<void> {
  return serialized(await realTarget(p), async () => {
    await fsp.mkdir(path.dirname(itemDir ?? p), { recursive: true });
    if (itemDir) {
      await fsp.mkdir(itemDir).catch((e) => {
        throw e?.code === "EEXIST" ? new Error("Already exists") : e;
      });
    }
    try {
      await withTemp(p, content, undefined, (tmp) =>
        fsp.link(tmp, p).catch((e) => {
          throw e?.code === "EEXIST" ? new Error("Already exists") : e;
        })
      );
    } catch (e) {
      if (itemDir) await fsp.rmdir(itemDir).catch(() => undefined);
      throw e;
    }
  });
}

/**
 * Remove an item file if it is still the version the caller saw. A skill loses only its SKILL.md;
 * its folder goes too only when nothing else is left in it.
 */
export async function deleteHarness(t: HarnessTarget, expected: string): Promise<void> {
  const real = await realTarget(t.path);
  return serialized(real, async () => {
    await check(real, expected);
    await fsp.rm(t.path, { force: true });
    // A linked skill folder is the user's own: only an empty real folder is tidied away.
    if (t.itemDir && !(await fsp.lstat(t.itemDir).then((st) => st.isSymbolicLink(), () => true))) {
      await fsp.rmdir(t.itemDir).catch((e) => {
        if (!["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR"].includes(e?.code)) throw e;
      });
    }
  });
}
