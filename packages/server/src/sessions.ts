import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

import {
  EMPTY_OPTIONS,
  isAutomated,
  sessionMatches,
  type AgentProfile,
  type ContextUsage,
  type CreateSessionParams,
  type Draft,
  type ImageAttachment,
  type PermissionRequest,
  type QuestionRequest,
  type ServerEvent,
  type ServerEvents,
  type SessionOptions,
  type SessionOrigin,
  type SessionPage,
  type SessionQuery,
  type SessionSummary,
  type TranscriptItem,
  type UserResponse,
} from "@somnio/protocol";

import { cachedCatalog, fetchCatalog, mergeModels } from "./catalog.js";
import { estimateContext } from "./context.js";
import { historyRoot } from "./defaults.js";
import { acpDriver } from "./drivers/acp.js";
import { claudeDriver } from "./drivers/claude.js";
import { codexDriver } from "./drivers/codex.js";
import { errorText, type ChildInfo, type Driver, type DriverContext, type DriverSession, type Published, type Sink } from "./drivers/types.js";
import { claudeHistory } from "./history/claude.js";
import { codexHistory } from "./history/codex.js";
import { scanHistory, type CachedSummary, type HistoryEntry, type HistoryReader } from "./history/common.js";
import { geminiHistory } from "./history/gemini.js";
import { opencodeHistory } from "./history/opencode.js";
import { grokHistory } from "./history/grok.js";
import { kimiHistory } from "./history/kimi.js";
import { qwenHistory } from "./history/qwen.js";
import { buildEnv, resolveCommand } from "./proc.js";
import type { Store } from "./store.js";
import { firstLine } from "./toolinfo.js";

/** One key per file whichever way it is named (links resolved, case folded on Windows). */
const storeKeys = new Map<string, string>();
function storeKey(file: string): string {
  let key = storeKeys.get(file);
  if (key) return key;
  try {
    key = fs.realpathSync.native(file);
  } catch {
    key = path.resolve(file);
  }
  key = `store=${process.platform === "win32" ? key.toLowerCase() : key}`;
  storeKeys.set(file, key);
  return key;
}

export const DRIVERS: Record<string, Driver> = { claude: claudeDriver, codex: codexDriver, acp: acpDriver };
const READERS: Record<string, HistoryReader> = { claude: claudeHistory, codex: codexHistory, gemini: geminiHistory, opencode: opencodeHistory, qwen: qwenHistory, kimi: kimiHistory, grok: grokHistory };

interface Pending {
  /** Session showing the card (a subagent's own session, or the owner). */
  sessionId: string;
  /** Top-level session whose driver asked. */
  ownerId: string;
  /** Owner driver generation that asked; the request dies with it. */
  gen: number;
  itemId: string;
  kind: "permission" | "question";
  optionIds?: string[];
  resolve: (r: UserResponse) => void;
}

interface Session {
  summary: SessionSummary;
  items: TranscriptItem[];
  index: Map<string, number>;
  options: SessionOptions;
  driver?: DriverSession;
  /** Children keyed by the driver's child key. */
  children: Map<string, string>;
  logs: string[];
  /** True once items are in memory (history sessions load lazily). */
  loaded: boolean;
  /** Not persisted (history entries that were only opened). */
  ephemeral?: boolean;
  /** Bumped whenever a driver starts or stops; output from older drivers is dropped. */
  gen?: number;
  /** Set once deleted: nothing may write, persist or start on this record again. */
  removed?: boolean;
  /** Starts (and env restarts) run one at a time, in order. Close and delete never wait on it. */
  op: Promise<unknown>;
  /** Bumped by close and delete: a start requested before that never runs or publishes. */
  life: number;
  /** The start in progress; concurrent callers share its outcome. */
  starting?: Promise<boolean>;
  /** Generation of the startup in progress, if any. */
  startGen?: number;
  /** A first prompt that has not been dispatched yet; `returned` once it was handed back to the composer. */
  draft?: Draft & { returned?: boolean };
  /** Sends being dispatched by item id, so a retried frame shares the original's outcome. */
  inflight: Map<string, Promise<void>>;
  /** Source conversation of a fork that has no native id of its own yet. */
  forkOf?: string;
  /** Child keys the user deleted; the parent's driver can't recreate them. */
  deadKeys?: Set<string>;
  /** Teardown of a detached driver still in progress; the next start waits for it. */
  closing?: Promise<void>;
  /** Revision of the vendor history entry the items were read from. */
  historyRev?: string;
  /** Latest request per setting, so an older answer can't overwrite a newer choice. */
  setSeq: Record<string, number>;
}

/** Reversible, filename-safe encoding of a driver's child key (per UTF-16 unit, so nothing collapses). */
export function encodeKey(key: string): string {
  let out = "";
  for (let i = 0; i < key.length; i++) {
    const c = key[i]!;
    out += /[A-Za-z0-9_.-]/.test(c) ? c : `%${key.charCodeAt(i).toString(16).padStart(4, "0")}`;
  }
  return out;
}

