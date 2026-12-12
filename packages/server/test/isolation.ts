/**
 * Test isolation (vitest setupFiles): tests drive the fake agents in ./fixtures, never a real CLI.
 *
 * 1. Discovery: every PATH folder that holds a built-in agent's command (claude, codex, gemini, ...) is
 *    replaced by a shadow folder with everything else in it (node, npm, git stay), so no built-in agent
 *    resolves and nothing treats a real CLI as installed.
 * 2. Guard: starting a real agent CLI (a built-in command, or a file of the package behind it, or the
 *    Agent SDK's bundled Claude Code) through child_process, a worker or a pty is refused, and the test
 *    that tried fails. Fakes in ./fixtures or the temp folder are fine.
 *
 * Opting in: SOMNIO_TEST_REAL_AGENTS=1 for a whole run, or allowRealAgents() at the top of a test file.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import workerThreads from "node:worker_threads";

import { afterEach } from "vitest";

import { BUILTIN_AGENTS } from "../src/defaults.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, "fixtures");
const isWin = process.platform === "win32";

interface IsolationState {
  allowed: boolean;
  originalPath?: string;
  violations: string[];
}
const KEY = Symbol.for("somnio.test.isolation");
const g = globalThis as unknown as Record<symbol, IsolationState | undefined>;
const state: IsolationState = (g[KEY] ??= { allowed: process.env.SOMNIO_TEST_REAL_AGENTS === "1", violations: [] });

/** Opt a test file into real agent CLIs: restores PATH and turns the guard off. */
export function allowRealAgents(): void {
  state.allowed = true;
  if (state.originalPath !== undefined) setPath(state.originalPath);
}

/** What the guard refused so far (cleared after each test). */
export function isolationViolations(): string[] {
  return [...state.violations];
}

/** Clears what the guard refused, for a test that checks the guard itself. */
export function takeViolations(): string[] {
  return state.violations.splice(0);
}

const pathKey = (): string => (isWin ? (Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "Path") : "PATH");
function setPath(value: string): void {
  process.env[pathKey()] = value;
}

/** Built-in agents' commands, without extension, lower-case. */
const names = new Set(BUILTIN_AGENTS.map((a) => a.command.toLowerCase()));
const exts = isWin ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase()) : [];
const stem = (file: string): string => {
  const base = path.basename(file).toLowerCase();
  const ext = path.extname(base);
  return ext && (exts.includes(ext) || [".exe", ".cmd", ".bat", ".ps1", ".js", ".mjs", ".cjs"].includes(ext)) ? base.slice(0, -ext.length) : base;
};
const isAgentEntry = (entry: string): boolean => names.has(stem(entry));

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Files and package folders behind the real CLIs on this machine (found before PATH is shadowed). */
const blockedFiles = new Set<string>();
const blockedDirs: string[] = [];

function packageRoot(file: string): string | undefined {
  // An npm-installed CLI: the folder right under node_modules (or node_modules/@scope).
  const parts = file.split(/[\\/]/);
  const i = parts.lastIndexOf("node_modules");
  if (i < 0 || i + 1 >= parts.length) return undefined;
  const n = parts[i + 1].startsWith("@") ? i + 3 : i + 2;
  return parts.slice(0, n).join(path.sep);
}

function shadowPath(): void {
  const original = process.env[pathKey()] ?? "";
  state.originalPath = original;
  const tmp = path.join(os.tmpdir(), `somnio-test-path-${process.pid}`);
  let shadowed = 0;
  const dirs = original.split(path.delimiter).map((dir, i) => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return dir;
    }
    const agents = entries.filter(isAgentEntry);
    if (!agents.length) return dir;
    for (const a of agents) {
      const file = real(path.join(dir, a));
      blockedFiles.add(file);
      const root = packageRoot(file);
      if (root) blockedDirs.push(root + path.sep);
    }
    const shadow = path.join(tmp, String(i));
    fs.mkdirSync(shadow, { recursive: true });
    for (const e of entries) {
      if (isAgentEntry(e)) continue;
      const from = path.join(dir, e);
      const to = path.join(shadow, e);
      try {
        fs.symlinkSync(from, to);
      } catch {
        try {
          fs.linkSync(from, to);
        } catch {
          /* a folder or a file we can't link: left out */
        }
      }
    }
    shadowed++;
    return shadow;
  });
  if (shadowed) {
    setPath(dirs.join(path.delimiter));
    process.once("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
  }
}

