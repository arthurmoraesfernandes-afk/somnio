import { useSyncExternalStore } from "react";

import { EMPTY_OPTIONS, isSessionId, listedUnder, sessionMatches, type AgentProfile, type AppSettings, type ArtifactMeta, type CouncilRun, type Delivery, type Draft, type ImageAttachment, type RpcResult, type SessionOptions, type SessionOrigin, type SessionQuery, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { outboxAdd, outboxList, outboxRemove, outboxScope, setOutboxScope, tooLarge, type OutboxEntry } from "./outbox";
import { DisconnectedError, OfflineError, RpcError, rpc } from "./rpc";

/** Composer input. */
export type ComposerDraft = Draft;

export type View = { kind: "new"; /** Start it nested under this session. */ under?: string; /** Start a Team (top-level) in this folder, or on this GitHub repository in the cloud. */ team?: { cwd?: string; repo?: string } } | { kind: "session"; id: string } | { kind: "settings"; tab?: string; /** Settings > Models: this model's page (a hub key, or the id modelAgent lists it under). */ model?: string; modelAgent?: string } | { kind: "harness" } | { kind: "tasks" } | { kind: "artifacts"; id?: string } | { kind: "library" } | { kind: "art" };

export interface Transcript {
  items: TranscriptItem[];
  index: Map<string, number>;
  loading: boolean;
  /** The last load failed; it is retried on reconnect or when the session is opened again. */
  failed?: boolean;
  /** Older items exist on the server (only the newest were loaded). */
  more?: boolean;
  /** An older page is being fetched. */
  loadingOlder?: boolean;
  /** The last older-page fetch failed: not retried automatically, only when the reader scrolls. */
  olderFailed?: boolean;
  /** Leading items that are waiting prompts from further back; older pages go in after them. */
  lead?: number;
  /** Bumped by each (re)open, so an older page fetched before it is dropped. */
  gen?: number;
}

/** Top-level rows per list page, and transcript items per load. */
export const LIST_PAGE = 40;
export const TRANSCRIPT_PAGE = 150;

/** What the sidebar list holds: the filters it was loaded with and how far it has been paged. */
export interface ListState {
  query: SessionQuery;
  /** Ids of the rows loaded into the list (top-level and their subagents). */
  ids: Set<string>;
  /** Cursor of the next page, when there is one. */
  next?: string;
  total: number;
  loading: boolean;
  /** Top-level rows loaded so far. */
  roots: number;
  /** Origins and agents present across all sessions (filter chips). */
  origins: SessionOrigin[];
  agents: string[];
}

export interface State {
  connected: boolean;
  agents: AgentProfile[];
  settings: AppSettings | null;
  /** Published artifacts, newest first; null until loaded. */
  artifacts: ArtifactMeta[] | null;
  /** Council runs by id, as far as they were loaded or heard about. */
  council: Record<string, CouncilRun>;
  sessions: Record<string, SessionSummary>;
  /** Ids a session link named that no longer exist (shown as unavailable until the session appears). */
  gone: Record<string, true>;
  list: ListState;
  /** Subagent ids per session, for the sessions whose subagents were asked for (newest first). */
  children: Record<string, string[]>;
  transcripts: Record<string, Transcript>;
  options: Record<string, SessionOptions>;
  /** Composer input per session ("new" for the new-session composer). Survives navigation. */
  drafts: Record<string, ComposerDraft>;
  view: View;
  /** A second session shown beside the main view (split view, side chats). */
  split: string | null;
  sidebarOpen: boolean;
  /** Bumped to open and focus the sidebar's search. */
  searchNonce: number;
  toast: { id: number; text: string } | null;
  /** Sessions the user deleted that are still waiting out their undo window: hidden, not gone yet. */
  /** undo is gone once the delete is underway; the row stays hidden until it settles. */
  pendingDelete: Record<string, { title: string; undo?: () => void }>;
  home: string;
  /** Instance id of the backend that supplied the sessions shown. */
  backend: string | null;
}

/** Below this width the sidebar starts hidden, so the session keeps the room; the saved preference returns on a wider window. */
const narrowWindow = typeof matchMedia === "function" ? matchMedia("(max-width: 900px)") : null;
const sidebarPref = () => localStorage.getItem("somnio-sidebar") !== "0";

let state: State = {
  connected: false,
  agents: [],
  settings: null,
  artifacts: null,
  council: {},
  sessions: {},
  gone: {},
  list: { query: { subagents: false }, ids: new Set(), total: 0, loading: false, roots: 0, origins: [], agents: [] },
  children: {},
  transcripts: {},
  options: {},
  drafts: {},
  view: { kind: "new" },
  split: null,
  sidebarOpen: sidebarPref() && !narrowWindow?.matches,
  searchNonce: 0,
  toast: null,
  pendingDelete: {},
  home: "",
  backend: null,
};

const listeners = new Set<() => void>();
function set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  const p = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...p };
  listeners.forEach((l) => l());
}

