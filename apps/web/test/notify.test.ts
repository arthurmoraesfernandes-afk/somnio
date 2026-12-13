import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppSettings, SessionSummary } from "@somnio/protocol";
import { mergeNotify, notifyChannels } from "@somnio/protocol";

// The page's surroundings: settings and the open view come from the store, events from the server.
const state: { settings?: Partial<AppSettings>; view: { kind: string; id?: string }; agents: unknown[]; transcripts: Record<string, unknown> } = { view: { kind: "new" }, agents: [], transcripts: {} };
let handler: ((event: string, data: unknown) => void) | undefined;
const played: string[] = [];
const shown: { title: string; opts: NotificationOptions }[] = [];

vi.mock("../src/store", () => ({ getState: () => state, openSession: () => undefined }));
vi.mock("../src/rpc", () => ({
  rpc: {
    on: (h: (event: string, data: unknown) => void) => {
      handler = h;
      return () => undefined;
    },
  },
}));
vi.mock("../src/desktop", () => ({ desktop: undefined }));
vi.mock("../src/sound", () => ({ playSound: (s: string) => played.push(s) }));

const g = globalThis as Record<string, unknown>;
let focused = false;
g.document = { visibilityState: "visible", hasFocus: () => focused, title: "Somnio" };
g.window = { addEventListener: () => undefined, removeEventListener: () => undefined, focus: () => undefined };
class FakeNotification {
  static permission = "granted";
  static requestPermission = async () => "granted";
  onclick: (() => void) | null = null;
  constructor(title: string, opts: NotificationOptions) {
    shown.push({ title, opts });
  }
  close(): void {}
}
g.Notification = FakeNotification;

const { notable, seen, initNotifications } = await import("../src/notify");
initNotifications();

const summary = (p: Partial<SessionSummary>): SessionSummary =>
  ({ id: "s1", agentId: "fake", title: "T", cwd: "/", origin: "somnio", kind: "top", createdAt: 0, updatedAt: 0, status: "idle", live: true, ...p }) as SessionSummary;
let n = 0;
/** One status change of a fresh session, as the server reports it. */
function change(from: Partial<SessionSummary>, to: Partial<SessionSummary>): void {
  const id = `s${++n}`;
  handler!("session.summary", summary({ id, ...from }));
  handler!("session.summary", summary({ id, ...to }));
}

beforeEach(() => {
  played.length = 0;
  shown.length = 0;
  focused = false;
  state.settings = { notifications: true };
  state.view = { kind: "new" };
});