// Claude Code bundled with the Agent SDK (what the claude driver runs when no claude is found).
const SDK_CLI = /[\\/]node_modules[\\/]@anthropic-ai[\\/]claude-(agent-sdk|code)[^\\/]*[\\/]/i;
const tmpRoot = real(os.tmpdir()) + path.sep;
const fakeRoots = [real(fixturesDir) + path.sep, tmpRoot, path.resolve(os.tmpdir()) + path.sep];

/** Why starting this file (with these arguments) would reach a real agent CLI, or undefined. */
export function realAgent(file: string, args: readonly string[] = []): string | undefined {
  const check = (f: string): string | undefined => {
    if (!f) return undefined;
    const abs = f.includes("/") || f.includes("\\") ? real(f) : f;
    if (fakeRoots.some((r) => abs.startsWith(r))) return undefined;
    if (blockedFiles.has(abs) || blockedDirs.some((d) => abs.startsWith(d)) || SDK_CLI.test(abs)) return abs;
    if (isAgentEntry(path.basename(abs))) return abs;
    return undefined;
  };
  const hit = check(file);
  if (hit) return hit;
  // A script run by node (or a shell's first word).
  const script = args.find((a) => !a.startsWith("-"));
  const base = stem(file);
  if (script && (base === "node" || file === process.execPath)) return check(script);
  if (script && ["sh", "bash", "zsh", "cmd", "pwsh", "powershell"].includes(base)) return check(script.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, "") ?? "");
  return undefined;
}

function refuse(file: string, args: readonly string[]): void {
  if (state.allowed) return;
  const hit = realAgent(file, args);
  if (!hit) return;
  const msg = `test isolation: refused to start a real agent CLI (${hit}). Use the fakes in packages/server/test/fixtures, or call allowRealAgents().`;
  state.violations.push(msg);
  throw new Error(msg);
}

const shellWords = (command: string): [string, string[]] => {
  const words = command.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
  return [words[0] ?? "", words.slice(1)];
};

function guard(): void {
  const cp = childProcess as unknown as Record<string, (...a: any[]) => unknown>;
  const wrap = (name: string, pick: (a: any[]) => [string, string[]]) => {
    const orig = cp[name];
    cp[name] = function (this: unknown, ...a: any[]) {
      const [file, args] = pick(a);
      const shell = a.find((x) => x && typeof x === "object" && !Array.isArray(x))?.shell;
      // With shell: true the command is a command line.
      if (shell && typeof file === "string" && !args.length) refuse(...shellWords(file));
      else refuse(file, args);
      return orig.apply(this, a);
    };
  };
  const fileArgs = (a: any[]): [string, string[]] => [String(a[0] ?? ""), Array.isArray(a[1]) ? a[1].map(String) : []];
  for (const n of ["spawn", "spawnSync", "execFile", "execFileSync"]) wrap(n, fileArgs);
  wrap("fork", (a) => [process.execPath, [String(a[0] ?? "")]]);
  for (const n of ["exec", "execSync"]) wrap(n, (a) => shellWords(String(a[0] ?? "")));
  syncBuiltinESMExports();

  // Windows probes start their child on a worker (execQuiet, spawnOnThread): check what it is given.
  const W = workerThreads.Worker;
  class GuardedWorker extends W {
    constructor(filename: string | URL, options?: workerThreads.WorkerOptions) {
      const d = options?.workerData as { file?: unknown; command?: unknown; args?: unknown } | undefined;
      const f = typeof d?.file === "string" ? d.file : typeof d?.command === "string" ? d.command : undefined;
      if (f) refuse(f, Array.isArray(d?.args) ? d.args.map(String) : []);
      super(filename, options);
    }
  }
  (workerThreads as unknown as { Worker: typeof W }).Worker = GuardedWorker;
  syncBuiltinESMExports();

  // Terminals run programs through a pty.
  try {
    const pty = createRequire(import.meta.url)("@lydell/node-pty") as { spawn: (file: string, args: string[] | string, o: unknown) => unknown };
    const orig = pty.spawn;
    pty.spawn = (file, args, o) => {
      refuse(file, Array.isArray(args) ? args : shellWords(args)[1]);
      return orig(file, args, o);
    };
  } catch {
    /* no pty on this platform */
  }
}

const GUARDED = Symbol.for("somnio.test.isolation.guarded");
const gg = globalThis as unknown as Record<symbol, boolean | undefined>;
if (!gg[GUARDED]) {
  gg[GUARDED] = true;
  if (!state.allowed) shadowPath();
  guard();
}

afterEach(() => {
  const v = state.violations.splice(0);
  if (v.length && !state.allowed) throw new Error([...new Set(v)].join("\n"));
});
