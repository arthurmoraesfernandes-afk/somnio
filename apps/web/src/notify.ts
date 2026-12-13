import type { NotifyEvent, SessionStatus, SessionSummary } from "@somnio/protocol";
import { notifyChannels } from "@somnio/protocol";

import { desktop } from "./desktop";
import { rpc } from "./rpc";
import { playSound } from "./sound";
import { getState, openSession } from "./store";

const BUSY: SessionStatus[] = ["running", "starting"];
const last = new Map<string, SessionStatus>();
const lastUnread = new Map<string, boolean>();
const waiting = new Set<string>();

/** What a status change is worth telling the user about, if anything. */
export function notable(
  prev: SessionStatus | undefined,
  s: Pick<SessionSummary, "status" | "live" | "kind"> & Partial<Pick<SessionSummary, "attentionKind" | "team" | "nestedUnder" | "unread">>,
  prevUnread?: boolean,
): NotifyEvent | null {
  if (s.kind === "subagent") return null;
  const change = s.live && prev !== s.status ? statusEvent(prev, s) : null;
  if (change) return change;
  // A reply landed some other way (a cloud or history session, say): it is unread.
  if (s.unread && prevUnread === false) return "unread";
  return null;
}

function statusEvent(prev: SessionStatus | undefined, s: Pick<SessionSummary, "status"> & Partial<Pick<SessionSummary, "attentionKind" | "team" | "nestedUnder">>): NotifyEvent | null {
  if (s.status === "awaiting") return prev ? (s.attentionKind === "question" ? "question" : "permission") : null;
  if (!prev || !BUSY.includes(prev)) return null;
  if (s.status === "idle") return s.team && s.nestedUnder ? "team" : "done";
  if (s.status === "error") return "error";
  return null;
}

/** Whether the person is already looking: at Somnio at all (unfocusedOnly), or at this session. */
function inView(id: string): boolean {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return false;
  if (getState().settings?.notify?.unfocusedOnly) return true;
  const v = getState().view;
  return v.kind === "session" && v.id === id;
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

/** Tells the person about one event, through the channels their settings leave on. */
export function show(s: SessionSummary, event: NotifyEvent): void {
  const settings = getState().settings;
  const { desktop: wantDesktop, sound: wantSound } = notifyChannels(settings, event);
  const sound = settings?.notify?.sound ?? "chime";
  const canDesktop = wantDesktop && typeof Notification !== "undefined" && Notification.permission === "granted";
  if (canDesktop) {
    const agent = getState().agents.find((a) => a.id === s.agentId);
    const body = event === "error" ? (s.error ?? "") : event === "permission" || event === "question" ? (s.attention ?? "") : lastReply(s.id);
    // The OS plays its own sound only when the person picked it; otherwise the notification is silent.
    const n = new Notification(s.title || agent?.name || "Somnio", { body, tag: s.id, icon: "/somnio.svg", silent: !(wantSound && sound === "system") });
    n.onclick = () => {
      desktop?.focus?.();
      window.focus();
      void openSession(s.id);
      n.close();
    };
  }
  // Somnio's own sound; "system" without a notification to carry it falls back to the chime.
  if (wantSound && !(canDesktop && sound === "system")) playSound(sound === "system" ? "chime" : sound);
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
      lastUnread.delete(data.id);
      if (waiting.delete(data.id)) sync();
      return;
    }
    if (event !== "session.summary") return;
    const s = data as SessionSummary;
    const prev = last.get(s.id);
    const prevUnread = lastUnread.get(s.id);
    last.set(s.id, s.status);
    lastUnread.set(s.id, !!s.unread);
    const asking = s.live && s.kind !== "subagent" && s.status === "awaiting";
    if (asking !== waiting.has(s.id)) {
      if (asking) waiting.add(s.id);
      else waiting.delete(s.id);
      sync();
    }
    const kind = notable(prev, s, prevUnread);
    if (kind && !inView(s.id)) show(s, kind);
  });
}