describe("notifications", () => {
  const live = { live: true, kind: "top" as const };
  const was = (status: SessionSummary["status"], p: Partial<Pick<SessionSummary, "unread" | "turnFailed" | "attention" | "attentionKind" | "attentionId">> = {}) => seen(undefined, { ...live, status, ...p });
  it("names each event", () => {
    expect(notable(was("running"), { ...live, status: "idle" })).toEqual(["done"]);
    expect(notable(was("awaiting"), { ...live, status: "idle" })).toEqual(["done"]);
    expect(notable(was("running"), { ...live, status: "error" })).toEqual(["error"]);
    expect(notable(was("running"), { ...live, status: "awaiting" })).toEqual(["permission"]);
    expect(notable(was("running"), { ...live, status: "awaiting", attention: "Run ls", attentionKind: "permission" })).toEqual(["permission"]);
    expect(notable(was("running"), { ...live, status: "awaiting", attention: "Which DB?", attentionKind: "question" })).toEqual(["question"]);
    expect(notable(was("running"), { live: true, kind: "nested", status: "idle", team: "s_lead", nestedUnder: "s_lead", wakeParent: true })).toEqual(["team"]);
    expect(notable(was("closed"), { live: false, kind: "top", status: "closed", unread: true })).toEqual(["unread"]);
  });
  it("a turn end that leaves a reply unread is both, told once", () => {
    expect(notable(was("running"), { ...live, status: "idle", unread: true })).toEqual(["done", "unread"]);
  });
  it("a failed turn or start is an error, not a finished turn", () => {
    expect(notable(was("running"), { ...live, status: "idle", unread: true, turnFailed: "rate limited" })).toEqual(["error", "unread"]);
    expect(notable(was("idle"), { ...live, status: "idle", turnFailed: "refused" })).toEqual(["error"]);
    expect(notable(was("idle", { turnFailed: "refused" }), { ...live, status: "idle", turnFailed: "refused" })).toEqual([]);
    // A CLI that could not start goes to error and is no longer live.
    expect(notable(was("starting"), { live: false, kind: "top", status: "error" })).toEqual(["error"]);
  });
  it("a question while a permission prompt still waits is told too", () => {
    const first = seen(was("running"), { ...live, status: "awaiting", attention: "Run ls", attentionKind: "permission" });
    expect(notable(first, { ...live, status: "awaiting", attention: "Which DB?", attentionKind: "question" })).toEqual(["question"]);
    const both = seen(first, { ...live, status: "awaiting", attention: "Which DB?", attentionKind: "question" });
    // The question answered, the older prompt shows again: already told.
    expect(notable(both, { ...live, status: "awaiting", attention: "Run ls", attentionKind: "permission" })).toEqual([]);
  });
  it("tells apart requests by id, even with the same wording", () => {
    const a = seen(was("running"), { ...live, status: "awaiting", attention: "Run ls", attentionKind: "permission", attentionId: "r1" });
    const b = seen(a, { ...live, status: "awaiting", attention: "Continue?", attentionKind: "question", attentionId: "r2" });
    const back = seen(b, { ...live, status: "awaiting", attention: "Run ls", attentionKind: "permission", attentionId: "r1" });
    expect(notable(back, { ...live, status: "awaiting", attention: "Continue?", attentionKind: "question", attentionId: "r3" })).toEqual(["question"]);
    expect(notable(back, { ...live, status: "awaiting", attention: "Run ls", attentionKind: "permission", attentionId: "r1" })).toEqual([]);
  });
  it("stays quiet otherwise", () => {
    expect(notable(undefined, { ...live, status: "awaiting" })).toEqual([]);
    expect(notable(was("idle"), { ...live, status: "idle" })).toEqual([]);
    // A CLI that finished starting has not run a turn yet.
    expect(notable(was("starting"), { ...live, status: "idle" })).toEqual([]);
    expect(notable(was("history"), { ...live, status: "idle" })).toEqual([]);
    expect(notable(was("running"), { live: false, kind: "top", status: "idle" })).toEqual([]);
    expect(notable(was("running"), { live: true, kind: "subagent", status: "idle" })).toEqual([]);
    expect(notable(was("closed", { unread: true }), { live: false, kind: "top", status: "closed", unread: true })).toEqual([]);
    // A Team side chat reports to nobody: its turn end is an ordinary one.
    expect(notable(was("running"), { live: true, kind: "nested", status: "idle", team: "s_lead", nestedUnder: "s_lead", wakeParent: false })).toEqual(["done"]);
  });

  it("decides channels from the settings, with defaults per event", () => {
    expect(notifyChannels({}, "done")).toEqual({ desktop: true, sound: false });
    expect(notifyChannels({}, "permission")).toEqual({ desktop: true, sound: true });
    expect(notifyChannels({ notifications: false }, "permission")).toEqual({ desktop: false, sound: false });
    expect(notifyChannels({ notify: { mute: true } }, "error")).toEqual({ desktop: false, sound: false });
    expect(notifyChannels({ notify: { sound: "none" } }, "error")).toEqual({ desktop: true, sound: false });
    expect(notifyChannels({ notify: { events: { done: { sound: true, desktop: false } } } }, "done")).toEqual({ desktop: false, sound: true });
    expect(mergeNotify({ sound: "ping", events: { done: { desktop: false } } }, { events: { done: { sound: true } } })).toEqual({ sound: "ping", events: { done: { desktop: false, sound: true } } });
  });

  it("a turn end with sound and desktop off plays nothing and shows nothing", () => {
    state.settings = { notify: { events: { done: { desktop: false, sound: false } } } };
    change({ status: "running" }, { status: "idle" });
    expect(shown).toEqual([]);
    expect(played).toEqual([]);
  });

  it("a turn end with sound off shows a silent notification and plays nothing", () => {
    state.settings = { notify: { sound: "system", events: { done: { desktop: true, sound: false } } } };
    change({ status: "running" }, { status: "idle" });
    expect(shown).toHaveLength(1);
    expect(shown[0]!.opts.silent).toBe(true);
    expect(played).toEqual([]);
  });

  it("master mute and the old switch silence every event", () => {
    for (const settings of [{ notify: { mute: true } }, { notifications: false }] as Partial<AppSettings>[]) {
      state.settings = settings;
      change({ status: "running" }, { status: "awaiting", attentionKind: "permission" });
      change({ status: "running" }, { status: "awaiting", attentionKind: "question" });
      change({ status: "running" }, { status: "error" });
      change({ status: "running" }, { status: "idle" });
    }
    expect(shown).toEqual([]);
    expect(played).toEqual([]);
  });

  it("sound none silences everything, the OS sound included", () => {
    state.settings = { notify: { sound: "none" } };
    change({ status: "running" }, { status: "awaiting", attentionKind: "permission" });
    expect(shown).toHaveLength(1);
    expect(shown[0]!.opts.silent).toBe(true);
    expect(played).toEqual([]);
  });

  it("plays the picked sound; the OS sound only through its notification", () => {
    state.settings = { notify: { sound: "ping" } };
    change({ status: "running" }, { status: "error", error: "boom" });
    expect(played).toEqual(["ping"]);
    expect(shown[0]!.opts.silent).toBe(true);
    expect(shown[0]!.opts.body).toBe("boom");

    played.length = 0;
    shown.length = 0;
    state.settings = { notify: { sound: "system" } };
    change({ status: "running" }, { status: "awaiting", attentionKind: "question", attention: "Which DB?" });
    expect(played).toEqual([]);
    expect(shown[0]!.opts.silent).toBe(false);
    expect(shown[0]!.opts.body).toBe("Which DB?");

    // Sound on with no desktop notification to carry the OS sound: Somnio's chime instead.
    played.length = 0;
    shown.length = 0;
    state.settings = { notify: { sound: "system", events: { question: { desktop: false } } } };
    change({ status: "running" }, { status: "awaiting", attentionKind: "question" });
    expect(shown).toEqual([]);
    expect(played).toEqual(["chime"]);
  });

  it("only Unread reply on: a finished turn with an unread reply still tells, once", () => {
    state.settings = { notify: { events: { done: { desktop: false, sound: false }, unread: { desktop: true, sound: true } } } };
    change({ status: "running" }, { status: "idle", unread: true });
    expect(shown).toHaveLength(1);
    expect(played).toEqual(["chime"]);
  });

  it("only when not focused: nothing while Somnio has focus, even on another session", () => {
    focused = true;
    state.settings = { notify: { unfocusedOnly: true } };
    change({ status: "running" }, { status: "error" });
    expect(shown).toEqual([]);
    expect(played).toEqual([]);
    // Off: a focused window still hears about sessions it is not showing.
    state.settings = {};
    change({ status: "running" }, { status: "error" });
    expect(shown).toHaveLength(1);
    expect(played).toEqual(["chime"]);
  });
});

