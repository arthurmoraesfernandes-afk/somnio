import crossSpawnModule, { spawn as crossSpawn } from "cross-spawn";
import { execFile, execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { spawnOnThread, ThreadChild } from "./thread-spawn.js";

/** Layer env maps: process env, then global, then agent, then session. Empty string unsets. */
export function buildEnv(...layers: (Record<string, string> | undefined)[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") out[k] = v;
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) {
      if (!k) continue;
      if (v === "") delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

/** Find an executable the way a shell would. Returns null when not found. */
export function resolveCommand(command: string, env: Record<string, string | undefined> = process.env): string | null {
  if (!command) return null;
  if (command.includes("/") || command.includes("\\")) return lookupCommand(command, env);
  // A PATH walk is dozens of stat calls per folder on Windows (every PATHEXT), and probes, pickers and
  // settings pages ask for every agent at once: answers are kept briefly, a found file re-checked.
  const key = `${command}\0${env.PATH ?? env.Path ?? ""}\0${env.PATHEXT ?? ""}`;
  const now = Date.now();
  const hit = resolveMemo.get(key);
  if (hit && now - hit.at < (hit.value ? 60_000 : 5_000) && (!hit.value || isFile(hit.value))) return hit.value;
  const value = lookupCommand(command, env);
  if (resolveMemo.size > 500) resolveMemo.clear();
  resolveMemo.set(key, { at: now, value });
  return value;
}

const resolveMemo = new Map<string, { at: number; value: string | null }>();

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function lookupCommand(command: string, env: Record<string, string | undefined>): string | null {
  const isWin = process.platform === "win32";
  // Windows file names ignore case: each extension is tried once.
  const exts = isWin ? [...new Set((env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase()))] : [""];
  // A bare name tries PATHEXT first, as cmd.exe does: npm puts an extensionless sh script beside each .cmd shim.
  const candidates = (base: string) => (isWin && path.extname(base) === "" ? [...exts.map((e) => base + e), base] : [base]);
  if (command.includes("/") || command.includes("\\")) {
    for (const c of candidates(path.resolve(command))) if (isFile(c)) return c;
    return null;
  }
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const c of candidates(path.join(dir, command))) if (isFile(c)) return c;
  }
  return null;
}

export interface SpawnOptions {
  cwd: string;
  env: Record<string, string>;
}

const POSIX = process.platform !== "win32";

/** Process groups Somnio owns (POSIX). Killed when the server process exits so no agent outlives it. */
/** Owned groups by pgid; the record identity (the leader) tells a reused pid apart. */
const ownedGroups = new Map<number, ChildProcess>();
const escalations = new Map<number, NodeJS.Timeout>();
let exitHookInstalled = false;
function own(child: ChildProcess, reapOnExit: boolean): void {
  if (!POSIX || !child.pid) return;
  const pid = child.pid;
  ownedGroups.set(pid, child);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", () => {
      for (const g of ownedGroups.keys()) signalGroup(g, "SIGKILL");
    });
  }
  // An agent's leftovers die with it. Terminal groups stay owned until released, like a shell job.
  if (reapOnExit) child.once("exit", () => killTree(child));
}

function signalGroup(pgid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn an agent CLI with piped stdio. cross-spawn handles Windows .cmd shims and quoting.
 * On POSIX the child leads its own process group so teardown reaches every descendant.
 */
/**
 * On Windows a native program (an .exe, as cross-spawn resolves it) is started from a worker thread
 * (see thread-spawn.ts); a batch shim goes through cmd.exe, which starts in a few milliseconds and
 * pays the CLI's own start-up there. Returns undefined when the normal spawn should be used.
 */
function spawnNativeQuietly(command: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> }): { child: ChildProcess } | { command: string } {
  if (POSIX) return { command };
  // A bare name is looked up once (memoized): cross-spawn's own lookup walks PATH x PATHEXT on
  // every start, ~170 ms on a long PATH. One that isn't there fails on the worker (ENOENT).
  if (!command.includes("/") && !command.includes("\\")) {
    const env = opts.env ?? process.env;
    // Like cross-spawn, the child's own folder comes before PATH.
    const found = (opts.cwd && resolveCommand(command, { ...env, PATH: opts.cwd, Path: undefined })) || resolveCommand(command, env);
    if (!found) return { child: spawnOnThread(command, args, opts) as unknown as ChildProcess };
    command = found;
  }
  // Resolved as cross-spawn would for this child: its own PATH and folder (a shebang file puts its
  // script in front of the arguments).
  const parsed = (crossSpawnModule as unknown as { _parse: (c: string, a: string[], o: object) => { file?: string; args: string[]; options: { windowsVerbatimArguments?: boolean } } })._parse(command, args, { cwd: opts.cwd, env: opts.env });
  if (!parsed.file || !/\.exe$/i.test(parsed.file) || parsed.options.windowsVerbatimArguments) return { command };
  return { child: spawnOnThread(parsed.file, parsed.args, opts) as unknown as ChildProcess };
}

