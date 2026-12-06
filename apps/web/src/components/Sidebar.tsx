import { Archive, Blocks, Bot, CalendarClock, ChevronRight, CircleArrowDown, FolderOpen, Globe, Layers, PanelLeftClose, Pin, PinOff, RefreshCw, Search, Settings, Plus, Shapes, SlidersHorizontal, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { branchRoot, listedUnder, originAllowed, PRIMARY_ORIGINS, sessionMatches, type SessionOrigin, type SessionSummary } from "@somnio/protocol";

import { browserCommand, desktop, useBrowser, useUpdateReady } from "../desktop";
import { rpc } from "../rpc";
import { act, leaveNarrowSidebar, loadMoreSessions, openSession as storeOpenSession, openSplit, setListQuery, setView as storeSetView, toggleSidebar, useStore } from "../store";
import { AgentMark, IconButton, Logo, OriginIcon, StatusDot, baseName, relTime } from "./ui";
import { displayTitle } from "../tools";

const ORIGINS: SessionOrigin[] = ["somnio", "cli", "desktop", "ide", "sdk", "cloud"];

interface Node {
  s: SessionSummary;
  children: Node[];
}

function buildTree(list: SessionSummary[]): Node[] {
  const nodes = new Map<string, Node>(list.map((s) => [s.id, { s, children: [] }]));
  const roots: Node[] = [];
  for (const n of nodes.values()) {
    // Nested sessions (any vendor) sit under the session that started them; subagents are not
    // listed here (each session's own button shows them) unless their parent is unknown.
    const up = listedUnder(n.s);
    const parent = up && up !== n.s.id ? nodes.get(up) : undefined;
    if (parent) parent.children.push(n);
    else roots.push(n);
  }
  const sort = (a: Node[]) => {
    a.sort((x, y) => Number(!!y.s.pinned) - Number(!!x.s.pinned) || y.s.updatedAt - x.s.updatedAt || (x.s.id < y.s.id ? -1 : 1));
    a.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

let seenSearch = 0;

const openSession = (id: string) => {
  void storeOpenSession(id);
  leaveNarrowSidebar();
};
const setView = (v: Parameters<typeof storeSetView>[0]) => {
  storeSetView(v);
  leaveNarrowSidebar();
};

/** Re-render every minute so relative times stay right. */
function useMinuteTick(): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
}

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const list = useStore((s) => s.list);
  const agents = useStore((s) => s.agents);
  const view = useStore((s) => s.view);
  const update = useUpdateReady();
  const browserOpen = useBrowser().open;
  const [query, setQuery] = useState(list.query.query ?? "");
  const [searching, setSearching] = useState(false);
  const searchNonce = useStore((s) => s.searchNonce);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Once per request: a sidebar shown again later does not reopen the search.
    if (searchNonce <= seenSearch) return;
    seenSearch = searchNonce;
    setSearching(true);
    searchInput.current?.focus();
    searchInput.current?.select();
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
  useMinuteTick();

  // The server filters; typing waits for a pause before asking again.
  useEffect(() => {
    if (query === (q.query ?? "")) return;
    const t = setTimeout(() => setListQuery({ query: query || undefined }), 200);
    return () => clearTimeout(t);
  }, [query]);

  const visible = useMemo(() => {
    // Subagents open from their session's own button: only one whose parent is unknown is listed.
    const rows = [...list.ids].map((id) => sessions[id]).filter((s): s is SessionSummary => !!s && (s.kind !== "subagent" || !s.parentId || !sessions[s.parentId]));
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
  }, [sessions, list.ids, q]);

  const tree = useMemo(() => buildTree(visible), [visible]);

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
  const usedOrigins = useMemo(() => ORIGINS.filter((o) => q.origins?.includes(o) || (list.origins.includes(o) && (PRIMARY_ORIGINS.includes(o) || q.all))), [list.origins, q.all, q.origins]);
  const usedAgents = useMemo(() => agents.filter((a) => q.agents?.includes(a.id) || list.agents.includes(a.id)), [agents, list.agents, q.agents]);
  const originFilter = new Set(q.origins ?? []);
  const agentFilter = new Set(q.agents ?? []);
  const filtered = !!q.all || !!q.archived || originFilter.size > 0 || agentFilter.size > 0;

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
        {desktop?.browser && <IconButton icon={Globe} label="Browser" active={browserOpen} onClick={() => browserCommand({ kind: "toggle" })} />}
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
          <input ref={searchInput} autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="…" onKeyDown={(e) => e.key === "Escape" && (setQuery(""), setSearching(false))} />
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
      <nav className="sb-list" aria-label="Sessions">
        {tree.map((n) => (
          <Row key={n.s.id} node={n} depth={0} selectedId={selectedId} searching={!!q.query} />
        ))}
        {list.next !== undefined && <div ref={sentinel} className="sb-more" />}
      </nav>
      {filtersOpen && (
        <div className="sb-filters">
          <button className={`chip-icon ${q.all ? "on" : ""}`} title="All sessions" aria-label="All sessions" onClick={() => act(rpc.call("settings.save", { showAll: !q.all }))}>
            <Bot size={14} />
          </button>
          <button className={`chip-icon ${q.archived ? "on" : ""}`} title="Archived" aria-label="Archived" onClick={() => setListQuery({ archived: !q.archived || undefined })}>
            <Archive size={14} />
          </button>
          <button
            className={`chip-icon ${refreshing ? "spin" : ""}`}
            title="Rescan history"
            aria-label="Rescan history"
            onClick={async () => {
              setRefreshing(true);
              await act(rpc.call("sessions.refreshHistory"));
              setRefreshing(false);
            }}
          >
            <RefreshCw size={14} />
          </button>
          {(usedOrigins.length > 1 || originFilter.size > 0) && <span className="sep" />}
          {(usedOrigins.length > 1 || originFilter.size > 0) &&
            usedOrigins.map((o) => (
              <button key={o} className={`chip-icon ${originFilter.has(o) ? "on" : ""}`} onClick={() => toggle(originFilter, o, (n) => setListQuery({ origins: [...n] }))}>
                <OriginIcon origin={o} size={13} />
              </button>
            ))}
          {(usedAgents.length > 1 || agentFilter.size > 0) && <span className="sep" />}
          {(usedAgents.length > 1 || agentFilter.size > 0) &&
            usedAgents.map((a) => (
              <button key={a.id} className={`chip-icon ${agentFilter.has(a.id) ? "on" : ""}`} onClick={() => toggle(agentFilter, a.id, (n) => setListQuery({ agents: [...n] }))}>
                <AgentMark agent={a} size={14} />
              </button>
            ))}
          {[...agentFilter].filter((id) => !agents.some((a) => a.id === id)).map((id) => (
            <button key={id} className="chip-icon on" onClick={() => toggle(agentFilter, id, (n) => setListQuery({ agents: [...n] }))}>
              <AgentMark id={id} size={14} />
            </button>
          ))}
        </div>
      )}
      <div className="sb-bottom">
        <IconButton icon={CalendarClock} label="Scheduled tasks" active={view.kind === "tasks"} onClick={() => setView({ kind: "tasks" })} />
        {update && <IconButton icon={CircleArrowDown} label={`Restart to update to ${update}`} className="update" onClick={() => void desktop?.installUpdate?.()} />}
        <div className="grow" />
        <IconButton icon={SlidersHorizontal} label="Filters" active={filtersOpen || filtered} onClick={() => setFiltersOpen((v) => !v)} />
      </div>
    </aside>
  );
}

