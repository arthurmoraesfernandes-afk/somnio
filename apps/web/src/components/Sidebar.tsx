import { Archive, Blocks, Cloud, Columns2, CornerDownRight, FolderInput, GitFork, Pencil, CalendarClock, Check, ChevronRight, CircleArrowDown, CircleX, FolderOpen, ListFilter, Layers, Palette, PanelLeftClose, Pin, PinOff, RefreshCw, Search, Settings, Plus, Shapes, Trash2, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { batchSummary, branchRoot, listedUnder, originAllowed, sessionMatches, teamThreadState, type GitPullRequest, type SessionOrigin, type SessionSummary, type TeamThreadState } from "@somnio/protocol";

import { desktop, useUpdateReady } from "../desktop";
import { rpc } from "../rpc";
import { CLOUD_GROUP, repoName, compareSessions, groupRows, PINNED_GROUP, ORIGIN_NAMES, setListView, toggleFold, useListView, type ListGroup, type ListSort } from "../listView";
import { act, deleteSession, getState, leaveNarrowSidebar, loadMoreSessions, openSession as storeOpenSession, openSplit, setListQuery, setView as storeSetView, toggleSidebar, useStore } from "../store";
import { AgentMark, IconButton, Logo, OriginIcon, Popover, StatusDot, baseName, relTime } from "./ui";
import { displayTitle } from "../tools";
import { threadSig, useTeamPrs } from "../teamPrs";
import { isThread, threadName, withoutResolvedThreads } from "../teamThreads";
import { ThreadWord } from "./ThreadMark";
import { MigratePopover } from "./Migrate";

const ORIGINS: SessionOrigin[] = ["somnio", "cli", "desktop", "ide", "sdk", "cloud"];

interface Node {
  s: SessionSummary;
  children: Node[];
  /** A Team's thread: where it stands, as the Team pane's Threads tab shows it. */
  thread?: { state: TeamThreadState; pr?: GitPullRequest };
}

function buildTree(list: SessionSummary[], order: ListSort, prs: Record<string, GitPullRequest>): Node[] {
  const now = Date.now();
  const nodes = new Map<string, Node>(list.map((s) => [s.id, { s, children: [], thread: isThread(s) ? { state: teamThreadState(s, prs[s.id], now), pr: prs[s.id] } : undefined }]));
  const roots: Node[] = [];
  for (const n of nodes.values()) {
    // Nested sessions (any vendor) sit under the session that started them; subagents are not
    // listed here (each session's own button shows them) unless their parent is unknown.
    const up = listedUnder(n.s);
    const parent = up && up !== n.s.id ? nodes.get(up) : undefined;
    if (parent) parent.children.push(n);
    else roots.push(n);
  }
  const cmp = compareSessions(order);
  const sort = (a: Node[]) => {
    a.sort((x, y) => cmp(x.s, y.s));
    a.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

let seenSearch = 0;

const openSession = (id: string) => void storeOpenSession(id);
const setView = storeSetView;

/** Re-render every minute so relative times stay right. */
function useMinuteTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  return tick;
}

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const list = useStore((s) => s.list);
  const pendingDelete = useStore((s) => s.pendingDelete);
  const agents = useStore((s) => s.agents);
  const view = useStore((s) => s.view);
  const update = useUpdateReady();
  const [query, setQuery] = useState(list.query.query ?? "");
  const [searching, setSearching] = useState(false);
  const searchNonce = useStore((s) => s.searchNonce);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Once per request: a sidebar shown again later does not reopen the search.
    if (searchNonce <= seenSearch) return;
    seenSearch = searchNonce;
    setSearching(true);
    // The field may only mount on this render: select what it holds once it is there, so typing replaces it.
    requestAnimationFrame(() => {
      searchInput.current?.focus();
      searchInput.current?.select();
    });
  }, [searchNonce]);
  const [refreshing, setRefreshing] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // A subagent being viewed keeps the session it belongs to highlighted.
  const selectedId = useStore((st) => {
    let id = st.view.kind === "session" ? st.view.id : null;
    for (let d = 0; id && d < 32; d++) {
      const s = st.sessions[id];
      if (s?.kind !== "subagent" || !s.parentId || !st.sessions[s.parentId]) break;
      id = s.parentId;
    }
    return id;
  });
  const q = list.query;
  // Rows age out of an "updated within" window while the list sits open.
  const tick = useMinuteTick();

  // The server filters; typing waits for a pause before asking again.
  useEffect(() => {
    if (query === (q.query ?? "")) return;
    // Enter may already have applied it: asking again would supersede (and drop) that load.
    const t = setTimeout(() => (getState().list.query.query ?? "") !== query && void setListQuery({ query: query || undefined }), 200);
    return () => clearTimeout(t);
  }, [query]);

  const visible = useMemo(() => {
    // Subagents open from their session's own button: only one whose parent is unknown is listed.
    const rows = [...list.ids].map((id) => sessions[id]).filter((s): s is SessionSummary => !!s && !pendingDelete[s.id] && (s.kind !== "subagent" || !s.parentId || !sessions[s.parentId]));
    // The server applies the search (a session can match through its subagents).
    const rest = { ...q, query: undefined, subagents: undefined };
    // As on the server: a branch goes with the origin of the session it hangs from.
    const hidden = (s: SessionSummary): boolean => !originAllowed(branchRoot(s, (id) => sessions[id]), q);
    // Rows edited since loading (archived, say) drop out; ancestors of a match stay for the tree.
    const keep = new Set(rows.filter((s) => sessionMatches(s, rest) && !hidden(s)).map((s) => s.id));
    for (const id of [...keep]) {
      for (let p = sessions[id] && listedUnder(sessions[id]!), d = 0; p && list.ids.has(p) && !keep.has(p) && !hidden(sessions[p]!) && d < 32; p = sessions[p] && listedUnder(sessions[p]!), d++) keep.add(p);
    }
    return rows.filter((s) => keep.has(s.id));
  }, [sessions, list.ids, q, pendingDelete, q.updatedWithin ? tick : 0]);

  // A Team's threads nest under its lead while their work is open; resolved ones (marked, merged,
  // gone quiet) leave the list and stay in the Team pane. The archive view and a search show all.
  const teams = useMemo(() => {
    const sigs: Record<string, string[]> = {};
    for (const s of visible) if (isThread(s)) (sigs[s.team!] ??= []).push(threadSig(s));
    return Object.fromEntries(Object.entries(sigs).map(([id, l]) => [id, l.sort().join("|")]));
  }, [visible]);
  const prs = useTeamPrs(teams);
  const shown = useMemo(() => (q.archived || q.query ? visible : withoutResolvedThreads(visible, prs)), [visible, prs, q.archived, q.query, tick]);

  const listView = useListView();
  const tree = useMemo(() => buildTree(shown, listView.sort, prs), [shown, listView.sort, prs]);
  const groups = useMemo(() => groupRows(tree, listView.group, (id) => agents.find((a) => a.id === id)?.name ?? id), [tree, listView.group, agents]);
  const filtersBtn = useRef<HTMLSpanElement>(null);

  // Alt+Up/Down steps through the rows in the order shown, nested rows that are open included.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.shiftKey || e.ctrlKey || e.metaKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      // One-line fields (a rename, the search) keep their keys; the composer does not use these.
      if ((e.target as HTMLElement).tagName === "INPUT") return;
      const rows = [...document.querySelectorAll<HTMLElement>(".sb-list [data-session-row]")];
      const ids = rows.map((r) => r.dataset.sessionRow!);
      if (!ids.length) return;
      e.preventDefault();
      const at = selectedId ? ids.indexOf(selectedId) : -1;
      const next = at < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
      if (ids[next] && ids[next] !== selectedId) {
        void storeOpenSession(ids[next]!);
        rows[next]!.scrollIntoView({ block: "nearest" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedId]);
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    // Recreated after each page, so a sentinel still in view asks for the next one.
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && loadMoreSessions(), { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [list.next, list.ids.size]);
  // A selected chip stays until cleared, even when its last row is gone.
  const usedOrigins = useMemo(() => ORIGINS.filter((o) => o !== "somnio" && (q.origins?.includes(o) || list.origins.includes(o))), [list.origins, q.origins]);
  const usedAgents = useMemo(() => agents.filter((a) => q.agents?.includes(a.id) || list.agents.includes(a.id)), [agents, list.agents, q.agents]);
  const originFilter = new Set(q.origins ?? []);
  const agentFilter = new Set(q.agents ?? []);
  const filtered = !!q.all || !!q.archived || !!q.updatedWithin || originFilter.size > 0 || agentFilter.size > 0 || listView.sort !== "recent" || listView.group !== "none";

  const toggle = <T,>(set: Set<T>, v: T, apply: (s: Set<T>) => void) => {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    apply(next);
  };

  return (
    <aside className="sidebar">
      <div className="sb-top">
        <button className="brand" onClick={() => setView({ kind: "new" })} title="Somnio" aria-label="Somnio">
          <Logo size={28} />
        </button>
        <div className="grow" />
        <IconButton icon={Search} label="Search" active={searching} onClick={() => setSearching((v) => !v)} />
        <IconButton icon={PanelLeftClose} label="Hide sidebar" onClick={toggleSidebar} />
      </div>
      <nav className="sb-nav" aria-label="Somnio">
        <button className={`sb-nav-item ${view.kind === "new" ? "on" : ""}`} onClick={() => setView({ kind: "new" })}>
          <Plus size={16} />
          <span>New</span>
        </button>
        <button className={`sb-nav-item ${view.kind === "artifacts" ? "on" : ""}`} onClick={() => setView({ kind: "artifacts" })}>
          <Shapes size={16} />
          <span>Artifacts</span>
        </button>
        <button className={`sb-nav-item ${view.kind === "art" ? "on" : ""}`} onClick={() => setView({ kind: "art" })}>
          <Palette size={16} />
          <span>Art</span>
        </button>
        <button className={`sb-nav-item ${view.kind === "settings" ? "on" : ""}`} onClick={() => setView({ kind: "settings" })}>
          <Settings size={16} />
          <span>Settings</span>
        </button>
        <button className={`sb-nav-item ${view.kind === "harness" ? "on" : ""}`} onClick={() => setView({ kind: "harness" })}>
          <Layers size={16} />
          <span>Harness</span>
        </button>
        <button className={`sb-nav-item ${view.kind === "library" ? "on" : ""}`} onClick={() => setView({ kind: "library" })}>
          <Blocks size={16} />
          <span>Library</span>
        </button>
      </nav>
      {searching && (
        <div className="sb-search">
          <Search size={14} />
          <input ref={searchInput} autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="…" onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                setSearching(false);
                leaveNarrowSidebar();
              } else if ((e.key === "Enter" || e.key === "ArrowDown") && !e.nativeEvent.isComposing) {
                // Enter opens the top match; Down moves into the list. Both act on the rows for what is typed now,
                // so a query still waiting for its pause (or its answer) is applied first.
                e.preventDefault();
                const key = e.key;
                const stale = query !== (q.query ?? "") || list.loading;
                void (stale ? setListQuery({ query: query || undefined }) : Promise.resolve()).then(() =>
                  requestAnimationFrame(() => {
                    const row = document.querySelector<HTMLElement>(".sb-list [data-session-row]");
                    if (!row) return;
                    if (key === "Enter") openSession(row.dataset.sessionRow!);
                    else row.focus();
                  }),
                );
              }
            }}
          />
          {query && <IconButton icon={X} label="Clear" size={13} onClick={() => setQuery("")} />}
        </div>
      )}
      {q.cwd && (
        <div className="sb-folder" title={q.cwd}>
          <FolderOpen size={14} />
          <span>{baseName(q.cwd)}</span>
          <IconButton icon={X} label="Clear" size={13} onClick={() => setListQuery({ cwd: undefined })} />
        </div>
      )}
      <div className="sb-list-head">
        <span className="sb-list-title">Sessions</span>
        <span ref={filtersBtn} className="anchor">
          <IconButton icon={ListFilter} label="Filter, sort and group" size={14} active={filtersOpen || filtered} onClick={() => setFiltersOpen((v) => !v)} />
        </span>
      </div>
      <nav className="sb-list" aria-label="Sessions">
        {groups.map((g) => {
          const folded = !!g.key && listView.folded.includes(`${listView.group}:${g.key}`) && !g.rows.some((n) => n.s.id === selectedId || containsSelected(n, selectedId));
          return (
            <div key={g.key} className="sb-group">
              {g.key && (
                <button type="button" className={`sb-group-head ${g.key === PINNED_GROUP ? "pinned" : ""} ${folded ? "" : "open"}`} aria-expanded={!folded} title={g.key === PINNED_GROUP ? "Pinned" : g.key.startsWith(CLOUD_GROUP) ? g.key.slice(CLOUD_GROUP.length) : g.key} onClick={() => toggleFold(`${listView.group}:${g.key}`)}>
                  <ChevronRight size={12} />
                  <span className="sb-group-name">{g.key === PINNED_GROUP ? "Pinned" : listView.group === "folder" ? (g.key.startsWith(CLOUD_GROUP) ? repoName(g.key.slice(CLOUD_GROUP.length)) : baseName(g.key) || g.key) : g.key}</span>
                  {listView.group === "folder" && g.key.startsWith(CLOUD_GROUP) && <Cloud size={12} className="sb-group-cloud" aria-label="Cloud" />}
                  <span className="sb-group-count">{g.rows.length}</span>
                </button>
              )}
              {!folded && g.rows.map((n) => <Row key={n.s.id} node={n} depth={0} selectedId={selectedId} searching={!!q.query} />)}
            </div>
          );
        })}
        {list.next !== undefined && <div ref={sentinel} className="sb-more" />}
      </nav>
      <Popover anchor={filtersBtn.current} open={filtersOpen} onClose={() => setFiltersOpen(false)} placement="bottom" width={240} maxHeight={720}>
        <div className="menu sb-menu">
          <div className="menu-head">Show</div>
          <MenuItem on={!q.all && originFilter.size === 0} onClick={() => (setListQuery({ origins: undefined }), q.all && act(rpc.call("settings.save", { showAll: false })))}>
            Somnio
          </MenuItem>
          <MenuItem on={!!q.all && originFilter.size === 0} onClick={() => (setListQuery({ origins: undefined }), !q.all && act(rpc.call("settings.save", { showAll: true })))}>
            All sources
          </MenuItem>
          {usedOrigins.length > 0 && (
            <>
              <div className="menu-sep" />
              {usedOrigins.map((o) => (
                <MenuItem key={o} on={originFilter.has(o)} icon={<OriginIcon origin={o} size={13} />} onClick={() => toggle(originFilter, o, (n) => setListQuery({ origins: n.size ? [...n] : undefined }))}>
                  {ORIGIN_NAMES[o]}
                </MenuItem>
              ))}
            </>
          )}
          {(usedAgents.length > 1 || agentFilter.size > 0) && (
            <>
              <div className="menu-head">Agent</div>
              {usedAgents.map((a) => (
                <MenuItem key={a.id} on={agentFilter.has(a.id)} icon={<AgentMark agent={a} size={14} />} onClick={() => toggle(agentFilter, a.id, (n) => setListQuery({ agents: n.size ? [...n] : undefined }))}>
                  {a.name}
                </MenuItem>
              ))}
              {[...agentFilter].filter((id) => !agents.some((a) => a.id === id)).map((id) => (
                <MenuItem key={id} on icon={<AgentMark id={id} size={14} />} onClick={() => toggle(agentFilter, id, (n) => setListQuery({ agents: n.size ? [...n] : undefined }))}>
                  {id}
                </MenuItem>
              ))}
            </>
          )}
          <div className="menu-head">Updated</div>
          <SegRadio label="Updated" options={WITHIN} value={q.updatedWithin ?? 0} onPick={(ms) => setListQuery({ updatedWithin: ms || undefined })} />
          <div className="menu-sep" />
          <MenuItem on={!!q.archived} icon={<Archive size={14} />} onClick={() => setListQuery({ archived: !q.archived || undefined })}>
            Archived
          </MenuItem>
          <div className="menu-head">Sort</div>
          <SegRadio label="Sort" options={SORTS} value={listView.sort} onPick={(id) => setListView({ sort: id })} />
          <div className="menu-head">Group</div>
          {GROUPS.map(([id, label]) => (
            <MenuItem key={id} on={listView.group === id} onClick={() => setListView({ group: id })}>
              {label}
            </MenuItem>
          ))}
          <div className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            onClick={async () => {
              setRefreshing(true);
              await act(rpc.call("sessions.refreshHistory"));
              setRefreshing(false);
            }}
          >
            <span className="menu-check">
              <RefreshCw size={13} className={refreshing ? "spin" : ""} />
            </span>
            <span>Rescan history</span>
          </button>
        </div>
      </Popover>
      <div className="sb-bottom">
        <IconButton icon={CalendarClock} label="Scheduled tasks" active={view.kind === "tasks"} onClick={() => setView({ kind: "tasks" })} />
        {update && <IconButton icon={CircleArrowDown} label={`Restart to update to ${update}`} className="update" onClick={() => void desktop?.installUpdate?.()} />}
        <div className="grow" />
      </div>
    </aside>
  );
}

