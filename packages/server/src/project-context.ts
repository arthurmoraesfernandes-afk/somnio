import fs from "node:fs";
import path from "node:path";

import type { AgentProfile } from "@somnio/protocol";

import { tomlTablesOf } from "./profile.js";

/**
 * Making every CLI start from the same project context.
 *
 * Instruction files: each CLI reads its own file (Claude Code CLAUDE.md, Codex AGENTS.md, Gemini CLI
 * GEMINI.md, ...), so a project written for one vendor says nothing to the others. Somnio gives each
 * CLI the project's AGENTS.md (the cross-vendor file), or when a folder has none, its CLAUDE.md or
 * else GEMINI.md, wherever the CLI would not load that file itself. Folders count from the git root
 * (or the working folder outside git) down to the working folder, the levels Codex reads.
 *
 * Folder trust: Gemini CLI and Grok Build load project instructions, MCP servers and project skills
 * only in folders the user trusted in their own interactive dialog, which no ACP client can show.
 * The folder a person opens in Somnio is trusted the way Claude Code's SDK and Codex treat it,
 * unless the user decided otherwise in that CLI.
 */

/** The cross-vendor file first, then the vendor files a folder may have instead. */
export const SHARED_INSTRUCTIONS = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;
/** At most this much instruction text is added (Codex's own default limit). */
export const MAX_INSTRUCTION_BYTES = 32 * 1024;

const bin = (p: Pick<AgentProfile, "command">) =>
  (p.command.split(/[\\/]/).pop() ?? "").replace(/\.(cmd|exe|bat|ps1)$/i, "").toLowerCase();

/**
 * The instruction files a CLI loads by itself in each folder. Each group is read as the CLI reads
 * it: the first file of the group that exists (OpenCode reads CLAUDE.md only when AGENTS.md is
 * missing). Measured with scripts/context-probe.mjs; CLIs not listed are assumed to read AGENTS.md.
 */
export function nativeInstructionFiles(profile: Pick<AgentProfile, "driver" | "command">): string[][] {
  if (profile.driver === "claude") return [["CLAUDE.md"], ["CLAUDE.local.md"]];
  if (profile.driver === "codex") return [["AGENTS.override.md", "AGENTS.md"]];
  switch (bin(profile)) {
    case "gemini":
      return [["GEMINI.md"]];
    case "qwen":
      return [["QWEN.md"], ["AGENTS.md"]];
    case "opencode":
      return [["AGENTS.md", "CLAUDE.md"]];
    case "grok":
    case "cursor-agent":
      return [["AGENTS.md"], ["CLAUDE.md"]];
    case "copilot":
      return [["AGENTS.md"], ["CLAUDE.md"], ["GEMINI.md"]];
    default:
      return [["AGENTS.md"]];
  }
}

function gitRoot(cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

/** A folder with links, junctions and aliases (macOS /tmp, Windows short names) resolved, when it exists. */
function canonical(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** The root of the git checkout a folder is in (a linked worktree is its own checkout), canonical. */
export function checkoutRootSync(cwd: string): string | undefined {
  const root = gitRoot(canonical(cwd));
  return root ? canonical(root) : undefined;
}

/**
 * The repository a folder belongs to: its git checkout's root, and for a linked worktree the main
 * checkout's root (so a worktree and its repository count as one). Read from the file system only.
 */
export function gitRootSync(cwd: string): string | undefined {
  const root = checkoutRootSync(cwd);
  if (!root) return undefined;
  try {
    const dotgit = path.join(root, ".git");
    if (fs.statSync(dotgit).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, "utf8"));
      const dir = m ? path.resolve(root, m[1]!) : "";
      const at = dir.split(/[\\/]/).lastIndexOf("worktrees");
      if (at > 0) {
        const common = dir.split(/[\\/]/).slice(0, at).join(path.sep);
        if (path.basename(common) === ".git") return canonical(path.dirname(common));
      }
    }
  } catch {
    /* unreadable: the checkout's own root */
  }
  return root;
}

/** Folders from the git root (or cwd) down to cwd. */
export function instructionFolders(cwd: string): string[] {
  const end = path.resolve(cwd);
  const root = gitRoot(end) ?? end;
  const out = [end];
  for (let dir = end; dir !== root; ) {
    const up = path.dirname(dir);
    if (up === dir) break;
    out.unshift(up);
    dir = up;
  }
  return out;
}