export function getState(): State {
  return state;
}

export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => selector(state)
  );
}

let toastSeq = 0;
export function toast(text: string): void {
  const id = ++toastSeq;
  set({ toast: { id, text } });
  setTimeout(() => {
    if (state.toast?.id === id) set({ toast: null });
  }, 4000);
}

const UNDO_MS = 6000;

/**
 * Delete a session after an undo window: the row disappears now, the delete happens when the
 * window ends. Closing Somnio inside the window keeps the session.
 */
export function deleteSession(id: string, title: string): void {
  if (state.pendingDelete[id]) return;
  const restore = () => {
    const { [id]: _, ...rest } = state.pendingDelete;
    set({ pendingDelete: rest });
  };
  const timer = setTimeout(() => {
    // Past the window: no more undo, and the row stays hidden until the server answers.
    if (state.pendingDelete[id]) set({ pendingDelete: { ...state.pendingDelete, [id]: { title } } });
    void act(rpc.call("sessions.delete", { id })).finally(restore);
  }, UNDO_MS);
  // Each pending delete keeps its own undo until its own window ends; other toasts don't replace it.
  set({
    pendingDelete: {
      ...state.pendingDelete,
      [id]: {
        title,
        undo: () => {
          clearTimeout(timer);
          restore();
        },
      },
    },
  });
}

/** Run an RPC and surface failures as a toast. */
export async function act<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
    return undefined;
  }
}

/** Bumped whenever a composer's text changes, so a finished submission can tell whether it was edited since. */
const textRevs = new Map<string, number>();
export function textRev(key: string): number {
  return textRevs.get(key) ?? 0;
}

export function setDraft(key: string, draft: ComposerDraft): void {
  if ((state.drafts[key]?.text ?? "") !== (draft.text ?? "")) textRevs.set(key, textRev(key) + 1);
  const drafts = { ...state.drafts };
  if (!draft.text && !draft.images?.length) delete drafts[key];
  else drafts[key] = draft;
  set({ drafts });
}

/** Draft ids already merged into a composer, so a draft handed back twice (event, open, reconnect) lands once. */
const mergedDrafts = new Set<string>();

/** Put unsent input back, ahead of anything typed since. A draft with an id is merged at most once. */
export function restoreDraft(key: string, back: ComposerDraft): void {
  if (back.id) {
    if (mergedDrafts.has(back.id)) return;
    mergedDrafts.add(back.id);
  }
  const cur = state.drafts[key];
  const text = cur?.text ? (back.text ? `${back.text}\n${cur.text}` : cur.text) : back.text;
  setDraft(key, { text: text ?? "", images: [...(back.images ?? []), ...(cur?.images ?? [])] });
}

/** Outbox records this page is delivering right now (backend + client id); released when delivery stops. */
const delivering = new Set<string>();
const deliveryKey = (e: OutboxEntry) => `${e.backend}\n${e.clientId}`;
let lastSeq = 0;
function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Date.now() * 1000);
  return lastSeq;
}

/** Per delivery: what to hand back to its composer if it is refused after a same-page deferral. */
const handBack = new Map<string, ComposerDraft>();

/** Composer keys with a submission being queued, and the token of the submission holding each. */
const queueing = new Map<string, number>();
let queueSeq = 0;

/** Claim a composer key for one submission; null while another submission of that key is being queued. */
export function claimSubmit(key: string): number | null {
  if (queueing.has(key)) return null;
  const token = ++queueSeq;
  queueing.set(key, token);
  return token;
}

export function releaseSubmit(key: string, token: number): void {
  if (queueing.get(key) === token) queueing.delete(key);
}

/**
 * Send a chat message. A retry after a dropped connection (or a reload) reuses the same client id,
 * so the server acknowledges it instead of running it twice.
 */
