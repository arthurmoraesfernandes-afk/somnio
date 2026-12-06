import type { SessionStatus, SessionSummary } from "@somnio/protocol";

import { desktop } from "./desktop";
import { rpc } from "./rpc";
import { getState, openSession } from "./store";

const BUSY: SessionStatus[] = ["running", "starting"];
const last = new Map<string, SessionStatus>();
const waiting = new Set<string>();

/** What a status change is worth telling the user about, if anything. */
export function notable(prev: SessionStatus | undefined, s: Pick<SessionSummary, "status" | "live" | "kind">): "done" | "ask" | "error" | null {
  if (!s.live || s.kind === "subagent" || prev === s.status) return null;
  if (s.status === "awaiting") return prev ? "ask" : null;
  if (!prev || !BUSY.includes(prev)) return null;
  if (s.status === "idle") return "done";
  if (s.status === "error") return "error";
  return null;
}

function inView(id: string): boolean {
  const v = getState().view;
  return document.visibilityState === "visible" && document.hasFocus() && v.kind === "session" && v.id === id;
}

function lastReply(id: string): string {
  const items = getState().transcripts[id]?.items ?? [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "assistant" && it.text.trim()) return it.text.trim().replace(/\s+/g, " ").slice(0, 180);
    if (it.type === "user") break;
  }
  return "";
}

function show(s: SessionSummary, kind: "done" | "ask" | "error"): void {
  if (getState().settings?.notifications === false || typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const agent = getState().agents.find((a) => a.id === s.agentId);
  const body = kind === "error" ? (s.error ?? "") : kind === "done" ? lastReply(s.id) : "";
  const n = new Notification(s.title || agent?.name || "Somnio", { body, tag: s.id, icon: "/somnio.svg", silent: kind === "done" });
  n.onclick = () => {
    desktop?.focus?.();
    window.focus();
    void openSession(s.id);
    n.close();
  };
}

function sync(): void {
  desktop?.setAttention?.(waiting.size);
  const base = document.title.replace(/^\(\d+\) /, "");
  document.title = waiting.size ? `(${waiting.size}) ${base}` : base;
}

/** Ask once, on the first interaction, where the browser requires a gesture (Electron grants it). */
function askPermission(): void {
  if (typeof Notification === "undefined" || Notification.permission !== "default") return;
  const ask = () => {
    void Notification.requestPermission().catch(() => undefined);
    window.removeEventListener("pointerdown", ask);
  };
  window.addEventListener("pointerdown", ask);
}

export function initNotifications(): void {
  askPermission();
  rpc.on((event, data: any) => {
    if (event === "session.removed") {
      last.delete(data.id);
      if (waiting.delete(data.id)) sync();
      return;
    }
    if (event !== "session.summary") return;
    const s = data as SessionSummary;
    const prev = last.get(s.id);
    last.set(s.id, s.status);
    const asking = s.live && s.kind !== "subagent" && s.status === "awaiting";
    if (asking !== waiting.has(s.id)) {
      if (asking) waiting.add(s.id);
      else waiting.delete(s.id);
      sync();
    }
    const kind = notable(prev, s);
    if (kind && !inView(s.id)) show(s, kind);
  });
}
