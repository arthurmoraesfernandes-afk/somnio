import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { Worker } from "node:worker_threads";

/**
 * Starting a large native CLI on Windows (claude.exe, grok.exe) holds the calling thread for up to a
 * second while the image is loaded and scanned, and the desktop app's window shares Somnio's thread.
 * spawnOnThread starts the program from a worker thread instead and relays its pipes, behind the same
 * surface a ChildProcess offers (pid, stdin/stdout/stderr, kill, exit/close/error events).
 */

// One worker per child (CommonJS: eval workers are scripts). Messages keep the pipes' order.
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { spawn, execFileSync } = require("node:child_process");
const { file, args, opts } = workerData;
function start() {
  let child;
  try {
    child = spawn(file, args, { ...opts, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (e) {
    parentPort.postMessage({ t: "error", message: String(e && e.message), code: e && e.code });
    parentPort.postMessage({ t: "close", code: null, signal: null });
    return;
  }
  child.on("spawn", () => parentPort.postMessage({ t: "spawn", pid: child.pid }));
  child.on("error", (e) => parentPort.postMessage({ t: "error", message: String(e.message), code: e.code }));
  child.stdout.on("data", (d) => parentPort.postMessage({ t: "out", d }));
  child.stderr.on("data", (d) => parentPort.postMessage({ t: "err", d }));
  child.stdout.on("end", () => parentPort.postMessage({ t: "out-end" }));
  child.stderr.on("end", () => parentPort.postMessage({ t: "err-end" }));
  child.stdin.on("error", () => undefined);
  child.on("exit", (code, signal) => parentPort.postMessage({ t: "exit", code, signal }));
  child.on("close", (code, signal) => parentPort.postMessage({ t: "close", code, signal }));
  parentPort.on("message", (m) => {
    if (m.t === "in") child.stdin.write(Buffer.from(m.d));
    else if (m.t === "end") child.stdin.end();
    else if (m.t === "kill") { try { child.kill(m.signal); } catch {} }
    else if (m.t === "kill-tree") {
      if (child.exitCode !== null || child.signalCode !== null) return;
      // taskkill runs synchronously here: this thread holds the child's handle until its loop sees the
      // exit, so the pid can't be freed and handed to another process (a test worker, say) meanwhile.
      if (process.platform === "win32" && child.pid) {
        try { execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 15000 }); } catch {}
      } else { try { child.kill("SIGTERM"); } catch {} }
    }
  });
}
start();
`;

type Msg =
  | { t: "spawn"; pid: number }
  | { t: "error"; message: string; code?: unknown }
  | { t: "out" | "err"; d: Uint8Array }
  | { t: "out-end" | "err-end" }
  | { t: "exit" | "close"; code: number | null; signal: NodeJS.Signals | null };

export interface ThreadSpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

export class ThreadChild extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly stdin: Writable;
  readonly stdout = new Readable({ read() {} });
  readonly stderr = new Readable({ read() {} });
  private readonly worker: Worker;
  private ended = false;

  constructor(file: string, args: string[], opts: ThreadSpawnOptions = {}) {
    super();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.env ?? process.env)) if (typeof v === "string") env[k] = v;
    this.worker = new Worker(WORKER, { eval: true, workerData: { file, args, opts: { cwd: opts.cwd, env } } });
    this.stdin = new Writable({
      write: (chunk: Buffer | string, enc, cb) => {
        if (!this.ended) this.worker.postMessage({ t: "in", d: typeof chunk === "string" ? Buffer.from(chunk, enc) : chunk });
        cb();
      },
      final: (cb) => {
        if (!this.ended) this.worker.postMessage({ t: "end" });
        cb();
      },
    });
    this.worker.on("message", (m: Msg) => this.receive(m));
    this.worker.on("error", (e) => this.finish(e));
    this.worker.on("exit", () => this.finish(new Error("spawn worker ended")));
    if (opts.signal) {
      if (opts.signal.aborted) queueMicrotask(() => this.kill());
      else opts.signal.addEventListener("abort", () => this.kill(), { once: true });
    }
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.ended || this.exitCode !== null || this.signalCode !== null) return false;
    this.killed = true;
    this.worker.postMessage({ t: "kill", signal });
    return true;
  }

  /**
   * Stop the program and everything it started (taskkill /T on Windows), from the thread that started it.
   * Its exit reaches this thread only after that thread saw it, so a pid taken from here may already
   * belong to another process: killing a tree by pid from here could end an unrelated one.
   */
  killTree(): boolean {
    if (this.ended || this.exitCode !== null || this.signalCode !== null) return false;
    this.killed = true;
    this.worker.postMessage({ t: "kill-tree" });
    return true;
  }

  /** Kept for callers that unref a child's streams or the child itself. */
  unref(): void {
    this.worker.unref();
  }

  ref(): void {
    this.worker.ref();
  }

  private receive(m: Msg): void {
    switch (m.t) {
      case "spawn":
        this.pid = m.pid;
        this.emit("spawn");
        break;
      case "error":
        this.emit("error", Object.assign(new Error(m.message), { code: m.code }));
        break;
      case "out":
        this.stdout.push(Buffer.from(m.d));
        break;
      case "err":
        this.stderr.push(Buffer.from(m.d));
        break;
      case "out-end":
        this.stdout.push(null);
        break;
      case "err-end":
        this.stderr.push(null);
        break;
      case "exit":
        this.exitCode = m.code;
        this.signalCode = m.signal;
        this.emit("exit", m.code, m.signal);
        break;
      case "close":
        this.ended = true;
        this.emit("close", m.code, m.signal);
        void this.worker.terminate();
        break;
    }
  }

  /** The worker went away without a close (it crashed): the child counts as gone. */
  private finish(e: Error): void {
    if (this.ended) return;
    this.ended = true;
    if (this.exitCode === null && this.signalCode === null) {
      this.emit("error", e);
      this.exitCode = -1;
      this.emit("exit", -1, null);
    }
    if (!this.stdout.readableEnded) this.stdout.push(null);
    if (!this.stderr.readableEnded) this.stderr.push(null);
    this.emit("close", this.exitCode, this.signalCode);
  }
}

export function spawnOnThread(file: string, args: string[], opts: ThreadSpawnOptions = {}): ThreadChild {
  return new ThreadChild(file, args, opts);
}