export async function sendMessage(id: string, text: string, images?: ImageAttachment[], onQueued?: () => ComposerDraft | void, delivery?: Delivery): Promise<void> {
  // Queued for the backend that supplied this session, never whichever one answers next.
  const backend = state.backend;
  if (!backend) throw new Error("Not connected");
  const clientId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const entry: OutboxEntry = { backend, seq: nextSeq(), sessionId: id, clientId, text, images: images?.length ? images : undefined, ...(delivery ? { delivery } : {}) };
  if (tooLarge(entry)) throw new Error("Attachments are too large to send");
  delivering.add(deliveryKey(entry));
  try {
    // Committed before anything is sent or the input is cleared: if it can't be kept, nothing is sent.
    await outboxAdd(entry);
  } catch (e) {
    delivering.delete(deliveryKey(entry));
    throw e;
  }
  const removed = onQueued?.();
  // What the composer took away, so a later rejection (after a deferral) hands back exactly that.
  if (removed) handBack.set(deliveryKey(entry), removed);
  return deliver(entry, false).catch((err) => {
    // Refused right away: the composer hands back its own snapshot. Deferred: kept for the replay.
    if (!(err instanceof ElsewhereError)) handBack.delete(deliveryKey(entry));
    throw err;
  });
}

/** The message stays queued for its own backend; it is retried when that backend is connected again. */
export class ElsewhereError extends Error {}

/**
 * Once a frame may have reached the server, the message is retried until the server answers
 * definitively. Every attempt names the backend it was queued for, and any other backend refuses it.
 */
async function deliver(e: OutboxEntry, ambiguous: boolean): Promise<void> {
  try {
    let failure: unknown;
    for (;;) {
      try {
        await rpc.call("sessions.send", { id: e.sessionId, text: e.text, images: e.images, clientId: e.clientId, backend: e.backend, delivery: e.delivery });
        break;
      } catch (err) {
        if (err instanceof RpcError && err.code === "wrong_backend") throw new ElsewhereError("Waiting for its server");
        if (err instanceof DisconnectedError) ambiguous = true;
        else if (!(ambiguous && err instanceof OfflineError)) {
          failure = err;
          break;
        }
        await rpc.whenConnected(Infinity);
      }
    }
    // The record is cleared before a refused message is handed back, so no later page replays it.
    // If it can't be cleared it stays queued, and is not also handed back (that would send it twice).
    if (!(await outboxRemove(e))) throw new ElsewhereError("Could not clear a sent message from local storage");
    if (failure === undefined) handBack.delete(deliveryKey(e));
    if (failure !== undefined) throw failure;
  } finally {
    delivering.delete(deliveryKey(e));
  }
}

/**
 * Retry messages left unanswered for this backend (by an earlier page, or deferred while another was
 * connected): in enqueue order, one at a time per session. A refused one goes back to its composer.
 */
