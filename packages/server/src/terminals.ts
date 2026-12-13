import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { TerminalInfo } from "@somnio/protocol";

import { resolveCommand } from "./proc.js";

/** Output kept per terminal so a reopened pane shows what scrolled by while it was hidden. */
const SCROLLBACK = 256 * 1024;

interface Pty {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (d: string) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
}
type PtyModule = { spawn(file: string, args: string[] | string, opts: Record<string, unknown>): Pty };

let ptyModule: Promise<PtyModule | null> | null = null;
function loadPty(): Promise<PtyModule | null> {
  ptyModule ??= import("@lydell/node-pty").then(
    (m) => ((m as any).default ?? m) as PtyModule,
    () => null,
  );
  return ptyModule;
}

/** The user's shell: $SHELL on POSIX; PowerShell 7, then Windows PowerShell, then cmd on Windows. */
export function defaultShell(env: Record<string, string | undefined> = process.env): { file: string; args: string[] } {
  if (process.platform === "win32") {
    for (const c of ["pwsh.exe", "powershell.exe"]) {
      const p = resolveCommand(c, env);
      if (p) return { file: p, args: ["-NoLogo"] };
    }
    return { file: env.COMSPEC || "cmd.exe", args: [] };
  }
  const sh = env.SHELL && fs.existsSync(env.SHELL) ? env.SHELL : fs.existsSync("/bin/zsh") && process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  return { file: sh, args: ["-l"] };
}

/**
 * node-pty's kill() on Windows asks a forked helper for the processes attached to the pseudoconsole,
 * closes the pseudoconsole at once, and only then process.kill()s every pid the helper listed; when the
 * helper takes over 5s to answer it kills the shell's pid instead. By then those processes have ended
 * (closing a pseudoconsole terminates the programs attached to it) and their pids may belong to anything
 * else: an unrelated program of the user's, or a test worker (vitest's "Worker exited unexpectedly with
 * exit code 1" on Windows). Somnio closes the pseudoconsole only, which ends what is attached to it by
 * handle, never by a pid that may be stale.
 */
export function disarmConsoleListKill(pty: Pty): void {
  const agent = (pty as unknown as { _agent?: { _getConsoleProcessList?: () => Promise<number[]> } })._agent;
  if (agent && typeof agent._getConsoleProcessList === "function") agent._getConsoleProcessList = () => Promise.resolve([]);
}

interface Term {
  info: TerminalInfo;
  pty: Pty;
  buffer: string;
}

export class TerminalManager {
  private terms = new Map<string, Term>();
  private seq = 0;
  private pending = new Map<string, string>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(private emit: (event: "terminal.data" | "terminal.exit", data: any) => void) {}

  list(owner?: string): TerminalInfo[] {
    return [...this.terms.values()].map((t) => t.info).filter((i) => owner === undefined || i.owner === owner);
  }

