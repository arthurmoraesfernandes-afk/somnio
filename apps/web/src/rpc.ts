import type { RpcMethod, RpcParams, RpcResult, ServerEvent, ServerEvents } from "@somnio/protocol";

type Listener = (event: ServerEvent, data: unknown) => void;

/** How long a call made while offline waits for a connection before failing. */
const QUEUE_TTL = 30_000;

/** The call never left this client (no connection in time): it definitely did not run. */
/** An error the server answered with; `code` names it when the server gave one. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message);
  }
}

export class OfflineError extends Error {
  constructor() {
    super("Offline");
  }
}

/** The socket closed after the request went out: the server may or may not have handled it. */
export class DisconnectedError extends Error {
  constructor() {
    super("Disconnected");
  }
}

/** WebSocket RPC client with automatic reconnect. */
export class RpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  /** `sent` is false while the frame waits in the queue for a connection. */
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; sent: boolean }>();
  private listeners = new Set<Listener>();
  private statusListeners = new Set<(connected: boolean) => void>();
  private queue: { id: number; frame: string }[] = [];
  connected = false;

  constructor(private readonly url: string) {
    this.connect();
  }

  private connect(): void {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      for (const q of this.queue.splice(0)) {
        const p = this.pending.get(q.id);
        if (!p) continue; // its caller already gave up
        p.sent = true;
        ws.send(q.frame);
      }
      this.statusListeners.forEach((l) => l(true));
    };
    ws.onclose = () => {
      const was = this.connected;
      this.connected = false;
      // Only frames that went out on this socket lost their reply; queued ones wait for the next.
      for (const [id, p] of this.pending) {
        if (!p.sent) continue;
        this.pending.delete(id);
        p.reject(new DisconnectedError());
      }
      if (was) this.statusListeners.forEach((l) => l(false));
      setTimeout(() => this.connect(), 800);
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if ("event" in msg) {
        this.listeners.forEach((l) => l(msg.event, msg.data));
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error.message, msg.error.code));
      else p.resolve(msg.result);
    };
  }

  call<M extends RpcMethod>(method: M, ...args: RpcParams<M> extends void ? [] : [RpcParams<M>]): Promise<RpcResult<M>> {
    const id = this.nextId++;
    const frame = JSON.stringify({ id, method, params: args[0] });
    return new Promise((resolve, reject) => {
      const open = this.connected && this.ws?.readyState === WebSocket.OPEN;
      this.pending.set(id, { resolve, reject, sent: open });
      if (open) this.ws!.send(frame);
      else {
        // An unsent call never ran, so it can expire safely instead of firing long after the user moved on.
        this.queue.push({ id, frame });
        setTimeout(() => {
          const p = this.pending.get(id);
          if (!p || p.sent) return;
          this.pending.delete(id);
          this.queue = this.queue.filter((q) => q.id !== id);
          p.reject(new OfflineError());
        }, QUEUE_TTL);
      }
    });
  }

  /** Resolves once connected (immediately if already); rejects after timeoutMs. */
  whenConnected(timeoutMs = 30_000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(timeoutMs)
        ? setTimeout(() => {
            off();
            reject(new OfflineError());
          }, timeoutMs)
        : undefined;
      const off = this.onStatus((c) => {
        if (!c) return;
        clearTimeout(timer);
        off();
        resolve();
      });
    });
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatus(listener: (connected: boolean) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }
}

export type EventData<E extends ServerEvent> = ServerEvents[E];

/** The backend this page talks to, without credentials: scopes anything the page keeps per server. */
export const backendId = (() => {
  const explicit = new URLSearchParams(location.search).get("server");
  return explicit ? explicit.replace(/^http/, "ws").replace(/\/+$/, "") : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
})();

function socketUrl(): string {
  const params = new URLSearchParams(location.search);
  const token = params.get("token") ?? sessionStorage.getItem("somnio-token");
  if (token) sessionStorage.setItem("somnio-token", token);
  // Drop the token from the address so no frame or page can read it from the URL (srcdoc base URL, referrer).
  if (params.has("token")) {
    params.delete("token");
    const q = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${q ? `?${q}` : ""}${location.hash}`);
  }
  return `${backendId}/ws${token ? `?token=${encodeURIComponent(token)}` : ""}`;
}

export const rpc = new RpcClient(socketUrl());

/** An HTTP URL on the backend for a media path such as /art/<name>, with the session token. */
export function mediaUrl(path: string): string {
  const token = sessionStorage.getItem("somnio-token");
  return `${backendId.replace(/^ws/, "http")}${path}${token ? `?token=${encodeURIComponent(token)}` : ""}`;
}