describe("notifications from a real session (fake agent)", () => {
  let mgr: { shutdown(): Promise<void> } | undefined;
  afterAll(async () => {
    await mgr?.shutdown();
  });

  it("a turn end with sound off produces no sound and no notification call", async () => {
    const { SessionManager } = await import("../../../packages/server/src/sessions");
    const { fixtures, tempStore, waitFor } = await import("../../../packages/server/test/helpers");
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    const m = new SessionManager(store);
    mgr = m;
    m.on("event", (event: string, data: unknown) => handler!(event, data));

    state.settings = { notify: { events: { done: { desktop: false, sound: false } } } };
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect(shown).toEqual([]);
    expect(played).toEqual([]);

    // The same turn with the defaults: one silent notification, still no sound.
    state.settings = {};
    const t = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello again" });
    await waitFor(async () => (await m.open(t.id)).summary.status === "idle");
    await waitFor(() => shown.length > 0);
    await new Promise((r) => setTimeout(r, 100));
    // Exactly one: the startup reaching idle is not a finished turn.
    expect(shown).toHaveLength(1);
    expect(shown[0]!.opts.silent).toBe(true);
    expect(played).toEqual([]);

    // A permission prompt from the fake agent: a question-or-permission event with its sound.
    shown.length = 0;
    const u = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "please use a tool" });
    await waitFor(async () => (await m.open(u.id)).summary.status === "awaiting");
    await waitFor(() => played.length > 0);
    expect(played).toEqual(["chime"]);
  });
});