const DAY = 86_400_000;
const WITHIN: [number, string][] = [
  [0, "All"],
  [DAY, "24h"],
  [3 * DAY, "3d"],
  [7 * DAY, "7d"],
  [14 * DAY, "14d"],
  [30 * DAY, "30d"],
];

const SORTS: [ListSort, string][] = [
  ["recent", "Recent"],
  ["created", "Created"],
  ["name", "Name"],
];
const GROUPS: [ListGroup, string][] = [
  ["none", "None"],
  ["status", "Status"],
  ["folder", "Folder"],
  ["agent", "Agent"],
  ["source", "Source"],
];

/** A one-line radio group: one tab stop, arrow keys move the choice. */
function SegRadio<T extends string | number>({ label, options, value, onPick }: { label: string; options: [T, string][]; value: T; onPick: (v: T) => void }) {
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const i = Math.max(0, options.findIndex(([v]) => v === value));
    const next = (i + step + options.length) % options.length;
    onPick(options[next]![0]);
    (e.currentTarget.children[next] as HTMLElement | undefined)?.focus();
  };
  return (
    <div className="seg menu-seg" role="radiogroup" aria-label={label} onKeyDown={onKey}>
      {options.map(([v, text]) => (
        <button key={String(v)} role="radio" aria-checked={v === value} tabIndex={v === value ? 0 : -1} className={v === value ? "on" : ""} onClick={() => onPick(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

function MenuItem({ on, icon, onClick, children }: { on?: boolean; icon?: ReactNode; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={!!on} className={`menu-item ${on ? "on" : ""}`} onClick={onClick}>
      <span className="menu-check">{on && <Check size={13} />}</span>
      {icon && <span className="menu-icon">{icon}</span>}
      <span>{children}</span>
    </button>
  );
}

function containsSelected(n: Node, id: string | null): boolean {
  return !!id && n.children.some((c) => c.s.id === id || containsSelected(c, id));
}

/** Indent per nesting level; the guide for a row's children runs under its caret. */
const INDENT = 20;

function Row({ node, depth, selectedId, searching }: { node: Node; depth: number; selectedId: string | null; searching: boolean }) {
  const agents = useStore((s) => s.agents);
  const home = useStore((s) => s.home);
  const { s, children } = node;
  const [open, setOpen] = useState(false);
  // A search shows every row it returned, hosts found under an ancestor included.
  const expanded = open || searching || containsSelected(node, selectedId);
  const agent = agents.find((a) => a.id === s.agentId);
  const [renaming, setRenaming] = useState(false);
  const active = s.status === "running" || s.status === "awaiting" || s.status === "starting";
  // What waits on the person: a permission prompt or question, or what a blocked turn needs. Shown on hover.
  const attention = s.status === "awaiting" ? s.attention : s.status === "idle" && s.turnState?.state === "blocked" ? s.turnState.needs || s.turnState.detail : undefined;
  const pad = 8 + depth * INDENT;
  const rowRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const canFork = s.kind !== "subagent" && !!s.nativeId;
  const canNest = s.kind !== "subagent" && !s.role;

  return (
    <>
      <div
        className={`sb-row ${s.id === selectedId ? "selected" : ""} ${s.live ? "live" : ""}`}
        style={{ paddingLeft: pad }}
        title={attention}
        data-session-row={s.id}
        ref={rowRef}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu(true);
        }}
        onClick={(e) => (e.ctrlKey || e.metaKey ? openSplit(s.id) : openSession(s.id))}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => e.key === "Enter" && openSession(s.id)}
      >
        {children.length > 0 ? (
          <button
            className={`caret ${expanded ? "open" : ""}`}
            disabled={searching}
            onClick={(e) => {
              e.stopPropagation();
              setOpen(!expanded);
            }}
            aria-label={expanded ? "Collapse" : "Expand"}
          >
            <ChevronRight size={12} />
          </button>
        ) : (
          <span className="caret-space" />
        )}
        <span className="sb-mark">
          <AgentMark agent={agent} id={s.agentId} size={16} />
          {/* Awaiting: the row's attention dot says it. */}
          {!(attention && s.status === "awaiting") && <StatusDot status={s.status} />}
        </span>
        {renaming ? (
          <input
            className="sb-rename"
            autoFocus
            defaultValue={s.title}
            onClick={(e) => e.stopPropagation()}
            onBlur={(e) => {
              setRenaming(false);
              if (e.target.value.trim() && e.target.value !== s.title) void act(rpc.call("sessions.update", { id: s.id, title: e.target.value.trim() }));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") setRenaming(false);
            }}
          />
        ) : (
          <span className={`sb-title ${active ? "busy" : ""}`} title={batchSummary(s.batches) || undefined}>{displayTitle(node.thread ? threadName(s) : s.title, s.cwd, home) || "…"}</span>
        )}
        {children.length > 0 && !expanded && <span className="sb-count">{children.length}</span>}
        {s.pinned && <Pin size={11} className="sb-pin" />}
        {s.team === s.id && <Users size={11} className="sb-team" aria-label="Team" />}
        {node.thread ? (
          <ThreadWord s={s} state={node.thread.state} pr={node.thread.pr} />
        ) : attention ? (
          <span className="sb-dot attention" role="img" aria-label={attention} />
        ) : (
          s.status === "idle" &&
          s.turnState?.state === "failed" && (
            <span className="sb-turn failed" title={s.turnState.detail} aria-label={s.turnState.detail}>
              <CircleX size={12} />
            </span>
          )
        )}
        {s.unread && !attention && <span className="sb-dot unread" role="img" aria-label="Unread" />}
        <span className="sb-meta">
          {s.origin !== "somnio" ? <OriginIcon origin={s.origin} detail={s.originDetail} size={12} /> : s.cloud && <OriginIcon origin="cloud" size={12} />}
          <span className="sb-time">{relTime(s.updatedAt)}</span>
        </span>
        <span className="sb-actions" onClick={(e) => e.stopPropagation()}>
          <IconButton icon={s.pinned ? PinOff : Pin} label={s.pinned ? "Unpin" : "Pin"} size={13} onClick={() => act(rpc.call("sessions.update", { id: s.id, pinned: !s.pinned }))} />
          <IconButton icon={Archive} label={s.archived ? "Unarchive" : "Archive"} size={13} onClick={() => act(rpc.call("sessions.update", { id: s.id, archived: !s.archived }))} />
          {s.origin === "somnio" && <IconButton icon={Trash2} label="Delete" size={13} onClick={() => deleteSession(s.id, displayTitle(s.title, s.cwd, home) || s.title)} />}
        </span>
      </div>
      {migrating && <MigratePopover s={s} anchor={rowRef.current} open={migrating} onClose={() => setMigrating(false)} />}
      <Popover anchor={rowRef.current} open={menu} onClose={() => setMenu(false)} placement="bottom" width={220}>
        <div className="menu" role="menu" onClick={() => setMenu(false)}>
          {canFork && (
            <button className="menu-item" role="menuitem" onClick={async () => {
              const f = await act(rpc.call("sessions.fork", { id: s.id }));
              if (f) void openSession(f.id);
            }}>
              <GitFork size={14} />
              <span className="grow">Fork</span>
            </button>
          )}
          {canNest && (
            <button className="menu-item" role="menuitem" onClick={() => setView({ kind: "new", under: s.id })}>
              <CornerDownRight size={14} />
              <span className="grow">New nested session</span>
            </button>
          )}
          <button className="menu-item" role="menuitem" onClick={() => openSplit(s.id)}>
            <Columns2 size={14} />
            <span className="grow">Open beside</span>
          </button>
          {s.kind !== "subagent" && s.origin === "somnio" && (
            <button className="menu-item" role="menuitem" onClick={() => setMigrating(true)}>
              <FolderInput size={14} />
              <span className="grow">Migrate</span>
            </button>
          )}
          <div className="menu-sep" />
          <button className="menu-item" role="menuitem" onClick={() => setRenaming(true)}>
            <Pencil size={14} />
            <span className="grow">Rename</span>
          </button>
          <button className="menu-item" role="menuitem" onClick={() => act(rpc.call("sessions.update", { id: s.id, pinned: !s.pinned }))}>
            {s.pinned ? <PinOff size={14} /> : <Pin size={14} />}
            <span className="grow">{s.pinned ? "Unpin" : "Pin"}</span>
          </button>
          <button className="menu-item" role="menuitem" onClick={() => act(rpc.call("sessions.update", { id: s.id, archived: !s.archived }))}>
            <Archive size={14} />
            <span className="grow">{s.archived ? "Unarchive" : "Archive"}</span>
          </button>
          {s.origin === "somnio" && (
            <button className="menu-item danger" role="menuitem" onClick={() => deleteSession(s.id, displayTitle(s.title, s.cwd, home) || s.title)}>
              <Trash2 size={14} />
              <span className="grow">Delete</span>
            </button>
          )}
        </div>
      </Popover>
      {expanded && children.length > 0 && (
        // Nested sessions sit beside a guide line under this row's caret.
        <div className="sb-sub" style={{ ["--rail" as string]: `${pad + 7}px` }}>
          {children.map((c) => (
            <Row key={c.s.id} node={c} depth={depth + 1} selectedId={selectedId} searching={searching} />
          ))}
        </div>
      )}
    </>
  );
}