async function replayOutbox(backend: string): Promise<void> {
  let rows: OutboxEntry[] | null = null;
  for (let attempt = 0; !rows; attempt++) {
    try {
      rows = await outboxList(backend);
    } catch (err) {
      if (attempt >= 3) return toast("Could not read unsent messages from local storage");
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  const bySession = new Map<string, OutboxEntry[]>();
  for (const e of rows) {
    if (delivering.has(deliveryKey(e))) continue;
    delivering.add(deliveryKey(e));
    bySession.set(e.sessionId, [...(bySession.get(e.sessionId) ?? []), e]);
  }
  await Promise.all(
    [...bySession.entries()].map(([sessionId, queue]) => {
      // One drain per session across replay batches: a later batch waits for the earlier one.
      const k = `${backend}\n${sessionId}`;
      const run = (drains.get(k) ?? Promise.resolve()).then(async () => {
        for (const e of queue) await replayOne(e);
      });
      drains.set(k, run);
      return run.finally(() => {
        if (drains.get(k) === run) drains.delete(k);
      });
    })
  );
}

const drains = new Map<string, Promise<void>>();

async function replayOne(e: OutboxEntry): Promise<void> {
  const handBackNow = () => {
    const back = handBack.get(deliveryKey(e)) ?? { text: e.text, images: e.images };
    handBack.delete(deliveryKey(e));
    if (back.text || back.images?.length) restoreDraft(e.sessionId, { ...back, id: `outbox-${e.clientId}` });
  };
  try {
    if (tooLarge(e)) {
      delivering.delete(deliveryKey(e));
      if (await outboxRemove(e)) handBackNow();
      return toast("Attachments are too large to send");
    }
    await deliver(e, true);
  } catch (err) {
    if (!(err instanceof ElsewhereError)) handBackNow();
    toast(err instanceof Error ? err.message : String(err));
  }
}

function upsertItem(sessionId: string, item: TranscriptItem): void {
  const t = state.transcripts[sessionId];
  if (!t) return;
  let items = t.items.slice();
  let index = new Map(t.index);
  const i = index.get(item.id);
  if (i !== undefined && item.type === "plan") {
    // Plans move to where they were last updated, as on the server.
    items.splice(i, 1);
    items.push(item);
    index = new Map(items.map((it, n) => [it.id, n]));
  } else if (i === undefined) {
    index.set(item.id, items.length);
    items.push(item);
  } else items[i] = item;
  set({ transcripts: { ...state.transcripts, [sessionId]: { ...t, items, index } } });
}

function applyDelta(sessionId: string, itemId: string, kind: string, text: string): void {
  const t = state.transcripts[sessionId];
  if (!t) return;
  const i = t.index.get(itemId);
  if (i === undefined) return;
  const items = t.items.slice();
  const cur = items[i]!;
  if (kind === "tool-output" && cur.type === "tool") items[i] = { ...cur, output: (cur.output ?? "") + text };
  else if ((cur.type === "assistant" || cur.type === "thinking") && kind !== "tool-output") items[i] = { ...cur, text: cur.text + text };
  set({ transcripts: { ...state.transcripts, [sessionId]: { ...t, items } } });
}

rpc.on((event, data: any) => {
  switch (event) {
    case "session.summary": {
      let s = data as SessionSummary;
      if (state.gone[s.id]) {
        const { [s.id]: _g, ...gone } = state.gone;
        set({ gone });
      }
      const listed = state.list.ids.has(s.id) || admits(s);
      const siblings = s.parentId ? state.children[s.parentId] : undefined;
      // A subagent of a parent whose list is loading: kept, and placed in the list when the load ends.
      const loading = !!s.parentId && childLoads.has(s.parentId);
      if (loading) childArrivals.get(s.parentId!)?.add(s.id);
      let list = state.list;
      // Facets count every session, listed or not.
      if (!list.origins.includes(s.origin)) list = { ...list, origins: [...list.origins, s.origin] };
      if (!list.agents.includes(s.agentId)) list = { ...list, agents: [...list.agents, s.agentId] };
      // Rows the list doesn't hold are only cached when something already uses them.
      if (!listed && !state.sessions[s.id] && !siblings && !loading) {
        if (list !== state.list) set({ list });
        break;
      }
      if (listed && !list.ids.has(s.id)) list = { ...list, ids: new Set(list.ids).add(s.id) };
      const shown = (state.view.kind === "session" && state.view.id === s.id) || state.split === s.id;
      // A reply that lands while the session is on screen is read at once: never shown as unread.
      const unread = shown && s.unread;
      if (unread) s = { ...s, unread: undefined };
      set({
        sessions: { ...state.sessions, [s.id]: s },
        list,
        children: siblings && !siblings.includes(s.id) ? { ...state.children, [s.parentId!]: [s.id, ...siblings] } : state.children,
      });
      if (unread) markRead(s.id, true);
      break;
    }
    case "session.removed":
      dropSessions([data.id]);
      break;
    case "sessions.invalidated":
      dropSessions(data.removed ?? []);
      // Loads in flight start over; the subagent lists being shown are re-read.
      changes++;
      for (const parent of new Set([...Object.keys(state.children), ...childLoads])) void loadChildren(parent).catch(() => undefined);
      void reloadList(true);
      break;
    case "session.item":
      upsertItem(data.sessionId, data.item);
      break;
    case "session.delta":
      applyDelta(data.sessionId, data.itemId, data.kind, data.text);
      break;
    case "session.options":
      set({ options: { ...state.options, [data.sessionId]: data.options } });
      break;
    case "session.draft":
      restoreDraft(data.sessionId, data.draft);
      break;
    case "agents.changed":
      set({ agents: data });
      break;
    case "council.run":
      set({ council: { ...state.council, [data.id]: data } });
      break;
    case "council.removed": {
      const { [data.id]: _gone, ...rest } = state.council;
      set({ council: rest });
      break;
    }
    case "artifacts.changed":
      set({ artifacts: data });
      break;
    case "settings.changed": {
      const q = state.list.query;
      set({ settings: data });
      if (q.all !== !!data.showAll) setListQuery({ all: !!data.showAll });
      break;
    }
  }
});

/** Forget sessions the server removed, leaving the view if it shows one of them. */
/** Bumped by removals and rescans: a subagent load that saw one meanwhile reads its pages again. */
let changes = 0;
/** Parents whose subagents are being loaded. */
const childLoads = new Set<string>();
const childAgain = new Set<string>();
/** Subagents announced while their parent's list was loading. */
const childArrivals = new Map<string, Set<string>>();

function dropSessions(removed: string[]): void {
  if (!removed.length) return;
  changes++;
  const sessions = { ...state.sessions };
  const transcripts = { ...state.transcripts };
  const ids = new Set(state.list.ids);
  for (const id of removed) {
    delete sessions[id];
    delete transcripts[id];
    ids.delete(id);
  }
  const gone = new Set(removed);
  const missing: Record<string, true> = { ...state.gone };
  for (const id of removed) missing[id] = true;
  const children: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(state.children)) if (!gone.has(k)) children[k] = v.filter((c) => !gone.has(c));
  const v = state.view;
  set({ sessions, gone: missing, transcripts, children, list: { ...state.list, ids }, view: v.kind === "session" && removed.includes(v.id) ? { kind: "new" } : v, split: state.split && gone.has(state.split) ? null : state.split });
}

/**
 * Whether a row the list doesn't hold belongs in it: it passes the filters and falls inside what
 * has been paged in (its parent is listed, or it is at least as recent as the oldest row loaded).
 */
function admits(s: SessionSummary): boolean {
  const l = state.list;
  if (!sessionMatches(s, l.query)) return false;
  // A subagent joins only under a listed parent; otherwise it comes with its parent's page, or (when
  // its parent doesn't match a search) the server is asked for the branch.
  const up = listedUnder(s);
  // A nested session whose host isn't loaded is listed on its own, as the server lists it.
  if (up && (s.parentId || l.ids.has(up))) {
    if (l.ids.has(up)) return true;
    if (l.query.query || l.query.origins?.length || l.query.agents?.length) scheduleReload();
    return false;
  }
  // Pinned rows lead the first page, so a newly pinned row always belongs.
  if (l.next === undefined || s.live || s.pinned) return true;
  let oldest = Infinity;
  for (const id of l.ids) {
    const r = state.sessions[id];
    if (r && !r.pinned && !(listedUnder(r) && l.ids.has(listedUnder(r)!))) oldest = Math.min(oldest, r.updatedAt);
  }
  return s.updatedAt >= oldest;
}

let listSeq = 0;
let reloadTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleReload(): void {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => void reloadList(true), 1000);
}