export function decodeKey(enc: string): string {
  return enc.replace(/%([0-9a-f]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

function record(summary: SessionSummary, items: TranscriptItem[] = [], extra: Partial<Session> = {}): Session {
  return {
    summary,
    items,
    index: new Map(items.map((it, i) => [it.id, i])),
    options: { ...EMPTY_OPTIONS },
    children: new Map(),
    logs: [],
    loaded: true,
    op: Promise.resolve(),
    life: 0,
    inflight: new Map(),
    setSeq: {},
    ...extra,
  };
}

const NOOP_SINK = (sessionId: string): Sink => ({
  sessionId,
  upsert: () => undefined,
  appendText: () => undefined,
  patchSummary: () => undefined,
  getItem: () => undefined,
});

type Emit = <E extends ServerEvent>(event: E, data: ServerEvents[E]) => void;

/** Sign-in output (codes, signed URLs) is live-only: never written to disk, never revived on load. */
function retireSignIn(it: TranscriptItem): TranscriptItem {
  return it.type === "signin" ? { ...it, text: "", state: it.state === "active" ? "cancelled" : it.state } : it;
}

/** Sidebar order: pinned first, then newest, then id (so the order is total and cursors are exact). */
function listOrder(a: Pick<SessionSummary, "pinned" | "updatedAt" | "id">, b: Pick<SessionSummary, "pinned" | "updatedAt" | "id">): number {
  return Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function encodeCursor(s: SessionSummary): string {
  return JSON.stringify([s.pinned ? 1 : 0, s.updatedAt, s.id]);
}

function decodeCursor(c: string | undefined): Pick<SessionSummary, "pinned" | "updatedAt" | "id"> | undefined {
  if (!c) return undefined;
  try {
    const [p, t, id] = JSON.parse(c);
    if (typeof t === "number" && typeof id === "string") return { pinned: !!p, updatedAt: t, id };
  } catch {
    /* a malformed cursor starts from the top */
  }
  return undefined;
}

/** Bump when a reader's summaries change shape or meaning (2: recency from the last message, not mtime). */
const HISTORY_CACHE_VERSION = 3;

export class SessionManager extends EventEmitter {
  private sessions = new Map<string, Session>();
  private history = new Map<string, HistoryEntry>();
  private pending = new Map<string, Pending>();
  private historyScan: Promise<{ changed: SessionSummary[]; removed: string[] }> | null = null;
  private historyCache = new Map<string, CachedSummary>();
  private historyCacheLoaded = false;
  private opening = new Map<string, Promise<Session>>();
  /** Ids being deleted: nothing may open, promote or recreate them meanwhile. */
  private deleting = new Set<string>();
  /** Deletes in progress by id; a second call joins the first. */
  private deletes = new Map<string, Promise<void>>();
  /** Disk work a delete could not finish, keyed by the id it was asked for; deleting again retries it. */
  private undeleted = new Map<string, Set<string>>();
  driverOverrides: Partial<Record<string, Driver>> = {};

  constructor(private readonly store: Store) {
    super();
    for (const s of store.loadSessions()) {
      const summary = { ...s.summary };
      if (summary.live || ["running", "starting", "awaiting", "idle"].includes(summary.status)) {
        summary.live = false;
        summary.status = "closed";
      }
      const raw = s.items ?? [];
      const items = raw.map(retireSignIn);
      const scrubbed = items.some((it, i) => it !== raw[i]);
      // An unsent first prompt survives a restart, as a draft handed back to the composer.
      const draft = s.draft ? { ...s.draft, returned: true } : undefined;
      this.sessions.set(summary.id, record(summary, items, { options: s.options ?? { ...EMPTY_OPTIONS }, forkOf: s.forkOf, draft }));
      // Rewrite files that still hold sign-in output from before it was kept off disk.
      if (scrubbed) this.persist(this.sessions.get(summary.id)!);
    }
    for (const s of this.sessions.values()) {
      if (s.summary.parentId) {
        const parent = this.sessions.get(s.summary.parentId);
        const key = decodeKey(s.summary.id.slice(s.summary.parentId.length + 1));
        parent?.children.set(key, s.summary.id);
      }
    }
  }

  private listMemo: SessionSummary[] | null = null;
  private emitEvent: Emit = (event, data) => {
    if (event === "session.summary" || event === "session.removed") this.listMemo = null;
    this.emit("event", event, data);
  };

  // -------------------------------------------------------------------------
  // Listing
  // -------------------------------------------------------------------------

  list(): SessionSummary[] {
    const out: SessionSummary[] = [];
    for (const s of this.sessions.values()) if (!s.ephemeral) out.push(s.summary);
    const taken = this.nativeTaken();
    const owners = this.ownersByNative();
    for (const h of this.history.values()) if (this.listable(h, taken)) out.push(this.historySummary(h, owners));
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** list(), memoized until a summary changes or history is rescanned (paging and search call it often). */
  private catalog(): SessionSummary[] {
    return (this.listMemo ??= this.list());
  }

  /** One page of the list: matching top-level rows (and ancestors of matching subagents), newest first, with their subagents. */
  page(q: SessionQuery & { after?: string; limit?: number }): SessionPage {
    const all = this.catalog();
    const origins = new Set<SessionOrigin>();
    const agents = new Set<string>();
    for (const s of all) {
      origins.add(s.origin);
      agents.add(s.agentId);
    }
    const byId = new Map(all.map((s) => [s.id, s]));
    const keep = new Set<string>();
    const query = { ...q, query: q.query?.trim().toLowerCase() || undefined };
    for (const s of all) {
      if (!sessionMatches(s, query)) {
        // Subagents are left out of the list, but one whose parent is unknown is listed on its own
        // (nothing else would reach it), and a search finds the session whose subagent matches.
        if (q.subagents !== false || s.kind !== "subagent" || q.parentId !== undefined || !sessionMatches(s, { ...query, subagents: undefined })) continue;
        // The highest known ancestor: a top-level session, or the head of a branch whose parent is gone.
        let top: SessionSummary = s;
        for (let depth = 0; top.kind === "subagent" && top.parentId && byId.has(top.parentId) && depth < 32; depth++) top = byId.get(top.parentId)!;
        if (top.kind === "subagent") {
          // A branch head found through a descendant passes the list filters itself.
          if (top === s || (query.query && sessionMatches(top, { ...query, query: undefined, subagents: undefined }) && !(!q.automated && isAutomated(top) && !top.live))) keep.add(top.id);
        } else if (query.query && sessionMatches(top, { ...query, query: undefined }) && !(!q.automated && isAutomated(top) && !top.live)) keep.add(top.id);
        continue;
      }
      // A parent's own subagents are listed flat, without the parent.
      if (q.parentId !== undefined) {
        keep.add(s.id);
        continue;
      }
      // A match keeps its ancestors, so the tree stays intact, unless one of them is a hidden automated run.
      const chain: string[] = [];
      let hidden = false;
      for (let cur: SessionSummary | undefined = s, depth = 0; cur && !keep.has(cur.id) && depth < 32; cur = cur.parentId ? byId.get(cur.parentId) : undefined, depth++) {
        if (cur !== s && !q.automated && isAutomated(cur) && !cur.live) hidden = true;
        chain.push(cur.id);
      }
      if (!hidden) for (const id of chain) keep.add(id);
    }
    const children = new Map<string, SessionSummary[]>();
    const roots: SessionSummary[] = [];
    for (const s of all) {
      if (!keep.has(s.id)) continue;
      if (s.parentId && keep.has(s.parentId)) {
        const list = children.get(s.parentId) ?? [];
        list.push(s);
        children.set(s.parentId, list);
      } else roots.push(s);
    }
    roots.sort(listOrder);
    // Keyset paging: the page starts after the last row the client has, wherever that row is now.
    let start = 0;
    const cursor = decodeCursor(q.after);
    if (cursor) {
      start = roots.findIndex((r) => listOrder(r, cursor) > 0);
      if (start < 0) start = roots.length;
    }
    const limit = Math.min(500, Math.max(1, Math.floor(q.limit ?? 50)));
    const slice = roots.slice(start, start + limit);
    const out: SessionSummary[] = [];
    const add = (s: SessionSummary, depth: number) => {
      out.push(s);
      if (depth < 32) for (const c of children.get(s.id) ?? []) add(c, depth + 1);
    };
    for (const r of slice) add(r, 0);
    const last = slice[slice.length - 1];
    return { sessions: out, total: roots.length, next: last && start + limit < roots.length ? encodeCursor(last) : undefined, origins: [...origins], agents: [...agents] };
  }

  /**
   * The databases a profile's CLI writes, for CLIs that keep every session in one shared store
   * (OpenCode, which the OpenCode and OpenRouter profiles both run). Keyed by real file path.
   */
  private storesOf(agentId: string): string[] {
    const memo = this.storeMemo.get(agentId);
    if (memo) return memo;
    const stores = this.computeStores(agentId);
    this.storeMemo.set(agentId, stores);
    return stores;
  }
  /** History entries last published to clients, with the parent each was shown under. */
  private published = new Map<string, string | undefined>();
  /** Reset whenever ownership is recomputed, so profile edits are picked up. */
  private storeMemo = new Map<string, string[]>();

  private computeStores(agentId: string): string[] {
    const agent = this.store.agent(agentId);
    if (!agent) return [];
    const cli = path.basename(agent.command || "").replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
    const format = agent.historyFormat ?? (READERS[cli] ? cli : null);
    if (!format || !READERS[format]?.summarizeAll) return [];
    const root = path.resolve(agent.historyDir || historyRoot(format as any, buildEnv(this.store.settings().env, agent.env)));
    try {
      // A folder holds the default database and per-channel ones (the reader's own file rule).
      const files = fs.statSync(root).isDirectory() ? fs.readdirSync(root).filter((f) => /^opencode.*\.db$/.test(f)).map((f) => path.join(root, f)) : [root];
      return files.map(storeKey);
    } catch {
      return [];
    }
  }

  /** Whether a history entry comes from a store that another profile's Somnio record also writes. */
  private sameStore(h: HistoryEntry, agentId: string): boolean {
    return !!h.path && this.storesOf(agentId).includes(storeKey(h.path));
  }

  /** Managed top-level records by native id (built per listing pass, or per call outside one). */
  private ownersByNative(): Map<string, Session[]> {
    const index = new Map<string, Session[]>();
    for (const s of this.sessions.values()) {
      if (s.ephemeral || s.summary.kind !== "top" || !s.summary.nativeId) continue;
      const list = index.get(s.summary.nativeId) ?? [];
      list.push(s);
      index.set(s.summary.nativeId, list);
    }
    return index;
  }

  /** A top-level history entry that a different managed record (this profile's, or a store-sharing one's) owns. */
  private claimed(h: HistoryEntry): boolean {
    if (h.kind !== "top" || !h.nativeId) return false;
    // Fresh store identities for each check: a profile or link may have changed since the last pass.
    this.storeMemo.clear();
    storeKeys.clear();
    for (const s of this.sessions.values()) {
      if (s.ephemeral || s.summary.id === h.id || s.summary.kind !== "top" || s.summary.nativeId !== h.nativeId) continue;
      if (s.summary.agentId === h.agentId || this.sameStore(h, s.summary.agentId)) return true;
    }
    return false;
  }

  private nativeTaken(): Set<string> {
    // Recomputed per ownership pass, so a retargeted link or edited profile is seen on the next refresh.
    this.storeMemo.clear();
    storeKeys.clear();
    const taken = new Set<string>();
    for (const s of this.sessions.values()) {
      if (s.ephemeral || !s.summary.nativeId) continue;
      taken.add(`${s.summary.agentId}:${s.summary.nativeId}:${s.summary.kind}`);
      taken.add(`#${s.summary.nativeId}`);
      // By database as well: profiles running the same CLI share its store, and a session Somnio
      // owns is not listed again under the other profile.
      for (const store of this.storesOf(s.summary.agentId)) taken.add(`${store}:${s.summary.nativeId}:${s.summary.kind}`);
    }
    return taken;
  }

  /** A history entry is listed unless a Somnio record owns it or the user deleted it. */
  private listable(h: HistoryEntry, taken: Set<string>): boolean {
    const own = this.sessions.get(h.id);
    if (own && !own.ephemeral) return false;
    // The store key (a realpath) is only worth resolving when some managed record has this native id.
    if (h.kind === "top" && taken.has(`#${h.nativeId}`) && (taken.has(`${h.agentId}:${h.nativeId}:top`) || (!!h.path && taken.has(`${storeKey(h.path)}:${h.nativeId}:top`)))) return false;
    return !this.hiddenEntry(h);
  }

  private hiddenEntry(h: HistoryEntry, depth = 0): boolean {
    if (this.store.isHidden(h.id)) return true;
    if (h.kind === "top") return !!h.nativeId && this.store.isHidden(`n:${h.agentId}:${h.nativeId}`);
    if (!h.parentId || depth >= 8) return false;
    // The parent's own tombstones count even when the parent entry is gone from the map.
    if (this.store.isHidden(h.parentId)) return true;
    const prefix = `h:${h.agentId}:`;
    if (h.parentId.startsWith(prefix) && this.store.isHidden(`n:${h.agentId}:${h.parentId.slice(prefix.length)}`)) return true;
    const parent = this.history.get(h.parentId);
    return !!parent && this.hiddenEntry(parent, depth + 1);
  }

  private static rev(h: HistoryEntry): string {
    return `${h.rev ?? ""}|${h.updatedAt}|${h.path}|${h.title}`;
  }

  private historySummary(h: HistoryEntry, owners?: Map<string, Session[]>): SessionSummary {
    // The parent may be owned by a Somnio record of this profile, or of another profile sharing the store.
    const parentNative = h.parentId?.replace(/^h:[^:]+:/, "");
    if (parentNative && !owners) {
      // Outside a listing pass: store identities may have changed since the last one.
      this.storeMemo.clear();
      storeKeys.clear();
    }
    const somnioTwin = parentNative ? (owners ?? this.ownersByNative()).get(parentNative)?.find((s) => s.summary.agentId === h.agentId || this.sameStore(h, s.summary.agentId)) : undefined;
    return {
      id: h.id,
      agentId: h.agentId,
      nativeId: h.nativeId,
      title: h.title,
      cwd: h.cwd,
      origin: h.origin,
      originDetail: h.originDetail,
      kind: h.kind,
      parentId: somnioTwin ? somnioTwin.summary.id : h.parentId,
      createdAt: h.createdAt,
      updatedAt: h.updatedAt,
      status: "history",
      model: h.model,
      live: false,
      historyPath: h.path,
    };
  }

  /** Scan every enabled agent's on-disk history. Concurrent calls share one scan. Returns what changed. */
  refreshHistory(): Promise<{ changed: SessionSummary[]; removed: string[] }> {
    this.historyScan ??= this.doScan().finally(() => {
      this.historyScan = null;
    });
    return this.historyScan;
  }

  private get cachePath(): string {
    return path.join(this.store.dataDir, "history-cache.json");
  }

  private loadCache(): void {
    if (this.historyCacheLoaded) return;
    this.historyCacheLoaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cachePath, "utf8")) as { v?: number; files?: Record<string, CachedSummary> };
      // A cache from another reader version is dropped, so changed summaries are re-read.
      if (raw.v === HISTORY_CACHE_VERSION && raw.files) for (const [k, v] of Object.entries(raw.files)) this.historyCache.set(k, v);
    } catch {
      /* no cache yet */
    }
  }

  private saveCache(): void {
    try {
      const tmp = `${this.cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: HISTORY_CACHE_VERSION, files: Object.fromEntries(this.historyCache) }));
      fs.renameSync(tmp, this.cachePath);
    } catch (e) {
      console.warn(`[somnio] could not save history cache: ${errorText(e)}`);
    }
  }

  private async doScan(): Promise<{ changed: SessionSummary[]; removed: string[] }> {
    const settings = this.store.settings();
    const before = this.history;
    const next = new Map<string, HistoryEntry>();
    if (settings.scanHistory) {
      this.loadCache();
      const seenRoots = new Set<string>();
      const seenFiles = new Set<string>();
      for (const agent of this.store.agents()) {
        if (!agent.enabled) continue;
        const format = agent.historyFormat ?? (agent.driver === "claude" ? "claude" : agent.driver === "codex" ? "codex" : "none");
        if (format === "none") continue;
        const reader = READERS[format];
        if (!reader) continue;
        const env = buildEnv(settings.env, agent.env);
        const root = agent.historyDir || historyRoot(format, env);
        if (seenRoots.has(root) || !fs.existsSync(root)) continue;
        seenRoots.add(root);
        try {
          // Cached summaries are keyed by path; the agent id is re-applied in case the profile changed.
          for (const e of await scanHistory(reader, root, agent.id, this.historyCache, 48, seenFiles)) {
            const fixed = e.agentId === agent.id ? e : { ...e, agentId: agent.id, id: e.id.replace(/^h:[^:]+:/, `h:${agent.id}:`), parentId: e.parentId?.replace(/^h:[^:]+:/, `h:${agent.id}:`) };
            next.set(fixed.id, fixed);
          }
        } catch (e) {
          console.warn(`[somnio] history scan failed for ${agent.id}: ${errorText(e)}`);
        }
      }
      for (const k of [...this.historyCache.keys()]) if (!seenFiles.has(k)) this.historyCache.delete(k);
      this.saveCache();
    }
    this.history = next;
    this.listMemo = null;
    const changed: SessionSummary[] = [];
    const removed: string[] = [];
    const taken = this.nativeTaken();
    // What clients were last shown, so a change of ownership or of resolved parent is published
    // even when the entry itself did not change.
    const shown = new Map<string, string | undefined>();
    const owners = this.ownersByNative();
    for (const [id, h] of next) {
      // Entries owned by a Somnio record are never broadcast: that would hide a live session's controls.
      if (!this.listable(h, taken)) continue;
      const summary = this.historySummary(h, owners);
      shown.set(id, summary.parentId);
      const old = before.get(id);
      if (!old || old.updatedAt !== h.updatedAt || old.title !== h.title || old.model !== h.model || old.cwd !== h.cwd || old.origin !== h.origin || old.originDetail !== h.originDetail || old.kind !== h.kind || !this.published.has(id) || this.published.get(id) !== summary.parentId) changed.push(summary);
    }
    // Whatever clients were shown and no longer should be goes, unless a managed record owns that very id.
    for (const id of this.published.keys()) {
      const own = this.sessions.get(id);
      if (!shown.has(id) && !(own && !own.ephemeral)) removed.push(id);
    }
    this.published = shown;
    return { changed, removed };
  }

  // -------------------------------------------------------------------------
  // Session records
  // -------------------------------------------------------------------------

  private get(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Unknown session ${id}`);
    return s;
  }

  /** True while this exact record is the one the manager holds. */
  private current(s: Session): boolean {
    return !s.removed && this.sessions.get(s.summary.id) === s;
  }

  private persist(s: Session): void {
    if (s.ephemeral || !this.current(s)) return;
    this.store.saveSession(s.summary.id, () => ({
      summary: s.summary,
      items: s.items.map(retireSignIn),
      options: s.options,
      forkOf: s.summary.nativeId ? undefined : s.forkOf,
      draft: s.draft ? { id: s.draft.id, text: s.draft.text, images: s.draft.images } : undefined,
    }));
  }

  /** Write the record now instead of after the debounce; throws when it could not be written. */
  private persistNow(s: Session): void {
    if (s.ephemeral || !this.current(s)) return;
    this.persist(s);
    if (!this.store.flushSession(s.summary.id)) throw new Error("Could not save the session to disk");
  }

  private patch(s: Session, patch: Partial<SessionSummary>, touch = true): void {
    if (!this.current(s)) return;
    const before = s.summary;
    s.summary = { ...before, ...patch, ...(touch ? { updatedAt: Date.now() } : {}) };
    if (s.summary.status === "running" && this.hasPendingFor(s.summary.id)) s.summary.status = "awaiting";
    this.emitEvent("session.summary", s.summary);
    this.persist(s);
  }

  private hasPendingFor(sessionId: string): boolean {
    for (const p of this.pending.values()) if (p.sessionId === sessionId) return true;
    return false;
  }

  private upsertItem(s: Session, item: TranscriptItem): void {
    if (!this.current(s)) return;
    const i = s.index.get(item.id);
    if (i !== undefined && item.type === "plan" && i !== s.items.length - 1) {
      // A plan lives where it was last updated, so a paged open (which shows the newest items) has it.
      s.items.splice(i, 1);
      s.items.push(item);
      s.index = new Map(s.items.map((it, n) => [it.id, n]));
    } else if (i === undefined) {
      s.index.set(item.id, s.items.length);
      s.items.push(item);
    } else s.items[i] = item;
    this.emitEvent("session.item", { sessionId: s.summary.id, item });
    if (item.type === "user" && (!s.summary.title || s.summary.title === "New session")) this.patch(s, { title: firstLine(item.text) || s.summary.title });
    else this.persist(s);
  }

  private appendText(s: Session, itemId: string, kind: "assistant" | "thinking" | "tool-output", text: string, parentToolId?: string): void {
    if (!text || !this.current(s)) return;
    const i = s.index.get(itemId);
    if (i === undefined) {
      if (kind === "tool-output") return;
      const item: TranscriptItem = { type: kind, id: itemId, text, at: Date.now(), parentToolId };
      s.index.set(itemId, s.items.length);
      s.items.push(item);
      this.emitEvent("session.item", { sessionId: s.summary.id, item });
    } else {
      const cur = s.items[i]!;
      if ((cur.type === "assistant" || cur.type === "thinking") && kind !== "tool-output") s.items[i] = { ...cur, text: cur.text + text };
      else if (cur.type === "tool" && kind === "tool-output") s.items[i] = { ...cur, output: (cur.output ?? "") + text };
      else return;
      this.emitEvent("session.delta", { sessionId: s.summary.id, itemId, kind, text, parentToolId });
    }
    this.persist(s);
  }

  /** A driver's view of one record. Every write checks both the record and the owner's generation. */
  private makeSink(s: Session, owner: Session, gen: number): Sink {
    const mgr = this;
    const stale = () => owner.gen !== gen || !mgr.current(owner) || !mgr.current(s);
    return {
      get sessionId() {
        return s.summary.id;
      },
      upsert: (item) => {
        if (!stale()) mgr.upsertItem(s, item);
      },
      appendText: (itemId, kind, text, parentToolId) => {
        if (!stale()) mgr.appendText(s, itemId, kind, text, parentToolId);
      },
      patchSummary: (p) => {
        if (stale()) return;
        mgr.patch(s, p);
        // The driver reports its process gone: requests it asked can no longer be answered.
        if (s === owner && p.live === false) mgr.cancelPending(owner.summary.id, gen);
      },
      getItem: (itemId) => {
        const i = s.index.get(itemId);
        return i === undefined ? undefined : s.items[i];
      },
    };
  }

  private childSession(parent: Session, key: string, info: ChildInfo): Session {
    const existing = parent.children.get(key);
    if (existing && this.sessions.has(existing)) return this.sessions.get(existing)!;
    const id = `${parent.summary.id}~${encodeKey(key)}`;
    const loaded = this.sessions.get(id);
    if (loaded && !loaded.removed) {
      parent.children.set(key, id);
      return loaded;
    }
    const now = Date.now();
    const child: Session = record({
        id,
        agentId: parent.summary.agentId,
        nativeId: info.nativeId,
        title: info.title,
        cwd: parent.summary.cwd,
        origin: parent.summary.origin,
        kind: "subagent",
        parentId: parent.summary.id,
        createdAt: now,
        updatedAt: now,
        status: "running",
        model: info.model,
        live: false,
      });
    this.sessions.set(id, child);
    parent.children.set(key, id);
    this.emitEvent("session.summary", child.summary);
    this.persist(child);
    return child;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  private profile(agentId: string): AgentProfile {
    const p = this.store.agent(agentId);
    if (!p) throw new Error(`Unknown agent ${agentId}`);
    return p;
  }

  private driverFor(profile: AgentProfile): Driver {
    const d = this.driverOverrides[profile.id] ?? this.driverOverrides[profile.driver] ?? DRIVERS[profile.driver];
    if (!d) throw new Error(`No driver for ${profile.driver}`);
    return d;
  }

  /** Run a start-type operation after every earlier one on this record has settled. */
  private lock<T>(s: Session, fn: () => Promise<T>): Promise<T> {
    const run = s.op.then(fn);
    s.op = run.catch(() => undefined);
    return run;
  }

  /** True while the record is current and still on generation `gen`. */
  private owns(s: Session, gen: number | undefined): boolean {
    return this.current(s) && s.gen === gen;
  }

  /**
   * Starts the session's driver. Call only inside `lock`. Resolves false when the session was
   * closed, deleted or restarted meanwhile; rejects (after publishing the error) when it failed.
   */
  private async startDriver(s: Session, opts: { resume?: string; fork?: boolean } = {}): Promise<boolean> {
    if (!this.current(s)) throw new Error("Session deleted");
    const gen = (s.gen = (s.gen ?? 0) + 1);
    s.startGen = gen;
    let driver: DriverSession | undefined;
    let name = s.summary.agentId;
    try {
      const profile = this.profile(s.summary.agentId);
      name = profile.name;
      const settings = this.store.settings();
      const env = buildEnv(settings.env, profile.env, s.summary.env);
      if (profile.driver !== "claude" && !resolveCommand(profile.command, env)) throw Object.assign(new Error(`${profile.command || profile.name} is not installed or not on PATH`), { bare: true });
      const sink = this.makeSink(s, s, gen);
      const mgr = this;
      const ctx: DriverContext = Object.assign(Object.create(null), sink, {
        get sessionId() {
          return s.summary.id;
        },
        profile,
        cwd: s.summary.cwd,
        env,
        model: s.summary.model,
        mode: s.summary.mode,
        effort: s.summary.effort,
        resumeNativeId: opts.resume,
        fork: opts.fork,
        hasTranscript: s.items.some((it) => it.type === "user" || it.type === "assistant"),
        setOptions: (p: Partial<SessionOptions>) => {
          if (!mgr.owns(s, gen)) return;
          // A live catalog (e.g. every OpenRouter model) extends whatever the CLI itself lists.
          if (p.models && profile.modelsUrl) p = { ...p, models: mergeModels(p.models, cachedCatalog(profile.modelsUrl, profile.modelPrefix)) };
          s.options = { ...s.options, ...p };
          mgr.emitEvent("session.options", { sessionId: s.summary.id, options: s.options });
          mgr.persist(s);
        },
        child: (key: string, info: ChildInfo) => {
          const dead = NOOP_SINK(`${s.summary.id}~${encodeKey(key)}`);
          if (!mgr.owns(s, gen) || s.deadKeys?.has(key)) return dead;
          return mgr.makeSink(mgr.childSession(s, key, info), s, gen);
        },
        ask: (req: { kind: "permission"; request: PermissionRequest } | { kind: "question"; request: QuestionRequest }, target?: Sink) => {
          const t = target ? mgr.sessions.get(target.sessionId) : s;
          return mgr.ask(t ?? s, s, gen, req);
        },
        log: (message: string) => {
          if (!mgr.owns(s, gen)) return;
          // eslint-disable-next-line no-control-regex
          s.logs.push(message.replace(/\u001b\[[0-9;]*m/g, ""));
          if (s.logs.length > 300) s.logs.splice(0, s.logs.length - 300);
        },
        retireRequests: () => mgr.cancelPending(s.summary.id, gen),
      }) as DriverContext;
      this.patch(s, { status: "starting", live: true, error: undefined });
      driver = this.driverFor(profile).create(ctx);
      s.driver = driver;
      if (profile.modelsUrl) {
        void fetchCatalog(profile.modelsUrl, profile.modelPrefix).then(
          (catalog) => {
            if (!this.owns(s, gen)) return;
            s.options = { ...s.options, models: mergeModels(s.options.models, catalog) };
            this.emitEvent("session.options", { sessionId: s.summary.id, options: s.options });
            this.persist(s);
          },
          () => undefined,
        );
      }
      await driver.start();
      if (!this.owns(s, gen)) {
        await driver.close().catch(() => undefined);
        return false;
      }
      if (s.summary.status === "starting") this.patch(s, { status: "idle" });
      return true;
    } catch (e) {
      // Closed, deleted or restarted while starting (e.g. during a sign-in): that outcome stands.
      if (!this.owns(s, gen)) {
        await driver?.close().catch(() => undefined);
        return false;
      }
      // Retire this generation so nothing the failed driver still emits lands anywhere.
      s.gen = gen + 1;
      if (s.driver === driver) s.driver = undefined;
      this.cancelPending(s.summary.id);
      const tail = s.logs.slice(-6).join("\n");
      const text = (e as { bare?: boolean })?.bare ? errorText(e) : `${name} could not start: ${errorText(e)}${tail ? `\n${tail}` : ""}`;
      this.upsertItem(s, { type: "notice", id: `start-${Date.now()}`, level: "error", text, at: Date.now() });
      this.patch(s, { status: "error", live: false, error: errorText(e) });
      await driver?.close().catch(() => undefined);
      throw new Error(text);
    } finally {
      if (s.startGen === gen) s.startGen = undefined;
    }
  }

  /** How a record that isn't live would be started: resume its own conversation, or make its pending fork. */
  private startOpts(s: Session): { resume?: string; fork?: boolean } {
    if (s.summary.nativeId) return { resume: s.summary.nativeId };
    if (s.forkOf) return { resume: s.forkOf, fork: true };
    return {};
  }

  /**
   * Start the driver unless one is already live. Concurrent callers share one attempt and its outcome.
   * A close or delete after the call cancels it (resolves false) even if it is still queued.
   */
  private ensureStarted(s: Session, overrides: { model?: string; mode?: string; env?: Record<string, string> } = {}): Promise<boolean> {
    if (s.starting) return s.starting;
    const life = s.life;
    if (s.summary.kind === "subagent") return Promise.reject(new Error("Subagent sessions are read-only; resume the parent session instead"));
    const p = this.lock(s, async () => {
      if (!this.current(s)) throw new Error("Session deleted");
      if (s.life !== life) return false;
      if (s.driver && s.summary.live) return true;
      // A detached driver may still be closing the same vendor conversation: let it finish first.
      await s.closing;
      if (!this.current(s)) throw new Error("Session deleted");
      if (s.life !== life) return false;
      // Overrides apply only to a start that actually happens, never to a live process.
      if (overrides.model !== undefined) s.summary.model = overrides.model || undefined;
      if (overrides.mode !== undefined) s.summary.mode = overrides.mode || undefined;
      if (overrides.env !== undefined) s.summary.env = overrides.env;
      return this.startDriver(s, this.startOpts(s));
    }).finally(() => {
      if (s.starting === p) s.starting = undefined;
    });
    s.starting = p;
    return p;
  }

  private ask(target: Session, owner: Session, gen: number, req: { kind: "permission"; request: PermissionRequest } | { kind: "question"; request: QuestionRequest }): Promise<UserResponse> {
    // A request from a retired driver generation is answered "cancel" without showing anything.
    if (!this.owns(owner, gen) || !this.current(target)) return Promise.resolve({ kind: "cancel" });
    const requestId = `${req.request.requestId}#${randomUUID().slice(0, 8)}`;
    const itemId = `ask:${requestId}`;
    const item: TranscriptItem =
      req.kind === "permission"
        ? { type: "permission", id: itemId, request: { ...req.request, requestId }, at: Date.now() }
        : { type: "question", id: itemId, request: { ...req.request, requestId }, at: Date.now() };
    return new Promise<UserResponse>((resolve) => {
      this.pending.set(requestId, {
        sessionId: target.summary.id,
        ownerId: owner.summary.id,
        gen,
        itemId,
        kind: req.kind,
        optionIds: req.kind === "permission" ? req.request.options.map((o) => o.id) : undefined,
        resolve,
      });
      this.upsertItem(target, item);
      this.patch(target, { status: "awaiting" });
      if (target !== owner) this.patch(owner, { status: "awaiting" });
    });
  }

  async create(params: CreateSessionParams): Promise<SessionSummary> {
    const profile = this.profile(params.agentId);
    const now = Date.now();
    const id = `s_${now.toString(36)}${randomUUID().slice(0, 6)}`;
    const s = record({
      id,
      agentId: profile.id,
      title: params.title || (params.prompt ? firstLine(params.prompt) : "New session"),
      cwd: params.cwd,
      origin: "somnio",
      kind: "top",
      createdAt: now,
      updatedAt: now,
      status: "starting",
      model: params.model || profile.defaultModel || undefined,
      mode: params.mode || profile.defaultMode || undefined,
      effort: params.effort || profile.defaultEffort || undefined,
      env: params.env && Object.keys(params.env).length ? params.env : undefined,
      live: false,
    });
    const hasPrompt = !!(params.prompt || params.images?.length);
    // The first prompt is held as a draft until it is dispatched, and handed back if it never is.
    if (hasPrompt) s.draft = { id: `d_${randomUUID().slice(0, 8)}`, text: params.prompt ?? "", images: params.images?.length ? params.images : undefined };
    this.sessions.set(id, s);
    // An acknowledged first prompt is on disk before anything else happens; if it can't be, nothing happens.
    if (s.draft) {
      try {
        this.persistNow(s);
      } catch (e) {
        this.sessions.delete(id);
        throw e;
      }
    }
    try {
      const settings = this.store.settings();
      const recent = [params.cwd, ...settings.recentCwds.filter((c) => c !== params.cwd)].slice(0, 12);
      this.store.saveSettings({ recentCwds: recent, defaultAgentId: profile.id });
    } catch (e) {
      // Recents are a convenience: the session is already committed, so it goes ahead.
      console.warn(`[somnio] could not save settings: ${errorText(e)}`);
    }
    this.emitEvent("session.summary", s.summary);
    this.ensureStarted(s).then(
      (ok) => {
        const draft = s.draft;
        if (!draft || draft.returned) return;
        if (!ok) return this.returnDraft(s);
        // Dispatched straight to the driver this startup produced, never through a restart.
        try {
          this.dispatch(s, draft.text, draft.images, `u_${draft.id}`, true);
        } catch (e) {
          this.returnDraft(s);
          this.fail(s, e, s.gen);
        }
      },
      () => this.returnDraft(s)
    );
    return s.summary;
  }

  /** Hand an undispatched first prompt back to the composer (once). */
  private returnDraft(s: Session): void {
    if (!s.draft || s.draft.returned || !this.current(s)) return;
    s.draft = { ...s.draft, returned: true };
    const { returned: _r, ...draft } = s.draft;
    this.emitEvent("session.draft", { sessionId: s.summary.id, draft });
  }

  /** Publish a failure, unless a newer generation (or a delete) owns the record by now. */
  private fail(s: Session, e: unknown, gen: number | undefined): void {
    if (!this.owns(s, gen)) return;
    this.upsertItem(s, { type: "notice", id: `err-${Date.now()}`, level: "error", text: errorText(e), at: Date.now() });
    this.patch(s, { status: s.driver && s.summary.live ? "idle" : "error" });
  }

  async open(id: string, limit?: number): Promise<{ summary: SessionSummary; items: TranscriptItem[]; options: SessionOptions; draft?: Draft; more?: boolean; lead?: number }> {
    const s = await this.load(id);
    // Only a draft that was handed back is offered; one still awaiting dispatch belongs to the startup.
    let draft: Draft | undefined;
    if (s.draft?.returned) {
      const { returned: _r, ...d } = s.draft;
      draft = d;
    }
    const start = limit && limit > 0 ? Math.max(0, s.items.length - Math.floor(limit)) : 0;
    if (!start) return { summary: s.summary, items: s.items, options: s.options, draft };
    // A prompt still waiting for an answer is always in the first load, however far back it is:
    // it leads the page (paging later skips it by id), so its controls are there to answer.
    const waiting = s.items.slice(0, start).filter((it) => (it.type === "permission" && !it.resolution) || (it.type === "question" && !it.answers));
    return { summary: s.summary, items: [...waiting, ...s.items.slice(start)], options: s.options, draft, more: true, lead: waiting.length || undefined };
  }

  /** Items older than beforeId, newest last. An unknown anchor (the transcript was re-read) returns nothing. */
  async olderItems(id: string, beforeId: string, limit = 200): Promise<{ items: TranscriptItem[]; more: boolean; stale?: boolean }> {
    const s = await this.load(id);
    const end = s.index.get(beforeId) ?? s.items.findIndex((it) => it.id === beforeId);
    if (end === undefined || end < 0) return { items: [], more: false, stale: true };
    if (end === 0) return { items: [], more: false };
    const start = Math.max(0, end - Math.max(1, Math.floor(limit)));
    return { items: s.items.slice(start, end), more: start > 0 };
  }

  /** The record for an id, reading vendor history when needed. Concurrent loads of one id share a read. */
  private load(id: string): Promise<Session> {
    if (this.deleting.has(id)) return Promise.reject(new Error(`Unknown session ${id}`));
    const cur = this.sessions.get(id);
    if (cur && !cur.ephemeral && cur.loaded) return Promise.resolve(cur);
    let p = this.opening.get(id);
    if (!p) {
      p = this.readRecord(id).finally(() => this.opening.delete(id));
      this.opening.set(id, p);
    }
    return p;
  }

  private async readRecord(id: string, attempt = 0): Promise<Session> {
    const h = this.history.get(id);
    const before = this.sessions.get(id);
    // An entry a managed record now owns (an alias of it) is not opened on its own.
    if (!h || this.hiddenEntry(h) || (!(before && !before.ephemeral) && this.claimed(h))) {
      if (before && !before.ephemeral) return before;
      // A merely opened history record goes when its entry does (rescan, or the user deleted it).
      if (before) this.sessions.delete(id);
      throw new Error(`Unknown session ${id}`);
    }
    if (before && before.loaded && before.historyRev === SessionManager.rev(h)) {
      // Same transcript, but its resolved parent can change with Somnio ownership.
      if (before.ephemeral) before.summary = { ...before.summary, parentId: this.historySummary(h).parentId };
      return before;
    }
    const items = await this.readHistory(h);
    // Recheck after the read: the record may have been promoted, resumed, rescanned or deleted meanwhile.
    if (this.deleting.has(id)) throw new Error(`Unknown session ${id}`);
    const now = this.sessions.get(id);
    if (now && !now.ephemeral) {
      // A managed record survives a rescan that dropped its history entry.
      if (!now.loaded && !now.items.length) {
        now.items = items;
        now.index = new Map(items.map((it, i) => [it.id, i]));
        now.historyRev = SessionManager.rev(h);
      }
      now.loaded = true;
      return now;
    }
    const latest = this.history.get(id);
    // Also gone if a managed record claimed it while the transcript was read.
    if (!latest || this.hiddenEntry(latest) || this.claimed(latest)) {
      if (now) this.sessions.delete(id);
      throw new Error(`Unknown session ${id}`);
    }
    if (SessionManager.rev(latest) !== SessionManager.rev(h) && attempt < 2) return this.readRecord(id, attempt + 1);
    // The summary shows the latest entry; the revision records what the items were read from, so a
    // later open re-reads if they differ.
    if (now) {
      now.items = items;
      now.index = new Map(items.map((it, i) => [it.id, i]));
      now.summary = this.historySummary(latest);
      now.historyRev = SessionManager.rev(h);
      return now;
    }
    const s = record(this.historySummary(latest), items, { ephemeral: true, historyRev: SessionManager.rev(h) });
    this.sessions.set(id, s);
    return s;
  }

  private async readHistory(h: HistoryEntry): Promise<TranscriptItem[]> {
    const profile = this.store.agent(h.agentId);
    const format = profile?.historyFormat ?? (profile?.driver === "codex" ? "codex" : "claude");
    const reader = READERS[format];
    return reader ? reader.load(h) : [];
  }

  /** Attach a live process to a closed Somnio session or a CLI/desktop session from history. */
  async resume(id: string, overrides: { model?: string; mode?: string; env?: Record<string, string> } = {}): Promise<SessionSummary> {
    const s = await this.load(id);
    if (s.summary.kind === "subagent") throw new Error("Subagent sessions are read-only; resume the parent session instead");
    if (!s.summary.nativeId && !s.forkOf) throw new Error("This session has no vendor id to resume");
    if (!this.current(s)) throw new Error("Session deleted");
    if (s.ephemeral) {
      // Promotion re-checks visibility: a deleted (hidden) conversation is never brought back.
      const h = this.history.get(id);
      if (this.deleting.has(id) || !h || this.hiddenEntry(h) || this.claimed(h)) throw new Error(`Unknown session ${id}`);
    }
    s.ephemeral = false;
    if (!(await this.ensureStarted(s, overrides))) throw new Error("Session closed");
    return s.summary;
  }

  /**
   * Fork into a new Somnio session. The source id stays private (forkOf) until the vendor reports
   * the fork's own id, so nothing can ever resume or tombstone the source through the fork.
   */
  async fork(id: string): Promise<SessionSummary> {
    const src = await this.open(id);
    if (!src.summary.nativeId) throw new Error("Nothing to fork yet");
    const s = this.createShell(src.summary, src.items);
    s.forkOf = src.summary.nativeId;
    let ok = false;
    try {
      ok = await this.ensureStarted(s);
    } catch (e) {
      await this.discard(s);
      throw e;
    }
    if (!ok) {
      if (!s.summary.nativeId) await this.discard(s);
      throw new Error("Session closed");
    }
    return s.summary;
  }

  /** Drop a record that never became usable (a failed fork). */
  private async discard(s: Session): Promise<void> {
    if (!this.current(s)) return;
    await this.delete(s.summary.id).catch(() => undefined);
  }

  private createShell(from: SessionSummary, items: TranscriptItem[]): Session {
    const now = Date.now();
    const id = `s_${now.toString(36)}${randomUUID().slice(0, 6)}`;
    const copy = items.map((it) => ({ ...it })) as TranscriptItem[];
    const s = record(
      { ...from, id, nativeId: undefined, origin: "somnio", title: `${from.title} (fork)`, createdAt: now, updatedAt: now, status: "starting", live: false, parentId: undefined, kind: "top", historyPath: undefined, pinned: false },
      copy
    );
    this.sessions.set(id, s);
    this.emitEvent("session.summary", s.summary);
    return s;
  }

  /** Record the user item and hand it to the live driver. Synchronous: the check and the dispatch can't interleave. */
  private dispatch(s: Session, text: string, images: ImageAttachment[] | undefined, itemId: string, durable = false): void {
    const driver = s.driver;
    const gen = s.gen;
    if (!driver || !s.summary.live || !this.current(s)) throw new Error("Session closed");
    if (driver.signingIn?.()) throw new Error("Signing in");
    const refused = driver.refuseSend?.();
    if (refused) throw new Error(refused);
    const item: TranscriptItem = { type: "user", id: itemId, text, images: images?.length ? images : undefined, at: Date.now() };
    const draft = s.draft;
    if (durable || draft) {
      // A persisted draft becomes a recorded message on disk before anyone, the vendor included, sees
      // it, so a crash can never hand an already-sent prompt back as unsent. A failed write changes nothing.
      s.index.set(item.id, s.items.length);
      s.items.push(item);
      s.draft = undefined;
      try {
        this.persistNow(s);
      } catch (e) {
        s.items.pop();
        s.index.delete(item.id);
        s.draft = draft;
        // The failed flush took the pending write with it: queue the rolled-back record again.
        this.persist(s);
        throw e;
      }
      s.items.pop();
      s.index.delete(item.id);
    }
    this.upsertItem(s, item);
    this.patch(s, { status: "running" });
    driver.send(text, images).catch((e) => this.fail(s, e, gen));
  }

  send(id: string, text: string, images?: ImageAttachment[], clientId?: string): Promise<void> {
    const s = this.get(id);
    const itemId = clientId ? `u_c${clientId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}` : `u_${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
    // A retried frame (same clientId) shares the original's outcome, or is acknowledged once it was recorded.
    if (clientId) {
      if (s.index.has(itemId)) return Promise.resolve();
      const running = s.inflight.get(itemId);
      if (running) return running;
    }
    const p = this.sendNow(s, text, images, itemId).finally(() => s.inflight.delete(itemId));
    s.inflight.set(itemId, p);
    return p;
  }

  private async sendNow(s: Session, text: string, images: ImageAttachment[] | undefined, itemId: string): Promise<void> {
    if (s.summary.kind === "subagent") throw new Error("Subagent sessions are read-only; resume the parent session instead");
    // Chat never feeds a sign-in (its input has its own RPC); refuse so the composer keeps the draft.
    if (s.driver?.signingIn?.()) throw new Error("Signing in");
    if (!s.driver || !s.summary.live || s.startGen !== undefined) {
      if (s.ephemeral) await this.resume(s.summary.id);
      else if (!(await this.ensureStarted(s))) throw new Error("Session closed");
    }
    // A send the client may replay (it carries a client id) is on disk before the vendor sees it, so a
    // replay after a crash finds it recorded instead of running it twice.
    this.dispatch(s, text, images, itemId, itemId.startsWith("u_c"));
  }

  async signInInput(id: string, attemptId: string, text: string): Promise<void> {
    const d = this.get(id).driver;
    if (!d?.signInInput) throw new Error("No sign-in is running");
    await d.signInInput(attemptId, text);
  }

  async interrupt(id: string): Promise<void> {
    const s = this.get(id);
    // Stop during an ordinary startup cancels the startup itself (a sign-in has its own cancel path).
    if (s.startGen !== undefined && !s.driver?.signingIn?.()) return this.close(id);
    this.cancelPending(id);
    await s.driver?.interrupt();
  }

  /** Cancel requests owned by (or shown in) a session, optionally only those of one driver generation. */
  private cancelPending(sessionId: string, gen?: number): void {
    for (const [rid, p] of this.pending) {
      if (p.ownerId !== sessionId && p.sessionId !== sessionId) continue;
      if (gen !== undefined && p.gen !== gen) continue;
      this.pending.delete(rid);
      const target = this.sessions.get(p.sessionId);
      if (target) this.resolveItem(target, p.itemId, { kind: "cancel" });
      p.resolve({ kind: "cancel" });
    }
  }

  private resolveItem(s: Session, itemId: string, response: UserResponse): void {
    const i = s.index.get(itemId);
    if (i === undefined) return;
    const item = s.items[i]!;
    if (item.type === "permission") {
      const label = response.kind === "permission" ? item.request.options.find((o) => o.id === response.optionId)?.label ?? response.optionId : "Cancelled";
      this.upsertItem(s, { ...item, resolution: label });
    } else if (item.type === "question") {
      this.upsertItem(s, { ...item, answers: response.kind === "question" ? response.answers : {} });
    }
  }

  respond(id: string, requestId: string, response: UserResponse): void {
    const p = this.pending.get(requestId);
    if (!p) throw new Error("This request was already answered or expired");
    if (id !== p.ownerId && id !== p.sessionId) throw new Error("This request belongs to another session");
    if (response.kind !== "cancel" && response.kind !== p.kind) throw new Error(`This request needs a ${p.kind} answer`);
    if (response.kind === "permission" && p.optionIds && !p.optionIds.includes(response.optionId)) throw new Error(`Unknown option ${response.optionId}`);
    this.pending.delete(requestId);
    const target = this.sessions.get(p.sessionId);
    if (target) this.resolveItem(target, p.itemId, response);
    p.resolve(response);
    for (const sid of new Set([p.sessionId, p.ownerId])) {
      const x = this.sessions.get(sid);
      if (x && !this.hasPendingFor(sid) && x.summary.status === "awaiting") this.patch(x, { status: "running" });
    }
  }

  /** Apply a setting through the live driver; a stale answer (older request, other generation, deleted) is dropped. */
  private async setting(id: string, key: "model" | "mode" | "effort", value: string, apply: (d: DriverSession) => Promise<Published>): Promise<void> {
    const s = this.get(id);
    const seq = (s.setSeq[key] = (s.setSeq[key] ?? 0) + 1);
    const gen = s.gen;
    const published = s.driver && s.summary.live ? await apply(s.driver) : undefined;
    if (published === "published" || !this.owns(s, gen) || s.setSeq[key] !== seq) return;
    this.patch(s, { [key]: value || undefined });
  }

  setModel(id: string, model: string): Promise<void> {
    return this.setting(id, "model", model, (d) => d.setModel(model));
  }

  setMode(id: string, mode: string): Promise<void> {
    return this.setting(id, "mode", mode, (d) => d.setMode(mode));
  }

  setEffort(id: string, effort: string): Promise<void> {
    return this.setting(id, "effort", effort, (d) => d.setEffort(effort));
  }

  async setConfig(id: string, configId: string, value: string): Promise<void> {
    const s = this.get(id);
    if (!s.driver || !s.summary.live) throw new Error("Start the session first");
    const gen = s.gen;
    const key = `config:${configId}`;
    const seq = (s.setSeq[key] = (s.setSeq[key] ?? 0) + 1);
    const published = await s.driver.setConfig(configId, value);
    if (published === "published" || !this.owns(s, gen) || s.setSeq[key] !== seq) return;
    s.options = { ...s.options, config: s.options.config.map((c) => (c.id === configId ? { ...c, value } : c)) };
    this.emitEvent("session.options", { sessionId: id, options: s.options });
  }

  /** Change session env vars. A live process restarts (resuming the same conversation) so they take effect. */
  async setEnv(id: string, env: Record<string, string>): Promise<SessionSummary> {
    const s = this.get(id);
    this.patch(s, { env: Object.keys(env).length ? env : undefined });
    const life = s.life;
    // Ordered with other starts; a close or delete meanwhile (life changes) cancels the restart.
    await this.lock(s, async () => {
      if (!this.current(s) || s.life !== life || !s.driver || !s.summary.live || !s.summary.nativeId) return;
      await this.stopDriver(s);
      if (!this.current(s) || s.life !== life) return;
      await this.startDriver(s, { resume: s.summary.nativeId });
    });
    return s.summary;
  }

  update(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean }): SessionSummary {
    if (this.deleting.has(id)) throw new Error(`Unknown session ${id}`);
    let s = this.sessions.get(id);
    if (!s || s.ephemeral) {
      const h = this.history.get(id);
      if (!h || this.hiddenEntry(h) || this.claimed(h)) throw new Error(`Unknown session ${id}`);
      // Pinning or renaming a history session makes Somnio remember it.
      // An opened record keeps its transcript but takes the parent as it resolves now.
      if (s) s.summary = { ...s.summary, parentId: this.historySummary(h).parentId };
      s = s ?? record(this.historySummary(h), [], { loaded: false });
      s.ephemeral = false;
      this.sessions.set(id, s);
    }
    this.patch(s, patch, false);
    return s.summary;
  }

  /**
   * Detach and close the driver. Everything up to the first await runs synchronously, so the
   * old driver is retired (and its sinks go stale) before any other operation can interleave.
   */
  private async stopDriver(s: Session): Promise<void> {
    const d = s.driver;
    s.driver = undefined;
    s.gen = (s.gen ?? 0) + 1;
    this.cancelPending(s.summary.id);
    // The driver's sink is now stale, so retire any live sign-in card here.
    for (const it of s.items) if (it.type === "signin" && it.state === "active") this.upsertItem(s, { ...it, state: "cancelled", text: "" });
    if (!d) return;
    const closing = d.close().catch(() => undefined);
    const prev = s.closing;
    const all = (s.closing = Promise.all([prev, closing]).then(() => undefined));
    await closing;
    if (s.closing === all) s.closing = undefined;
  }

  /**
   * Close never waits behind a startup: it cancels queued starts (life), retires the current
   * driver (a running start then resolves false) and publishes `closed` right away.
   */
  async close(id: string): Promise<void> {
    const s = this.get(id);
    s.life++;
    const stopping = this.stopDriver(s);
    this.patch(s, { status: "closed", live: false });
    for (const childId of s.children.values()) {
      const c = this.sessions.get(childId);
      if (c && c.summary.status === "running") this.patch(c, { status: "closed" });
    }
    this.returnDraft(s);
    await stopping;
  }

  private descendants(s: Session): Session[] {
    const out: Session[] = [];
    const walk = (p: Session, depth: number) => {
      if (depth > 16) return;
      for (const x of this.sessions.values()) {
        if (x.summary.parentId !== p.summary.id || out.includes(x)) continue;
        out.push(x);
        walk(x, depth + 1);
      }
    };
    walk(s, 0);
    return out;
  }

  /** Concurrent deletes of one id share a single operation, which holds the reservation until it settles. */
  delete(id: string): Promise<void> {
    let p = this.deletes.get(id);
    if (!p) {
      p = this.doDelete(id).finally(() => this.deletes.delete(id));
      this.deletes.set(id, p);
    }
    return p;
  }

  private async doDelete(id: string): Promise<void> {
    const s = this.sessions.get(id);
    const hide: string[] = [];
    if (this.history.has(id)) hide.push(id);
    if (s?.summary.kind === "top" && s.summary.nativeId) hide.push(`n:${s.summary.agentId}:${s.summary.nativeId}`);
    // Tombstones first, before anything is removed: a failure here leaves everything as it was, and
    // no native-id alias of this conversation can be listed, opened or promoted meanwhile.
    this.store.hideHistory(hide);
    // Reserved before any await: nothing can open, promote or recreate this id meanwhile.
    this.deleting.add(id);
    this.history.delete(id);
    try {
      const files = new Set<string>(this.undeleted.get(id) ?? []);
      if (s) {
        const gone = [s, ...this.descendants(s)];
        for (const x of gone) x.life++;
        const stopping = this.stopDriver(s);
        // Removed synchronously: no queued start, late driver output, setter answer or write can revive it.
        for (const x of gone) {
          x.removed = true;
          this.sessions.delete(x.summary.id);
          files.add(x.summary.id);
        }
        const parent = s.summary.parentId ? this.sessions.get(s.summary.parentId) : undefined;
        if (parent) {
          for (const [k, v] of parent.children) {
            if (v !== id) continue;
            parent.children.delete(k);
            (parent.deadKeys ??= new Set()).add(k);
          }
        }
        await stopping;
        for (const x of gone.slice(1)) this.emitEvent("session.removed", { id: x.summary.id });
      }
      this.emitEvent("session.removed", { id });
      // Disk work last; whatever fails is remembered under this id so deleting again retries it.
      const list = [...files];
      const results = await Promise.allSettled(list.map((f) => this.store.deleteSession(f)));
      const failed = list.filter((_, i) => results[i]!.status === "rejected");
      if (failed.length) {
        this.undeleted.set(id, new Set(failed));
        throw new Error(`Could not remove ${failed.length} session file(s); delete again to retry`);
      }
      this.undeleted.delete(id);
    } finally {
      this.deleting.delete(id);
    }
  }

  /**
   * A session a CLI created only to answer a model list: never listed. Hidden for the probing
   * profile and the profiles that read the very same session store (OpenCode and OpenRouter share
   * one database). Each probe is one walk of the history map, and probes are rare: one per profile,
   * environment and folder, cached for hours once the CLI answers.
   */
  probeHider(agentId: string): (nativeId: string) => void {
    // Resolved when the probe starts, from the settings the CLI runs with (not the memo, which an
    // edit since the last ownership pass may have left pointing at another store).
    const scope = () => {
      const own = new Set(this.computeStores(agentId));
      return this.store.agents().filter((a) => own.size && this.computeStores(a.id).some((p) => own.has(p))).map((a) => a.id);
    };
    const before = scope();
    // Looked up again once the CLI answered too: a probe that created the store finds its sharers then.
    return (nativeId) => this.hideProbe(new Set([agentId, ...before, ...scope()]), nativeId);
  }

  private hideProbe(ids: Set<string>, nativeId: string): void {
    try {
      this.store.hideHistory([...ids].map((id) => `n:${id}:${nativeId}`));
    } catch {
      /* best effort: at worst an empty session stays listed */
    }
    for (const h of this.history.values()) if (h.nativeId === nativeId && h.kind === "top" && ids.has(h.agentId)) this.emitEvent("session.removed", { id: h.id });
  }

  /** What fills a session's context: the live agent's own breakdown when it has one, else an estimate from the transcript. */
  async context(id: string): Promise<ContextUsage | null> {
    const s = await this.load(id);
    const driver = s.summary.live ? s.driver : undefined;
    if (driver?.contextUsage) {
      let timer: NodeJS.Timeout | undefined;
      const usage = await Promise.race([
        driver.contextUsage().catch(() => undefined),
        new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), 10_000))),
      ]).finally(() => clearTimeout(timer));
      if (usage) return usage;
    }
    return estimateContext(s.items, s.summary);
  }

  logs(id: string): string[] {
    return [...(this.sessions.get(id)?.logs ?? [])];
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.stopDriver(s)));
    for (const s of this.sessions.values()) {
      if (s.summary.live) s.summary = { ...s.summary, live: false, status: "closed" };
      this.persist(s);
    }
    this.store.flush();
  }
}
