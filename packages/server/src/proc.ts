import { spawn as crossSpawn } from "cross-spawn";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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
  const candidates = (base: string) => (isWin && path.extname(base) === "" ? [base, ...exts.map((e) => base + e)] : [base]);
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
export function spawnAgent(command: string, args: string[], opts: SpawnOptions): ChildProcess {
  const child = crossSpawn(command, args, {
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

/** Run `command --version` (or other args) and return the first line of output. */
export function probeVersion(command: string, env: Record<string, string>, args = ["--version"]): Promise<string> {
  return new Promise((resolve, reject) => {
    const resolved = resolveCommand(command, env) ?? command;
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
    execFile(resolved, args, { env, timeout: 15000, windowsHide: true, shell: useShell }, (err, stdout, stderr) => {
      const text = `${stdout}`.trim() || `${stderr}`.trim();
      if (err && !text) return reject(err);
      resolve(text.split(/\r?\n/)[0] ?? "");
    });
  });
}

/**
 * Terminate a child and everything it started. On POSIX the whole process group is signalled,
 * even when the leader has already exited, then SIGKILLed if anything is left after 3s.
 */
export function killTree(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  const pid = child.pid;
  if (!POSIX) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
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