function containsSelected(n: Node, id: string | null): boolean {
  return !!id && n.children.some((c) => c.s.id === id || containsSelected(c, id));
}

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
  const unseen = useStore((st) => !!st.unseen[s.id]);

  return (
    <>
      <div
        className={`sb-row ${s.id === selectedId ? "selected" : ""} ${s.live ? "live" : ""} ${unseen ? "unseen" : ""}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        data-session-row={s.id}
        onClick={(e) => (e.ctrlKey || e.metaKey ? openSplit(s.id) : openSession(s.id))}
        onDoubleClick={() => setRenaming(true)}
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
          <StatusDot status={s.status} />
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
          <span className={`sb-title ${active ? "busy" : ""}`}>{displayTitle(s.title, s.cwd, home) || "…"}</span>
        )}
        {children.length > 0 && !expanded && <span className="sb-count">{children.length}</span>}
        {s.pinned && <Pin size={11} className="sb-pin" />}
        <span className="sb-meta">
          {s.origin !== "somnio" && <OriginIcon origin={s.origin} detail={s.originDetail} size={12} />}
          <span className="sb-time">{relTime(s.updatedAt)}</span>
        </span>
        <span className="sb-actions" onClick={(e) => e.stopPropagation()}>
          <IconButton icon={s.pinned ? PinOff : Pin} label={s.pinned ? "Unpin" : "Pin"} size={13} onClick={() => act(rpc.call("sessions.update", { id: s.id, pinned: !s.pinned }))} />
          <IconButton icon={Archive} label={s.archived ? "Unarchive" : "Archive"} size={13} onClick={() => act(rpc.call("sessions.update", { id: s.id, archived: !s.archived }))} />
          {s.origin === "somnio" && <IconButton icon={Trash2} label="Delete" size={13} onClick={() => act(rpc.call("sessions.delete", { id: s.id }))} />}
        </span>
      </div>
      {expanded && children.map((c) => <Row key={c.s.id} node={c} depth={depth + 1} selectedId={selectedId} searching={searching} />)}
    </>
  );
}