/** Picked sources are shown as they are (see originAllowed). */
function normalizeQuery(query: SessionQuery): SessionQuery {
  return query;
}

/** Fetch list rows after a cursor; replaces the list when there is none. */
async function fetchList(after: string | undefined, limit: number): Promise<void> {
  const seq = ++listSeq;
  const query = state.list.query;
  set({ list: { ...state.list, loading: true } });
  let res: RpcResult<"sessions.page">;
  try {
    res = await rpc.call("sessions.page", { ...query, after, limit });
  } catch (e) {
    if (seq === listSeq) set({ list: { ...state.list, loading: false } });
    throw e;
  }
  if (seq !== listSeq) return;
  const sessions = { ...state.sessions };
  for (const s of res.sessions) sessions[s.id] = s;
  const ids = after === undefined ? new Set<string>() : new Set(state.list.ids);
  for (const s of res.sessions) ids.add(s.id);
  // Counted from the ids, so a row that moved between pages (pinned, say) isn't counted twice.
  let roots = 0;
  for (const id of ids) {
    const p = sessions[id] && listedUnder(sessions[id]!);
    if (!p || !ids.has(p)) roots++;
  }
  set({ sessions, list: { query, ids, next: res.next, total: res.total, loading: false, roots, origins: res.origins, agents: res.agents } });
}

/** Reload the list; keepDepth reloads as many rows as are shown now (after a rescan). */
export function reloadList(keepDepth = false): Promise<void> {
  const limit = keepDepth ? Math.min(500, Math.max(LIST_PAGE, state.list.roots)) : LIST_PAGE;
  return fetchList(undefined, limit).catch((e) => toast(e instanceof Error ? e.message : String(e)));
}

export function loadMoreSessions(): void {
  const l = state.list;
  if (l.loading || l.next === undefined) return;
  void fetchList(l.next, LIST_PAGE).catch((e) => toast(e instanceof Error ? e.message : String(e)));
}

