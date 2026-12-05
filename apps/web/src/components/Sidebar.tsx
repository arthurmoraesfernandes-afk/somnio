import { Archive, Bot, CircleArrowDown, Layers, PanelLeftClose, Pin, PinOff, RefreshCw, Search, Settings, SquarePen, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { sessionMatches, type SessionOrigin, type SessionSummary } from "@somnio/protocol";

import { desktop, useUpdateReady } from "../desktop";
import { rpc } from "../rpc";
import { act, loadMoreSessions, openSession, setListQuery, setView, toggleSidebar, useStore } from "../store";
import { AgentMark, IconButton, Moon, OriginIcon, StatusDot, relTime } from "./ui";

const ORIGINS: SessionOrigin[] = ["somnio", "cli", "desktop", "ide", "sdk", "cloud"];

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
  const [query, setQuery] = useState(list.query.query ?? "");
  const [searching, setSearching] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const selectedId = view.kind === "session" ? view.id : null;
  const q = list.query;
  useMinuteTick();

  // The server filters; typing waits for a pause before asking again.
  useEffect(() => {
    if (query === (q.query ?? "")) return;
    const t = setTimeout(() => setListQuery({ query: query || undefined }), 200);
    return () => clearTimeout(t);
  }, [query]);

  // Top-level sessions: subagents open from their session's own button, and the server only lists
  // one whose parent is unknown. The server applies the search (a session can match through its
  // subagents); rows edited since loading (archived, say) drop out.
  const visible = useMemo(() => {
    const rest = { ...q, query: undefined, subagents: undefined };
    const rows = [...list.ids].map((id) => sessions[id]).filter((s): s is SessionSummary => !!s && sessionMatches(s, rest) && (s.kind !== "subagent" || !s.parentId || !sessions[s.parentId]));
    return rows.sort((x, y) => Number(!!y.pinned) - Number(!!x.pinned) || y.updatedAt - x.updatedAt || (x.id < y.id ? -1 : 1));
  }, [sessions, list.ids, q]);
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
  const usedOrigins = useMemo(() => ORIGINS.filter((o) => q.origins?.includes(o) || (list.origins.includes(o) && (o !== "sdk" || q.automated))), [list.origins, q.automated, q.origins]);
  const usedAgents = useMemo(() => agents.filter((a) => q.agents?.includes(a.id) || list.agents.includes(a.id)), [agents, list.agents, q.agents]);
  const originFilter = new Set(q.origins ?? []);
  const agentFilter = new Set(q.agents ?? []);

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
          <Moon size={20} />
        </button>
        <div className="grow" />
        <IconButton icon={Search} label="Search" active={searching} onClick={() => setSearching((v) => !v)} />
        <IconButton icon={SquarePen} label="New session" onClick={() => setView({ kind: "new" })} />
        <IconButton icon={PanelLeftClose} label="Hide sidebar" onClick={toggleSidebar} />
      </div>
      {searching && (
        <div className="sb-search">
          <Search size={14} />
          <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="…" onKeyDown={(e) => e.key === "Escape" && (setQuery(""), setSearching(false))} />
          {query && <IconButton icon={X} label="Clear" size={13} onClick={() => setQuery("")} />}
        </div>
      )}
      {(usedOrigins.length > 1 || usedAgents.length > 1 || originFilter.size > 0 || agentFilter.size > 0) && (
        <div className="sb-filters">
          {usedOrigins.map((o) => (
            <button key={o} className={`chip-icon ${originFilter.has(o) ? "on" : ""}`} onClick={() => toggle(originFilter, o, (n) => setListQuery({ origins: [...n] }))}>
              <OriginIcon origin={o} size={13} />
            </button>
          ))}
          {usedOrigins.length > 1 && usedAgents.length > 1 && <span className="sep" />}
          {usedAgents.map((a) => (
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
      <nav className="sb-list" aria-label="Sessions">
        {visible.map((s) => (
          <Row key={s.id} s={s} selectedId={selectedId} />
        ))}
        {list.next !== undefined && <div ref={sentinel} className="sb-more" />}
      </nav>
      <div className="sb-bottom">
        <IconButton icon={Settings} label="Settings" active={view.kind === "settings"} onClick={() => setView({ kind: "settings" })} />
        <IconButton icon={Layers} label="Harness" active={view.kind === "harness"} onClick={() => setView({ kind: "harness" })} />
        {update && <IconButton icon={CircleArrowDown} label={`Restart to update to ${update}`} className="update" onClick={() => void desktop?.installUpdate?.()} />}
        <div className="grow" />
        <IconButton icon={Bot} label="Automated runs" active={!!q.automated} onClick={() => act(rpc.call("settings.save", { showAutomated: !q.automated }))} />
        <IconButton icon={Archive} label="Archived" active={!!q.archived} onClick={() => setListQuery({ archived: !q.archived || undefined })} />
        <IconButton
          icon={RefreshCw}
          label="Rescan history"
          className={refreshing ? "spin" : ""}
          onClick={async () => {
            setRefreshing(true);
            await act(rpc.call("sessions.refreshHistory"));
            setRefreshing(false);
          }}
        />
      </div>
    </aside>
  );
}

function Row({ s, selectedId }: { s: SessionSummary; selectedId: string | null }) {
  const agents = useStore((st) => st.agents);
  // A subagent being viewed keeps its session highlighted.
  const viewingChild = useStore((st) => !!selectedId && selectedId !== s.id && isDescendant(st.sessions, selectedId, s.id));
  const agent = agents.find((a) => a.id === s.agentId);
  const [renaming, setRenaming] = useState(false);
  const active = s.status === "running" || s.status === "awaiting" || s.status === "starting";

  return (
    <>
      <div
        className={`sb-row ${s.id === selectedId || viewingChild ? "selected" : ""} ${s.live ? "live" : ""}`}
        onClick={() => openSession(s.id)}
        onDoubleClick={() => setRenaming(true)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => e.key === "Enter" && openSession(s.id)}
      >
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
          <span className={`sb-title ${active ? "busy" : ""}`}>{s.title || "…"}</span>
        )}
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
    </>
  );
}

function isDescendant(sessions: Record<string, SessionSummary>, id: string, ancestor: string): boolean {
  for (let p = sessions[id]?.parentId, d = 0; p && d < 32; p = sessions[p]?.parentId, d++) if (p === ancestor) return true;
  return false;
}
