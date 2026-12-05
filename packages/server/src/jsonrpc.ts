import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";

export interface RpcError extends Error {
  code?: number;
  data?: unknown;
}

type RequestHandler = (method: string, params: any) => Promise<unknown> | unknown;
type NotificationHandler = (method: string, params: any) => void;

/**
 * Newline-delimited JSON-RPC 2.0 peer over a child process's stdio.
 * Used for Codex app-server and every ACP agent. Both sides can send requests.
 */
export class JsonRpcPeer extends EventEmitter {
  private nextId = 1;
  private pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: RpcError) => void; method: string }>();
  private requestHandler: RequestHandler = () => {
    throw Object.assign(new Error("Method not found"), { code: -32601 });
  };
  private notificationHandler: NotificationHandler = () => undefined;
  private closed = false;
  readonly stderrTail: string[] = [];

  constructor(
    private readonly child: ChildProcess,
    private readonly opts: { omitJsonrpcField?: boolean; label?: string } = {}
  ) {
    super();
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => this.onLine(line));
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.emit("stderr", text);
      for (const l of text.split(/\r?\n/)) {
        if (!l.trim()) continue;
        this.stderrTail.push(l);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });
    const onGone = (reason: string) => {
      if (this.closed) return;
      this.closed = true;
      const tail = this.stderrTail.slice(-8).join("\n");
      const err: RpcError = new Error(`${opts.label ?? "agent"} ${reason}${tail ? `\n${tail}` : ""}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.emit("close", err);
    };
    child.on("exit", (code, signal) => onGone(`exited (${signal ?? code})`));
    child.on("error", (e) => onGone(`failed to start: ${e.message}`));
    child.stdin?.on("error", () => undefined);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler;
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  /** Send a request. With timeoutMs, the request rejects once the deadline passes without a reply. */
  request<T = any>(method: string, params?: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`${this.opts.label ?? "agent"} is not running`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const done = <A>(fn: (a: A) => void) => (a: A) => {
        clearTimeout(timer);
        fn(a);
      };
      this.pending.set(id, { resolve: done(resolve as (v: unknown) => void), reject: done(reject), method });
      if (opts.timeoutMs) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new Error(`${this.opts.label ?? "agent"} did not answer ${method} in ${Math.round(opts.timeoutMs! / 1000)}s`));
        }, opts.timeoutMs);
        timer.unref?.();
      }
      try {
        this.write({ id, method, params });
      } catch (e) {
        // A synchronous write failure must not leave the entry (or its timer) behind.
        const p = this.pending.get(id);
        this.pending.delete(id);
        p?.reject(e as RpcError);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write({ method, params });
  }

  private write(msg: Record<string, unknown>): void {
    const frame = this.opts.omitJsonrpcField ? msg : { jsonrpc: "2.0", ...msg };
    if (frame.params === undefined) delete frame.params;
    this.child.stdin?.write(JSON.stringify(frame) + "\n");
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      if (trimmed) this.emit("noise", trimmed);
      return;
    }
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.emit("noise", trimmed);
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
      void this.handleRequest(msg);
    } else if (msg.method !== undefined) {
      try {
        this.notificationHandler(msg.method, msg.params);
      } catch (e) {
        this.emit("handler-error", e);
      }
    } else if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err: RpcError = new Error(msg.error.message ?? `${p.method} failed`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        p.reject(err);
      } else p.resolve(msg.result);
    }
  }

  private async handleRequest(msg: any): Promise<void> {
    try {
      const result = await this.requestHandler(msg.method, msg.params);
      this.write({ id: msg.id, result: result ?? null });
    } catch (e: any) {
      this.write({ id: msg.id, error: { code: typeof e?.code === "number" ? e.code : -32603, message: e?.message ?? String(e) } });
    }
  }
}