/** Change the list filters and load the first page for them (resolves once it is loaded). */
export function setListQuery(patch: Partial<SessionQuery>): Promise<void> {
  set({ list: { ...state.list, query: normalizeQuery({ ...state.list.query, ...patch }) } });
  const loaded = reloadList();
  if (KEPT_FILTERS.some((k) => k in patch)) {
    const q = state.list.query;
    // Saved with the settings, so the filters come back after a restart (or a crash).
    void rpc.call("settings.save", { listFilters: { origins: q.origins, agents: q.agents, updatedWithin: q.updatedWithin, cwd: q.cwd } }).catch(() => undefined);
  }
  return loaded;
}

const KEPT_FILTERS = ["origins", "agents", "updatedWithin", "cwd"] as const;

let filtersLoaded = false;

async function bootstrap(): Promise<void> {
  const [info, agents, settings] = await Promise.all([rpc.call("server.info"), rpc.call("agents.list"), rpc.call("settings.get")]);
  setOutboxScope(info.instanceId);
  const backend = outboxScope()!;
  set({
    backend,
    home: info.home,
    agents,
    settings,
    connected: true,
    // Subagents live under their session's own button, not in the list.
    // The saved filters apply on the first load only; a reconnect keeps what's on screen.
    list: { ...state.list, query: normalizeQuery({ ...(filtersLoaded ? {} : settings.listFilters), ...state.list.query, all: !!settings.showAll, subagents: false }) },
  });
  filtersLoaded = true;
  await reloadList();
  const v = state.view;
  if (v.kind === "session") void openSession(v.id, true);
  if (state.split) void loadSession(state.split, true);
  void replayOutbox(backend);
  void rpc.call("artifacts.list", {}).then((artifacts) => set({ artifacts }), () => undefined);
}

rpc.onStatus((connected) => {
  if (connected) void bootstrap().catch((e) => toast(String(e)));
  else {
    setOutboxScope(null);
    set({ connected: false });
  }
});

/** The person is viewing the session: its unread reply is read (kept by the server, so it survives reloads). */
function markRead(id: string, force = false): void {
  // A session not known yet (opened from the address on load) is asked anyway: the server ignores a read one.
  const known = state.sessions[id];
  if (!force && known && !known.unread) return;
  void rpc.call("sessions.read", { id }).catch(() => undefined);
}

export async function openSession(id: string, force = false): Promise<void> {
  // The session moves out of the split pane when it becomes the main view.
  set({ view: { kind: "session", id }, split: state.split === id ? null : state.split });
  markRead(id);
  // A reload (reconnect, refresh) must not hide a sidebar the user opened on a narrow window.
  if (!force) leaveNarrowSidebar();
  history.replaceState(null, "", `#${encodeURIComponent(id)}`);
  return loadSession(id, force);
}

const linkLoads = new Set<string>();

/**
 * Learn a session a link in a reply names (live, closed, history or cloud, in or out of the loaded
 * list). Once held in `sessions` it follows renames through the summary events; one that does not
 * exist is marked gone, so its link shows as unavailable.
 */
export async function resolveLink(id: string): Promise<void> {
  if (!isSessionId(id) || state.sessions[id] || state.gone[id] || linkLoads.has(id)) return;
  linkLoads.add(id);
  try {
    const [found] = await rpc.call("sessions.summaries", { ids: [id] });
    if (found) set({ sessions: { ...state.sessions, [id]: state.sessions[id] ?? found } });
    else set({ gone: { ...state.gone, [id]: true } });
  } catch {
    // Offline or not asked yet: the link stays clickable, and a click reports what is wrong.
  } finally {
    linkLoads.delete(id);
  }
}

/** Show a session beside the main view (null closes the split). The main view's session can't also be the split. */
export function openSplit(id: string | null): void {
  const v = state.view;
  if (id && v.kind === "session" && v.id === id) return;
  set({ split: id });
  if (id) markRead(id);
  if (id) void loadSession(id);
}

/** Load a session's transcript without changing the view. */
export async function loadSession(id: string, force = false): Promise<void> {
  const have = state.transcripts[id];
  if (have && !have.failed && !force) return; // loaded, or a load is already in flight
  set({ transcripts: { ...state.transcripts, [id]: have && !have.failed ? have : { items: [], index: new Map(), loading: true } } });
  let res: RpcResult<"sessions.open">;
  try {
    // A reopen (after a reconnect) keeps as much history as the reader had loaded.
    res = await rpc.call("sessions.open", { id, limit: Math.min(5000, Math.max(TRANSCRIPT_PAGE, have?.items.length ?? 0)) });
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
    // Marked failed (not removed), so the view doesn't loop; reconnect or reopening retries.
    const t = state.transcripts[id];
    if (t?.loading) set({ transcripts: { ...state.transcripts, [id]: { ...t, loading: false, failed: true } } });
    return;
  }
  // Events reach the socket in order: anything that arrived before this reply is already in the
  // snapshot, and later events apply on top of it, so the snapshot replaces what was there.
  const items = res.items;
  set({
    sessions: { ...state.sessions, [id]: res.summary },
    transcripts: { ...state.transcripts, [id]: { items, index: new Map(items.map((it, i) => [it.id, i])), loading: false, more: !!res.more, lead: res.lead, gen: (state.transcripts[id]?.gen ?? 0) + 1 } },
    options: { ...state.options, [id]: res.options ?? EMPTY_OPTIONS },
  });
  if (res.draft) restoreDraft(id, res.draft);
}