  /** run: a program to start instead of the user's shell (it closes the terminal when it exits). */
  /** tap: also hear the program's output and exit (a driver watching a CLI's own screen). */
  async create(p: { cwd?: string; owner?: string; cols?: number; rows?: number; env: Record<string, string>; run?: { command: string; args: string[] }; tap?: { onData?(d: string): void; onExit?(code: number): void } }): Promise<TerminalInfo> {
    const pty = await loadPty();
    if (!pty) throw new Error("Terminal unavailable on this platform");
    let cwd = p.cwd ? path.resolve(p.cwd) : os.homedir();
    try {
      if (!fs.statSync(cwd).isDirectory()) cwd = os.homedir();
    } catch {
      cwd = os.homedir();
    }
    const shell = p.run ? programOf(p.run.command, p.run.args, p.env) : defaultShell(p.env);
    const id = `t${Date.now().toString(36)}${(++this.seq).toString(36)}`;
    const proc = pty.spawn(shell.file, shell.args, {
      name: "xterm-256color",
      cols: clamp(p.cols, 80),
      rows: clamp(p.rows, 24),
      cwd,
      env: { ...p.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Somnio" },
    });
    disarmConsoleListKill(proc);
    const info: TerminalInfo = { id, owner: p.owner, cwd, shell: p.run ? path.basename(p.run.command) : path.basename(shell.file).replace(/\.exe$/i, ""), pid: proc.pid };
    const term: Term = { info, pty: proc, buffer: "" };
    this.terms.set(id, term);
    const tap = p.tap;
    proc.onData((d) => {
      try {
        tap?.onData?.(d);
      } catch {
        // A listener's failure never stops the terminal.
      }
      term.buffer = (term.buffer + d).slice(-SCROLLBACK);
      this.pending.set(id, (this.pending.get(id) ?? "") + d);
      this.flushTimer ??= setTimeout(() => this.flush(), 16);
    });
    proc.onExit(({ exitCode }) => {
      this.flush();
      this.terms.delete(id);
      this.emit("terminal.exit", { id, code: exitCode });
      try {
        tap?.onExit?.(exitCode);
      } catch {
        // As above.
      }
    });
    return info;
  }

  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const [id, data] of this.pending) this.emit("terminal.data", { id, data });
    this.pending.clear();
  }

  private get(id: string): Term {
    const t = this.terms.get(id);
    if (!t) throw new Error("Terminal closed");
    return t;
  }

  /** What the terminal printed so far (the tail), to repaint a pane that opens on it. */
  attach(id: string): { buffer: string; info: TerminalInfo } {
    const t = this.get(id);
    // Output already in the buffer goes out first, so the client can tell it apart from what follows.
    this.flush();
    return { buffer: t.buffer, info: t.info };
  }

  write(id: string, data: string): void {
    this.get(id).pty.write(String(data ?? ""));
  }

  resize(id: string, cols: number, rows: number): void {
    try {
      this.get(id).pty.resize(clamp(cols, 80), clamp(rows, 24));
    } catch {
      // A pty that exited between the client's resize and this call.
    }
  }

  close(id: string): void {
    const t = this.terms.get(id);
    if (!t) return;
    try {
      t.pty.kill();
    } catch {
      if (this.terms.delete(id)) this.emit("terminal.exit", { id, code: -1 });
    }
  }

  shutdown(): void {
    for (const id of [...this.terms.keys()]) this.close(id);
  }
}

/**
 * A program for the pty: resolved on PATH. Windows .cmd/.bat shims run through cmd.exe, as one
 * command line escaped the way cross-spawn escapes batch files, so free text (a prompt) stays one
 * argument and can't run anything; cmd.exe can't carry line breaks in an argument, so they become spaces.
 */
export function programOf(command: string, args: string[], env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): { file: string; args: string[] | string } {
  const resolved = resolveCommand(command, env);
  if (!resolved) throw new Error(`${command} not found on PATH`);
  if (platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) return { file: env.COMSPEC || "cmd.exe", args: batchCommandLine(resolved, args) };
  return { file: resolved, args };
}

/** %VAR% expands even inside quotes: %cd:~,% (an empty substring) breaks the name up. */
const escapePercent = (a: string): string => a.replace(/%/g, "%%cd:~,%");

/** Quote for the Microsoft C runtime rules, with a quote inside written as "" (balanced for cmd.exe). */
function quoteBatch(arg: string): string {
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
      continue;
    }
    out += ch === '"' ? "\\".repeat(backslashes * 2) + '""' : "\\".repeat(backslashes) + ch;
    backslashes = 0;
  }
  return `${out}${"\\".repeat(backslashes * 2)}"`;
}

/** cmd.exe's arguments for running a batch file with these arguments taken literally. */
export function batchCommandLine(file: string, args: string[]): string {
  const flat = (a: string) => a.replace(/\r?\n|\r/g, " ");
  const line = [`"${escapePercent(flat(file))}"`, ...args.map((a) => escapePercent(quoteBatch(flat(a))))].join(" ");
  return `/d /e:on /v:off /s /c "${line}"`;
}

function clamp(n: unknown, fallback: number): number {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v > 1 ? Math.min(v, 1000) : fallback;
}
