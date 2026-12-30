import type { NotifyEvent, SessionStatus, SessionSummary } from "@somnio/protocol";
import { notifyChannels } from "@somnio/protocol";

import { desktop } from "./desktop";
import { rpc } from "./rpc";
import { playSound } from "./sound";
import { getState, openSession } from "./store";

const TURN: SessionStatus[] = ["running", "awaiting"];
const last = new Map<string, Seen>();
const waiting = new Set<string>();

/** What was last seen of a session, to tell what changed. */
export interface Seen {
  status: SessionStatus;
  unread: boolean;
  failed?: string;
  /** The permission prompts and questions already told about while it waits. */
  asks: Set<string>;
}

type Seeable = Pick<SessionSummary, "status" | "live" | "kind"> & Partial<Pick<SessionSummary, "attention" | "attentionKind" | "attentionId" | "team" | "nestedUnder" | "wakeParent" | "unread" | "turnFailed">>;

/** Which request waits: its id, or (from a server that sends none) its kind and text. */
const askKey = (s: Seeable) => s.attentionId ?? (s.attention ? `${s.attentionKind ?? "permission"}:${s.attention}` : "");

export function seen(prev: Seen | undefined, s: Seeable): Seen {
  const asks = s.status === "awaiting" ? new Set(prev?.asks) : new Set<string>();
  if (s.status === "awaiting" && askKey(s)) asks.add(askKey(s));
  return { status: s.status, unread: !!s.unread, failed: s.turnFailed, asks };
}

/** What a change is worth telling the person about, the main event first; empty when nothing. */
export function notable(prev: Seen | undefined, s: Seeable): NotifyEvent[] {
  if (!prev || s.kind === "subagent") return [];
  const events: NotifyEvent[] = [];
  const failed = (s.status === "error" && prev.status !== "error") || (s.status === "idle" && !!s.turnFailed && s.turnFailed !== prev.failed);
  if (failed) events.push("error");
  if (s.live && s.status === "awaiting") {
    const key = askKey(s);
    // A new prompt or question, even while another still waits.
    if (key ? !prev.asks.has(key) : prev.status !== "awaiting") events.push(s.attentionKind === "question" ? "question" : "permission");
  }
  // A turn ended: a Team thread's turn is its report to the lead.
  if (!failed && s.live && s.status === "idle" && TURN.includes(prev.status)) events.push(s.team && s.nestedUnder && s.wakeParent ? "team" : "done");
  if (s.unread && !prev.unread) events.push("unread");
  return events;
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

/** Tells the person once about what happened, through every channel the events' settings leave on. */
export function show(s: SessionSummary, events: NotifyEvent[]): void {
  const event = events[0];
  if (!event) return;
  const settings = getState().settings;
  const wantDesktop = events.some((e) => notifyChannels(settings, e).desktop);
  const wantSound = events.some((e) => notifyChannels(settings, e).sound);
  const sound = settings?.notify?.sound ?? "chime";
  const canDesktop = wantDesktop && typeof Notification !== "undefined" && Notification.permission === "granted";
  if (canDesktop) {
    const agent = getState().agents.find((a) => a.id === s.agentId);
    const body = event === "error" ? (s.error ?? s.turnFailed ?? "") : event === "permission" || event === "question" ? (s.attention ?? "") : lastReply(s.id);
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
      if (waiting.delete(data.id)) sync();
      return;
    }
    if (event !== "session.summary") return;
    const s = data as SessionSummary;
    const prev = last.get(s.id);
    last.set(s.id, seen(prev, s));
    const asking = s.live && s.kind !== "subagent" && s.status === "awaiting";
    if (asking !== waiting.has(s.id)) {
      if (asking) waiting.add(s.id);
      else waiting.delete(s.id);
      sync();
    }
    const events = notable(prev, s);
    if (events.length && !inView(s.id)) show(s, events);
  });
}