/** Load the next older page of a transcript. auto: asked by layout, not the reader, so a failure isn't retried. */
export async function loadOlder(id: string, auto = false): Promise<void> {
  const t = state.transcripts[id];
  const lead = t?.lead ?? 0;
  if (!t || t.loading || t.loadingOlder || !t.more || t.items.length <= lead || (auto && t.olderFailed)) return;
  set({ transcripts: { ...state.transcripts, [id]: { ...t, loadingOlder: true } } });
  let res: RpcResult<"sessions.items"> | undefined;
  try {
    res = await rpc.call("sessions.items", { id, beforeId: t.items[lead]!.id, limit: TRANSCRIPT_PAGE });
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
  const cur = state.transcripts[id];
  // Reopened meanwhile: this page belongs to the range that was replaced.
  if (!cur || cur.gen !== t.gen) return;
  if (!res) return set({ transcripts: { ...state.transcripts, [id]: { ...cur, loadingOlder: false, olderFailed: true } } });
  // The transcript was re-read and the anchor is gone: load it again, one page deeper.
  if (res.stale) return openOlder(id, cur.items.length + TRANSCRIPT_PAGE, cur.gen);
  // Waiting prompts that led the page move to their real place once their page arrives; anything
  // else already held (a live update raced the fetch) is not added twice.
  const curLead = Math.min(cur.lead ?? 0, cur.items.length);
  const page = new Set(res.items.map((it) => it.id));
  const leading = cur.items.slice(0, curLead).filter((it) => !page.has(it.id));
  const rest = cur.items.slice(curLead);
  const held = new Set(rest.map((it) => it.id));
  const items = [...leading, ...res.items.filter((it) => !held.has(it.id)), ...rest];
  set({ transcripts: { ...state.transcripts, [id]: { ...cur, items, index: new Map(items.map((it, i) => [it.id, i])), loadingOlder: false, olderFailed: false, more: res.more, lead: res.more ? leading.length : 0 } } });
}

/** Reload a transcript deeper; loadingOlder stays set until it lands, so nothing overlaps it. */
async function openOlder(id: string, limit: number, gen: number | undefined): Promise<void> {
  let res: RpcResult<"sessions.open"> | undefined;
  try {
    res = await rpc.call("sessions.open", { id, limit: Math.min(5000, limit) });
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
  const cur = state.transcripts[id];
  if (!cur || cur.gen !== gen) return;
  if (!res) return set({ transcripts: { ...state.transcripts, [id]: { ...cur, loadingOlder: false, olderFailed: true } } });
  set({ transcripts: { ...state.transcripts, [id]: { ...cur, items: res.items, index: new Map(res.items.map((it, i) => [it.id, i])), more: !!res.more, lead: res.lead, gen: (gen ?? 0) + 1, loadingOlder: false, olderFailed: false } } });
}

/** Fetch a session's subagents (direct children); live ones arrive through events afterwards. */
export async function loadChildren(id: string): Promise<void> {
  // One load per parent: a request while one runs makes it read once more when it ends.
  if (childLoads.has(id)) {
    childAgain.add(id);
    return;
  }
  childLoads.add(id);
  childArrivals.set(id, new Set());
  try {
    // Only a read that nothing interrupted (a removal or rescan) is kept. While the sessions keep
    // changing it reads again until one read stands, pausing two seconds after every ten tries so
    // a busy machine sees a few requests a second at most.
    for (let attempt = 1; ; attempt++) {
      // A parent removed meanwhile has nothing left to show.
      if (attempt > 1 && !state.sessions[id]) return;
      childAgain.delete(id);
      const ok = await loadChildrenOnce(id);
      if (ok && !childAgain.has(id)) return;
      if (attempt % 10 === 0) await new Promise((r) => setTimeout(r, 2000));
    }
  } finally {
    childLoads.delete(id);
    childAgain.delete(id);
    childArrivals.delete(id);
  }
}

async function loadChildrenOnce(id: string): Promise<boolean> {
  {
    const seen = changes;
    const before = new Set(state.children[id] ?? []);
    const found: SessionSummary[] = [];
    let after: string | undefined;
    // Every page (up to 100k subagents, so a runaway session can't loop forever).
    for (let n = 0; n < 200; n++) {
      const res = await rpc.call("sessions.page", { parentId: id, limit: 500, after });
      found.push(...res.sessions);
      if (!res.next || !state.sessions[id]) break;
      after = res.next;
    }
    if (!state.sessions[id]) return true; // the parent itself is gone
    if (changes !== seen) return false;
    const sessions = { ...state.sessions };
    // A summary an event delivered while the pages loaded is newer than the page's copy.
    for (const s of found) if (!sessions[s.id] || sessions[s.id]!.updatedAt < s.updatedAt) sessions[s.id] = s;
    const known = new Set(found.map((s) => s.id));
    // Children added by events during the load stay; ones held from before and not found are gone.
    const extra = [...new Set([...(state.children[id] ?? []).filter((c) => !before.has(c)), ...(childArrivals.get(id) ?? [])])].filter((c) => !known.has(c));
    const ids = [...extra, ...found.map((s) => s.id)].filter((c) => sessions[c]?.parentId === id);
    ids.sort((a, b) => (sessions[b]?.updatedAt ?? 0) - (sessions[a]?.updatedAt ?? 0));
    set({ sessions, children: { ...state.children, [id]: ids } });
    return true;
  }
}

/** Open a model's page in Settings > Models (from a picker or anywhere a model is named). */
export function openModel(key: string, agent?: string): void {
  setView({ kind: "settings", tab: "models", model: key, ...(agent ? { modelAgent: agent } : {}) });
}

export function setView(view: View): void {
  set({ view });
  leaveNarrowSidebar();
  if (view.kind !== "session") history.replaceState(null, "", view.kind === "settings" || view.kind === "harness" || view.kind === "tasks" || view.kind === "library" || view.kind === "art" ? `#${view.kind}` : view.kind === "artifacts" ? `#artifacts${view.id ? `/${view.id}` : ""}` : "#");
}

narrowWindow?.addEventListener("change", (e) => set({ sidebarOpen: !e.matches && sidebarPref() }));

export function toggleSidebar(): void {
  const open = !state.sidebarOpen;
  // On a narrow window this is a passing look; the saved preference is for wide ones.
  if (!narrowWindow?.matches) localStorage.setItem("somnio-sidebar", open ? "1" : "0");
  set({ sidebarOpen: open });
}

/** On a window too narrow for both panes the sidebar covers the main view: picking something there hides it (the saved preference stays). */
export function leaveNarrowSidebar(): void {
  if (state.sidebarOpen && matchMedia("(max-width: 760px)").matches) set({ sidebarOpen: false });
}

/** Shows the sidebar if hidden and focuses its search. */
export function openSearch(): void {
  if (!narrowWindow?.matches) localStorage.setItem("somnio-sidebar", "1");
  set({ sidebarOpen: true, searchNonce: state.searchNonce + 1 });
}

export function agentById(id: string): AgentProfile | undefined {
  return state.agents.find((a) => a.id === id);
}

// Restore the view from the URL hash.
{
  const h = decodeURIComponent(location.hash.slice(1));
  if (h === "settings") state.view = { kind: "settings" };
  else if (h === "harness") state.view = { kind: "harness" };
  else if (h === "tasks") state.view = { kind: "tasks" };
  else if (h === "artifacts" || h.startsWith("artifacts/")) state.view = { kind: "artifacts", id: h.slice("artifacts/".length) || undefined };
  else if (h === "library") state.view = { kind: "library" };
  else if (h === "art") state.view = { kind: "art" };
  else if (h) state.view = { kind: "session", id: h };
}

/** A session's council runs (all runs when no id). */
export async function loadCouncil(sessionId?: string): Promise<void> {
  const runs = await rpc.call("council.list", { sessionId });
  set({ council: { ...state.council, ...Object.fromEntries(runs.map((r) => [r.id, r])) } });
}

/** Coding view: diffs, the changes pane and branch/worktree controls. On unless turned off in Settings. */
export function useCodingView(): boolean {
  return useStore((s) => s.settings?.codingView !== false);
}