/** A piped child for one-shot CLI runs (helper models, memory): started off the window's thread on Windows. */
export function spawnPiped(command: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> }): ChildProcessWithoutNullStreams {
  const quiet = spawnNativeQuietly(command, args, opts);
  if ("child" in quiet) return quiet.child as ChildProcessWithoutNullStreams;
  return crossSpawn(quiet.command, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

export function spawnAgent(command: string, args: string[], opts: SpawnOptions): ChildProcess {
  const quiet = spawnNativeQuietly(command, args, { cwd: opts.cwd, env: opts.env });
  if ("child" in quiet) return quiet.child;
  const child = crossSpawn(quiet.command, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: POSIX,
  });
  own(child, true);
  return child;
}

/** Spawn an arbitrary command (ACP terminals) in its own process group on POSIX. */
export function spawnOwned(command: string, args: string[], opts: SpawnOptions & { shell?: boolean }): ChildProcess {
  const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, shell: opts.shell, windowsHide: true, detached: POSIX, stdio: ["pipe", "pipe", "pipe"] });
  own(child, false);
  return child;
}

export interface QuietResult {
  err: { message: string; code?: unknown } | null;
  stdout: string;
  stderr: string;
}

// A worker that runs one execFile and posts its outcome back (CommonJS: eval workers are scripts).
const EXEC_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { execFile } = require("node:child_process");
const { file, args, opts } = workerData;
execFile(file, args, { ...opts, windowsHide: true }, (err, stdout, stderr) =>
  parentPort.postMessage({ err: err ? { message: String(err.message), code: err.code } : null, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
`;

/**
 * execFile for short probes. On Windows, starting a large native CLI (claude.exe, grok.exe) holds the
 * calling thread for up to a second while the image is loaded and scanned, and the desktop app's window
 * shares this thread: there the start happens on a worker thread instead.
 */
export function execQuiet(file: string, args: string[], opts: { env: Record<string, string>; timeout: number; shell?: boolean }, offThread = process.platform === "win32"): Promise<QuietResult> {
  const options = { ...opts, maxBuffer: 4 * 1024 * 1024 };
  if (!offThread || options.shell) {
    return new Promise((resolve) => execFile(file, args, { ...options, windowsHide: true }, (err, stdout, stderr) => resolve({ err: err ? { message: err.message, code: (err as { code?: unknown }).code } : null, stdout: `${stdout}`, stderr: `${stderr}` })));
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: QuietResult) => {
      if (done) return;
      done = true;
      resolve(r);
      void worker.terminate();
    };
    const worker = new Worker(EXEC_WORKER, { eval: true, workerData: { file, args, opts: options } });
    worker.once("message", (r: QuietResult) => finish(r));
    worker.once("error", (e) => finish({ err: { message: e.message }, stdout: "", stderr: "" }));
    worker.once("exit", () => finish({ err: { message: "probe ended" }, stdout: "", stderr: "" }));
  });
}

/** Versions by file identity (the program and any script it is given), for ten minutes at most: shims don't change when the tool behind them does. */
const versions = new Map<string, { at: number; version: string }>();

/** Run `command --version` (or other args) and return the first line of output. */
export async function probeVersion(command: string, env: Record<string, string>, args = ["--version"]): Promise<string> {
  const resolved = resolveCommand(command, env) ?? command;
  let id: string | undefined;
  try {
    const st = await fs.promises.stat(resolved);
    const parts = [resolved, String(st.mtimeMs), String(st.size)];
    for (const a of args) {
      const f = path.isAbsolute(a) ? await fs.promises.stat(a).catch(() => null) : null;
      parts.push(f ? `${a}:${f.mtimeMs}:${f.size}` : a);
    }
    id = parts.join("\0");
  } catch {
    /* not a file we can identify: always asked */
  }
  const known = id ? versions.get(id) : undefined;
  if (known && Date.now() - known.at < 600_000) return known.version;
  const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
  const { err, stdout, stderr } = await execQuiet(resolved, args, { env, timeout: 15000, shell: useShell });
  const text = stdout.trim() || stderr.trim();
  if (err && !text) throw Object.assign(new Error(err.message), { code: err.code });
  const version = text.split(/\r?\n/)[0] ?? "";
  if (id && !err) versions.set(id, { at: Date.now(), version });
  return version;
}

/**
 * Terminate a child and everything it started. On POSIX the whole process group is signalled,
 * even when the leader has already exited, then SIGKILLed if anything is left after 3s.
 */
export function killTree(child: ChildProcess | undefined): void {
  // A child started from a worker thread that hasn't reported its pid yet is stopped there.
  if (child instanceof ThreadChild && !child.pid) {
    // Once it reports its pid, whatever it started meanwhile goes too.
    child.once("spawn", () => killTree(child as unknown as ChildProcess));
    child.kill();
    return;
  }
  // Its tree is ended from its own thread, which still holds the program while it runs (see ThreadChild.killTree).
  if (child instanceof ThreadChild) {
    child.killTree();
    return;
  }
  if (!child?.pid) return;
  const pid = child.pid;
  if (!POSIX) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // Synchronously: until this thread's loop sees the exit, the child's handle stays open, so its pid
    // can't be freed and handed to another process (a test worker, a program of the user's) before
    // taskkill looks it up. An async taskkill started here could end that other process's tree.
    try {
      execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 15000 });
    } catch {
      /* already gone */
    }
    return;
  }
  if (ownedGroups.get(pid) !== child) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    return;
  }
  if (escalations.has(pid)) return; // already being torn down
  if (!signalGroup(pid, "SIGTERM")) {
    ownedGroups.delete(pid); // group already gone
    return;
  }
  // One escalation per group; it fires only while this same group is still owned and alive.
  const t = setTimeout(() => {
    escalations.delete(pid);
    if (ownedGroups.get(pid) !== child) return;
    ownedGroups.delete(pid);
    if (signalGroup(pid, 0)) signalGroup(pid, "SIGKILL");
  }, 3000);
  t.unref();
  escalations.set(pid, t);
}
