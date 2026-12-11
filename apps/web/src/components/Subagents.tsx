import { ArrowUpRight, Boxes, Check, Landmark, ChevronDown, ChevronRight, Clock, Hammer, Loader2, PanelRightOpen, Timer, Workflow, X, CircleAlert, Circle, CircleCheck, CircleDot } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { SessionStatus, SessionSummary, SubagentInfo } from "@somnio/protocol";

import { rpc } from "../rpc";
import { loadChildren, openSession, useStore } from "../store";
import { displayTitle } from "../tools";
import { CouncilBranch, useCouncilOn, useCouncilRuns } from "./Council";
import { SwarmBranch, swarmLive, useSwarmRuns } from "./Swarm";
import { AgentMark, IconButton, Popover, relTime } from "./ui";

const WORKING: readonly SessionStatus[] = ["running", "starting", "awaiting"];
export const isWorking = (s: SessionStatus) => WORKING.includes(s);

/** A short span: 42s, 12m, 1h 5m, 2d 3h. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

/** Tokens as 950, 12k, 1.2M. */
function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${n < 10_000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") : Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Time spent working: to now while it works, else to its last activity. */
export function workedMs(a: Pick<SubagentInfo, "status" | "startedAt" | "lastAt">, now: number): number {
  return (isWorking(a.status) ? Math.max(now, a.lastAt) : a.lastAt) - a.startedAt;
}

/** Hosts -> their nested sessions (side chats aside), built once per sessions map and shared by every caller. */
const nestedIndex = new WeakMap<object, Map<string, string[]>>();
function nestedOf(sessions: Record<string, SessionSummary>, id: string): string[] {
  let idx = nestedIndex.get(sessions);
  if (!idx) {
    idx = new Map();
    for (const v of Object.values(sessions)) {
      if (!v.nestedUnder || v.side || v.parentId || v.role) continue;
      const l = idx.get(v.nestedUnder);
      if (l) l.push(v.id);
      else idx.set(v.nestedUnder, [v.id]);
    }
    nestedIndex.set(sessions, idx);
  }
  return idx.get(id) ?? [];
}

/** The ids of a session's subagents and nested sessions, as the store knows them. */
function useChildIds(id: string): string[] {
  const sig = useStore((s) => {
    const out: string[] = [];
    for (const c of s.children[id] ?? []) if (s.sessions[c]?.parentId === id) out.push(c);
    out.push(...nestedOf(s.sessions, id));
    return out.join("\n");
  });
  return useMemo(() => (sig ? sig.split("\n") : []), [sig]);
}

/**
 * The session's subagents with what each did, fetched while `active` and refreshed as they change.
 * Before the first answer the store's summaries stand in.
 */
export function useSubagents(id: string, active: boolean): SubagentInfo[] {
  const ids = useChildIds(id);
  const connected = useStore((s) => s.connected);
  // Changes whenever a child's summary does (status, model, activity).
  const sig = useStore((s) => ids.map((c) => { const v = s.sessions[c]; return v ? `${v.id}:${v.status}:${v.updatedAt}:${v.model ?? ""}` : c; }).join("|"));
  const sessions = useStore((s) => s.sessions);
  const fallback = useMemo(
    () =>
      ids
        .map((c) => sessions[c])
        .filter((v): v is NonNullable<typeof v> => !!v)
        .map((v): SubagentInfo => ({ id: v.id, agentId: v.agentId, title: v.title, kind: v.kind === "subagent" ? "subagent" : "nested", status: v.status, model: v.model, startedAt: v.createdAt, lastAt: v.updatedAt, tools: 0, context: v.context })),
    [ids, sessions],
  );
  const [infos, setInfos] = useState<{ id: string; list: SubagentInfo[] } | null>(null);
  useEffect(() => {
    if (!active || !connected) return;
    let live = true;
    // Bursts of updates (a subagent streaming) are fetched at most every 800 ms.
    const t = setTimeout(() => {
      rpc.call("sessions.subagents", { id }).then(
        (list) => live && setInfos({ id, list }),
        () => undefined,
      );
    }, infos?.id === id ? 800 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, active, connected, sig]);
  // Only subagents: nested sessions are sessions of their own, listed under their parent in the sidebar.
  if (!infos || infos.id !== id) return sortSubs(fallback.filter((f) => f.kind === "subagent"));
  // Summaries the store has since updated keep their newer status.
  const byId = new Map(fallback.map((f) => [f.id, f]));
  return sortSubs(infos.list.filter((i) => i.kind === "subagent").map((i) => {
    const f = byId.get(i.id);
    return f && f.status !== i.status ? { ...i, status: f.status, lastAt: Math.max(i.lastAt, f.lastAt) } : i;
  }));
}

/** Working first, then by latest activity. */
function sortSubs(list: SubagentInfo[]): SubagentInfo[] {
  return [...list].sort((a, b) => Number(isWorking(b.status)) - Number(isWorking(a.status)) || b.lastAt - a.lastAt);
}

/** Re-render every second while something works, so running times count up. */
function useTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return on ? now : Date.now();
}

function StatusIcon({ status, size = 14 }: { status: SessionStatus; size?: number }) {
  if (status === "awaiting") return <CircleDot size={size} className="sa-st s-awaiting" aria-label={status} />;
  if (isWorking(status)) return <Loader2 size={size} className="sa-st spin s-running" aria-label={status} />;
  if (status === "error") return <CircleAlert size={size} className="sa-st s-error" aria-label={status} />;
  return <CircleCheck size={size} className="sa-st s-done" aria-label={status} />;
}

/** A thin bar: how full the subagent's context window is. */
function ContextBar({ ctx }: { ctx?: SubagentInfo["context"] }) {
  if (!ctx || !ctx.used) return null;
  const pct = ctx.max ? Math.min(100, (ctx.used / ctx.max) * 100) : undefined;
  const title = `${tokens(ctx.used)}${ctx.max ? ` / ${tokens(ctx.max)}` : ""}${ctx.estimated ? " ~" : ""}`;
  return (
    <span className="sa-ctx" title={title} aria-label={title}>
      {pct !== undefined && (
        <span className="sa-ctx-bar">
          <span style={{ width: `${Math.max(3, pct)}%` }} className={pct > 85 ? "hot" : ""} />
        </span>
      )}
      <span className="sa-ctx-n">{pct !== undefined ? `${Math.round(pct)}%` : tokens(ctx.used)}</span>
    </span>
  );
}

/** Model, time worked, and how long ago it stopped (or that it is working), and context use. */
function Meta({ a, now }: { a: SubagentInfo; now: number }) {
  const working = isWorking(a.status);
  return (
    <span className="sa-meta">
      {a.model && <span className="sa-model" title={a.model}>{a.model}</span>}
      <span className="sa-chip" title={`${duration(workedMs(a, now))}`}>
        <Timer size={11} />
        {duration(workedMs(a, now))}
      </span>
      {!working && (
        <span className="sa-chip" title={new Date(a.lastAt).toLocaleString()}>
          <Clock size={11} />
          {relTime(a.lastAt)}
        </span>
      )}
      {a.tools > 0 && (
        <span className="sa-chip" title={`${a.tools}`}>
          <Hammer size={11} />
          {a.tools}
        </span>
      )}
      <ContextBar ctx={a.context} />
    </span>
  );
}

/** A side pane a session's button opens. */
export type SidePane = "subagents" | "council" | "swarm" | "team";

type BranchProps = { id: string; paneOpen: boolean; onPane: () => void };

/** The button's top-level branches, each with its own list and side pane. */
const BRANCHES: { key: SidePane; icon: typeof Workflow; label: string }[] = [
  { key: "subagents", icon: Workflow, label: "Subagents" },
  { key: "council", icon: Landmark, label: "Council" },
  { key: "swarm", icon: Boxes, label: "Swarm" },
];

/**
 * The session's subagents and council, beside the context meter: one button whose popover has a
 * branch for each (shown while it has something). Hidden while none has.
 */
export function SubagentsButton({ id, pane, onPane, placement = "top" }: { id: string; pane: SidePane | null; onPane: (p: SidePane) => void; placement?: "top" | "bottom" }) {
  const connected = useStore((s) => s.connected);
  const councilOn = useCouncilOn();
  const isSeat = useStore((s) => !!s.sessions[id]?.role);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const list = useSubagents(id, open);
  const runs = useCouncilRuns(id);
  const working = list.filter((s) => isWorking(s.status)).length;
  const deliberating = runs.filter((r) => r.status === "running").length;
  const swarmOn = useStore((s) => s.settings?.swarm?.enabled !== false);
  // Swarm seats nest under the session: only top-level Somnio sessions host them.
  const canSwarm = useStore((s) => { const v = s.sessions[id]; return !!v && !v.role && v.kind !== "subagent" && (v.origin === "somnio" || v.live); });
  const swarms = useSwarmRuns(id);
  const swarming = swarms.filter(swarmLive).length;
  const shown = BRANCHES.filter((b) => (b.key === "subagents" ? list.length > 0 : b.key === "council" ? (councilOn && !isSeat) || runs.length > 0 : (swarmOn && canSwarm) || swarms.length > 0));
  const [branch, setBranch] = useState<SidePane | null>(null);
  const active = shown.find((b) => b.key === branch) ?? shown[0];

  useEffect(() => {
    if (connected) void loadChildren(id).catch(() => undefined);
  }, [id, connected]);

  if (!shown.length) return null;
  const busy = working + deliberating + swarming;
  const busyOf = (k: SidePane) => (k === "subagents" ? working : k === "council" ? deliberating : swarming);
  // The chip names one branch, like the pickers name their value: the open pane's, else a busy one, else subagents once any ran.
  const lead = shown.find((b) => b.key === pane) ?? shown.find((b) => busyOf(b.key) > 0) ?? shown.find((b) => b.key === "subagents" && list.length > 0) ?? shown[0]!;
  const count = busy || list.length;
  const names = shown.map((b) => b.label).join(" · ");
  return (
    <>
      <button ref={ref} className={`chip value subagents-chip ${open || pane ? "active" : ""} ${busy ? "busy" : ""}`} aria-label={names} title={names} aria-expanded={open} onClick={() => setOpen(!open)}>
        <lead.icon size={14} />
        <span>{lead.label}</span>
        {count > 0 && <span className="chip-n">{count}</span>}
      </button>
      <Popover anchor={ref.current} open={open} onClose={() => setOpen(false)} placement={placement} width={400}>
        {shown.length > 1 && (
          <div className="seg branch-seg" role="tablist">
            {shown.map((b) => (
              <button key={b.key} role="tab" aria-selected={active?.key === b.key} className={active?.key === b.key ? "on" : ""} onClick={() => setBranch(b.key)}>
                <span>{b.label}</span>
                {busyOf(b.key) > 0 && <span className="chip-n">{busyOf(b.key)}</span>}
              </button>
            ))}
          </div>
        )}
        {active?.key === "subagents" && <SubagentsBranch id={id} list={list} close={() => setOpen(false)} paneOpen={pane === "subagents"} onPane={() => (setOpen(false), onPane("subagents"))} />}
        {active?.key === "council" && <CouncilBranch id={id} paneOpen={pane === "council"} onPane={() => (setOpen(false), onPane("council"))} />}
        {active?.key === "swarm" && <SwarmBranch id={id} paneOpen={pane === "swarm"} onPane={() => (setOpen(false), onPane("swarm"))} />}
      </Popover>
    </>
  );
}

function SubagentsBranch({ list, paneOpen, onPane, close }: BranchProps & { list: SubagentInfo[]; close: () => void }) {
  const home = useStore((s) => s.home);
  const agents = useStore((s) => s.agents);
  const working = list.filter((s) => isWorking(s.status)).length;
  const now = useTick(working > 0);
  return (
    <div className="subagents" role="list">
      <div className="sa-pop-head">
        <Workflow size={13} />
        <span className="sa-count">{working ? `${working}/${list.length}` : list.length}</span>
        <span className="grow" />
        <IconButton icon={PanelRightOpen} label="Side pane" size={14} active={paneOpen} onClick={onPane} />
      </div>
      {list.map((s) => (
        <button key={s.id} role="listitem" className="sub-row" onClick={() => (close(), void openSession(s.id))} title={s.title}>
          <span className="sb-mark">
            <AgentMark agent={agents.find((a) => a.id === s.agentId)} id={s.agentId} size={14} />
          </span>
          <span className="sub-text">
            <span className="sub-line">
              <StatusIcon status={s.status} size={12} />
              <span className={`sub-title ${isWorking(s.status) ? "busy" : ""}`}>{displayTitle(s.title, "", home) || "…"}</span>
            </span>
            <Meta a={s} now={now} />
          </span>
        </button>
      ))}
    </div>
  );
}

type Group = "working" | "done" | "failed";
const GROUP_OF = (s: SessionStatus): Group => (isWorking(s) ? "working" : s === "error" ? "failed" : "done");
const GROUP_ICON: Record<Group, typeof Check> = { working: Loader2, done: CircleCheck, failed: CircleAlert };

/** The session's subagents in detail, beside the transcript: grouped by state, each a card that opens to its brief and plan. */
export function SubagentsPane({ id, onClose }: { id: string; onClose: () => void }) {
  const home = useStore((s) => s.home);
  const agents = useStore((s) => s.agents);
  const list = useSubagents(id, true);
  const now = useTick(list.some((s) => isWorking(s.status)));
  const [folded, setFolded] = useState<Set<Group>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggle = <T,>(set: Set<T>, v: T) => {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    return next;
  };
  const groups = (["working", "done", "failed"] as Group[]).map((g) => [g, list.filter((s) => GROUP_OF(s.status) === g)] as const).filter(([, l]) => l.length);

  return (
    <aside className="file-view sa-pane" aria-label="Subagents">
      <header className="file-head">
        <Workflow size={14} />
        <span className="sa-count">{list.length}</span>
        <div className="grow" />
        <IconButton icon={X} label="Close" size={14} onClick={onClose} />
      </header>
      <div className="sa-body">
        {groups.map(([g, l]) => {
          const Icon = GROUP_ICON[g];
          const isFolded = folded.has(g);
          return (
            <section key={g} className={`sa-group g-${g}`}>
              <button className="sa-group-head" aria-expanded={!isFolded} onClick={() => setFolded(toggle(folded, g))}>
                <Icon size={13} className={g === "working" ? "spin" : ""} />
                <span>{l.length}</span>
                {isFolded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              </button>
              {!isFolded &&
                l.map((s) => {
                  const open = expanded.has(s.id);
                  const done = s.plan?.filter((p) => p.status === "completed").length ?? 0;
                  return (
                    <article key={s.id} className={`sa-card ${open ? "open" : ""}`}>
                      <div className="sa-card-head" role="button" tabIndex={0} aria-expanded={open} onClick={() => setExpanded(toggle(expanded, s.id))} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setExpanded(toggle(expanded, s.id)))}>
                        <StatusIcon status={s.status} />
                        <span className="sa-card-title" title={s.title}>
                          {displayTitle(s.title, "", home) || "…"}
                        </span>
                        <span className="sa-card-time" title={new Date(s.lastAt).toLocaleString()}>
                          {isWorking(s.status) ? duration(workedMs(s, now)) : relTime(s.lastAt)}
                        </span>
                        <IconButton
                          icon={ArrowUpRight}
                          label="Open"
                          size={13}
                          onClick={(e) => {
                            e.stopPropagation();
                            void openSession(s.id);
                          }}
                        />
                      </div>
                      {s.progress && isWorking(s.status) && <p className="sa-progress">{s.progress}</p>}
                      {s.latest && <p className={`sa-latest ${open ? "" : "clamp"}`}>{s.latest}</p>}
                      <div className="sa-card-foot">
                        <AgentMark agent={agents.find((a) => a.id === s.agentId)} id={s.agentId} size={13} />
                        {s.kind === "nested" && <Workflow size={11} className="sa-nested" aria-label="nested" />}
                        <Meta a={s} now={now} />
                        {s.plan?.length ? (
                          <span className="sa-chip" title={`${done}/${s.plan.length}`}>
                            <Check size={11} />
                            {done}/{s.plan.length}
                          </span>
                        ) : null}
                      </div>
                      {open && (
                        <div className="sa-detail">
                          {s.task && <pre className="sa-task">{s.task}</pre>}
                          {!!s.plan?.length && (
                            <ul className="sa-plan">
                              {s.plan.map((p, i) => (
                                <li key={i} className={`p-${p.status}`}>
                                  {p.status === "completed" ? <CircleCheck size={12} /> : p.status === "in_progress" ? <Loader2 size={12} className="spin" /> : <Circle size={12} />}
                                  <span>{p.content}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
            </section>
          );
        })}
      </div>
    </aside>
  );
}