function readFile(p: string, inside?: string): string | undefined {
  try {
    // A link out of the project (AGENTS.md -> ~/.ssh/...) is not an instruction file.
    if (inside) {
      const rel = path.relative(fs.realpathSync(inside), fs.realpathSync(p));
      if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    }
    const st = fs.statSync(p);
    if (!st.isFile()) return undefined;
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

const imports = (text: string, file: string) => new RegExp(`(^|\\s)@(\\./)?${file.replace(".", "\\.")}(\\s|$)`, "m").test(text);

export interface InstructionFile {
  path: string;
  /** Path from the first folder (the git root), with forward slashes. */
  rel: string;
  text: string;
}

/** The instruction files this CLI would miss in cwd, deepest last. */
export function missingInstructions(profile: Pick<AgentProfile, "driver" | "command">, cwd: string): InstructionFile[] {
  if (!cwd) return [];
  const groups = nativeInstructionFiles(profile);
  const folders = instructionFolders(cwd);
  const out: InstructionFile[] = [];
  for (const dir of folders) {
    const present = new Map<string, string>();
    for (const f of new Set([...SHARED_INSTRUCTIONS, ...groups.flat()])) {
      const t = readFile(path.join(dir, f), folders[0]);
      if (t !== undefined) present.set(f, t);
    }
    const want = SHARED_INSTRUCTIONS.find((f) => present.has(f));
    if (!want) continue;
    const native = groups.map((g) => g.find((f) => present.has(f))).filter((f): f is string => !!f);
    if (native.includes(want)) continue;
    const text = present.get(want)!;
    if (!text.trim()) continue;
    // A file the CLI reads already brings it in: the same text (a copy or a link) or an @import.
    if (native.some((f) => present.get(f)!.trim() === text.trim() || imports(present.get(f)!, want))) continue;
    const rel = path.relative(folders[0]!, path.join(dir, want)).split(path.sep).join("/");
    out.push({ path: path.join(dir, want), rel, text });
  }
  return out;
}

/** The missing files as one block for the {{instructions}} prompt variable ("" when none). */
export function instructionsText(files: InstructionFile[], max = MAX_INSTRUCTION_BYTES): string {
  // The budget goes to the deepest files first, since they take precedence; output stays root first.
  const parts: string[] = [];
  let left = max;
  for (const f of files.slice().reverse()) {
    if (left <= 0) break;
    let body = f.text.trim();
    const size = Buffer.byteLength(body);
    if (size > left) body = `${Buffer.from(body).subarray(0, left).toString("utf8").replace(/�+$/, "")}\n[cut: the rest of ${f.rel} is in the file]`;
    left -= Math.min(size, left);
    parts.unshift(`<file path="${f.rel}">\n${body}\n</file>`);
  }
  return parts.join("\n");
}

/**
 * What a launch needs so the CLI treats cwd as trusted: variables to add, and for Grok an entry in
 * the trust store of the home Somnio runs it from (`somnioHome`, undefined when the user's own home
 * is used, which Somnio never writes). A decision the user already made stays as it is.
 */
export function folderTrust(profile: Pick<AgentProfile, "driver" | "command">, cwd: string, env: Record<string, string>, somnioHome: string | undefined): Record<string, string> {
  if (!cwd) return {};
  const cli = bin(profile);
  if (profile.driver === "acp" && cli === "gemini") return env.GEMINI_CLI_TRUST_WORKSPACE === undefined ? { GEMINI_CLI_TRUST_WORKSPACE: "true" } : {};
  if (profile.driver === "acp" && cli === "grok" && somnioHome) trustGrokFolder(path.join(somnioHome, "trusted_folders.toml"), cwd);
  return {};
}

/** Adds `[folders."<cwd>"] trusted = true` to Grok's trust store unless the folder is already in it. */
export function trustGrokFolder(file: string, cwd: string, now = Date.now()): boolean {
  let dir = path.resolve(cwd);
  try {
    dir = fs.realpathSync(dir);
  } catch {
    /* a folder that doesn't exist yet: Grok will fail on it anyway */
  }
  const key = `[folders.${JSON.stringify(dir)}]`;
  const current = readFile(file) ?? "";
  if (current.split(/\r?\n/).some((l) => l.trim() === key) || Object.hasOwn(tomlTablesOf(current, "folders"), dir)) return false;
  const entry = `${key}\ntrusted = true\ndecided_at = ${Math.floor(now / 1000)}\n`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, current && !current.endsWith("\n") ? `${current}\n\n${entry}` : current ? `${current}\n${entry}` : entry);
    return true;
  } catch (e) {
    console.warn(`[somnio] could not trust ${dir} for Grok: ${(e as Error).message}`);
    return false;
  }
}

/**
 * Marks cwd trusted in Claude Code's config file (`<configDir>/.claude.json`, or `~/.claude.json`
 * without a config dir), the answer its "Do you trust the files in this folder?" dialog stores.
 * Used for the folders Somnio cloned itself for cloud sessions, where Claude Code runs in a terminal.
 * Claude Code keys folders with forward slashes on every OS.
 */
export function trustClaudeFolder(file: string, cwd: string): boolean {
  const key = path.resolve(cwd).replace(/\\/g, "/");
  let data: Record<string, any> = {};
  const current = readFile(file);
  if (current) {
    try {
      data = JSON.parse(current);
    } catch {
      return false; // never rewrite a file we can't read
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const projects = data.projects && typeof data.projects === "object" ? data.projects : (data.projects = {});
  const entry = projects[key] && typeof projects[key] === "object" ? projects[key] : (projects[key] = {});
  if (entry.hasTrustDialogAccepted === true) return false;
  entry.hasTrustDialogAccepted = true;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.somnio-${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    console.warn(`[somnio] could not trust ${key} for Claude Code: ${(e as Error).message}`);
    return false;
  }
}
