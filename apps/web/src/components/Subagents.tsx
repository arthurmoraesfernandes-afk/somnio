import { Loader2, Circle, CircleCheck } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { batchSummary, type SessionStatus, type SubagentInfo } from "@somnio/protocol";

import { rpc } from "../rpc";
import { isAgentRow, isSubagentOf, nestedOf, nestedSignature, treeOrder, type SubagentRow } from "../subagentTree";
import { loadChildren, openSession, useStore } from "../store";
import { displayTitle } from "../tools";
import { CouncilBranch, useCouncilOn, useCouncilRuns } from "./Council";
import { SwarmBranch, swarmLive, useSwarmRuns } from "./Swarm";
import { countText, PopHead, StateWord } from "./BranchKit";
import { Popover, relTime } from "./ui";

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

/** The ids of a session's own subagents, teammates and reviewers, as the store knows them (nested sessions live in the session tree). */
function useChildIds(id: string): string[] {
  const sig = useStore((s) => {
    const out: string[] = [];
    for (const c of s.children[id] ?? []) if (isSubagentOf(s.sessions[c], id)) out.push(c);
    for (const v of nestedOf(s.sessions, id)) if (isSubagentOf(v, id)) out.push(v.id);
    return out.join("\n");
  });
  return useMemo(() => (sig ? sig.split("\n") : []), [sig]);
}

/**
 * The session's subagents with what each did, fetched while `active` and refreshed as they change.
 * Before the first answer the store's summaries stand in.
 */
export function useSubagents(id: string, active: boolean): SubagentRow[] {
  const ids = useChildIds(id);
  const connected = useStore((s) => s.connected);
  // Changes whenever a child's summary does (status, model, activity, batch phrases).
  const sig = useStore((s) => ids.map((c) => { const v = s.sessions[c]; return v ? `${v.id}:${v.status}:${v.updatedAt}:${v.model ?? ""}:${v.batches?.calls ?? ""}` : c; }).join("|"));
  // Changes whenever a nested session (or a subagent of one the store knows) does: their subagents come from the server only.
  const nest = useStore((s) => nestedSignature(s, id));
  const sessions = useStore((s) => s.sessions);
  const fallback = useMemo(
    () =>
      ids
        .map((c) => sessions[c])
        .filter((v): v is NonNullable<typeof v> => !!v)
        .map((v): SubagentInfo => ({ id: v.id, agentId: v.agentId, title: v.title, ...(v.kind === "subagent" ? { kind: "subagent" } : { kind: "nested", role: v.role }), ...(v.cloud ? { cloud: true } : {}), status: v.status, model: v.model, startedAt: v.createdAt, lastAt: v.updatedAt, tools: 0, context: v.context, ...(v.batches?.phrases.length ? { summary: batchSummary(v.batches) } : {}) })),
    [ids, sessions],
  );
  const [infos, setInfos] = useState<{ id: string; nest: string; list: SubagentInfo[] } | null>(null);
  useEffect(() => {
    // Asked once per session even while closed, so the button shows for children the list never loaded,
    // and again while closed when a nested session changes (the button shows for its subagents too).
    if (!connected || (!active && infos?.id === id && infos.nest === nest)) return;
    let live = true;
    // Bursts of updates (a subagent streaming) are fetched at most every 800 ms.
    const t = setTimeout(() => {
      rpc.call("sessions.subagents", { id }).then(
        (list) => live && setInfos({ id, nest, list }),
        () => undefined,
      );
    }, infos?.id === id ? 800 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, active, connected, active ? sig : "", nest]);
  // The vendor's own subagents and teammates, and nested sessions as groups of theirs (from the server only).
  if (!infos || infos.id !== id) return treeOrder(fallback);
  // Summaries the store has since updated keep their newer status.
  const byId = new Map(fallback.map((f) => [f.id, f]));
  const known = new Set(infos.list.map((i) => i.id));
  return treeOrder([
    ...infos.list.map((i) => {
      const f = byId.get(i.id);
      return f && f.status !== i.status ? { ...i, status: f.status, lastAt: Math.max(i.lastAt, f.lastAt) } : i;
    }),
    // Children the store heard of since the last answer show until the next one.
    ...fallback.filter((f) => !known.has(f.id)),
  ]);
}

/** The words a row carries for what it is: teammate, the agent for a nested session's group, and cloud. */
function KindWords({ a }: { a: SubagentInfo }) {
  const agent = useStore((s) => s.agents.find((x) => x.id === a.agentId)?.name ?? a.agentId);
  return (
    <>
      {a.kind === "teammate" && <span className="sa-word">teammate</span>}
      {a.kind === "nested" && <span className="sa-word">{agent}</span>}
      {a.cloud && <span className="sa-word">cloud</span>}
    </>
  );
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
      <span className="sa-chip">{duration(workedMs(a, now))}</span>
      {!working && (
        <span className="sa-chip" title={new Date(a.lastAt).toLocaleString()}>
          {relTime(a.lastAt)}
        </span>
      )}
      {a.tools > 0 && <span className="sa-chip">{a.tools === 1 ? "1 tool call" : `${a.tools} tool calls`}</span>}
      <ContextBar ctx={a.context} />
    </span>
  );
}

/** A side pane a session's button opens. */
export type SidePane = "subagents" | "council" | "swarm" | "team";

type BranchProps = { id: string; paneOpen: boolean; onPane: () => void };

/** The button's top-level branches, each with its own list and side pane. */
const BRANCHES: { key: SidePane; label: string }[] = [
  { key: "subagents", label: "Subagents" },
  { key: "council", label: "Council" },
  { key: "swarm", label: "Swarm" },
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
  const agentRows = list.filter(isAgentRow);
  const runs = useCouncilRuns(id);
  const working = agentRows.filter((s) => isWorking(s.status)).length;
  const deliberating = runs.filter((r) => r.status === "running").length;
  const swarmOn = useStore((s) => s.settings?.swarm?.enabled !== false);
  // Swarm seats nest under the session: only top-level Somnio sessions host them.
  const canSwarm = useStore((s) => { const v = s.sessions[id]; return !!v && !v.role && v.kind !== "subagent" && (v.origin === "somnio" || v.live); });
  const swarms = useSwarmRuns(id);
  const swarming = swarms.filter(swarmLive).length;
  const shown = BRANCHES.filter((b) => (b.key === "subagents" ? agentRows.length > 0 : b.key === "council" ? (councilOn && !isSeat) || runs.length > 0 : (swarmOn && canSwarm) || swarms.length > 0));
  const [branch, setBranch] = useState<SidePane | null>(null);
  const active = shown.find((b) => b.key === branch) ?? shown[0];

  useEffect(() => {
    if (connected) void loadChildren(id).catch(() => undefined);
  }, [id, connected]);

  if (!shown.length) return null;
  const busy = working + deliberating + swarming;
  const busyOf = (k: SidePane) => (k === "subagents" ? working : k === "council" ? deliberating : swarming);
  // The chip names one branch, like the pickers name their value: the open pane's, else a busy one, else subagents once any ran.
  const lead = shown.find((b) => b.key === pane) ?? shown.find((b) => busyOf(b.key) > 0) ?? shown.find((b) => b.key === "subagents" && agentRows.length > 0) ?? shown[0]!;
  const count = busy || agentRows.length;
  const names = shown.map((b) => b.label).join(" · ");
  return (
    <>
      <button ref={ref} className={`chip value subagents-chip ${open || pane ? "active" : ""} ${busy ? "busy" : ""}`} aria-label={names} title={names} aria-expanded={open} onClick={() => setOpen(!open)}>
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

function SubagentsBranch({ list, paneOpen, onPane, close }: BranchProps & { list: SubagentRow[]; close: () => void }) {
  const home = useStore((s) => s.home);
  const agentRows = list.filter(isAgentRow);
  const working = agentRows.filter((s) => isWorking(s.status)).length;
  const now = useTick(working > 0);
  return (
    <div className="subagents" role="list">
      <PopHead text={countText(working, agentRows.length, ["subagent", "subagents"])} paneOpen={paneOpen} onPane={onPane} />
      {list.map((s) =>
        !isAgentRow(s) ? (
          <button key={s.id} role="listitem" className="sub-row sub-nest" style={s.depth ? { paddingLeft: 8 + s.depth * 14 } : undefined} onClick={() => (close(), void openSession(s.id))} title={s.title}>
            <span className="sub-title">{displayTitle(s.title, "", home) || "…"}</span>
            <KindWords a={s} />
          </button>
        ) : (
        <button key={s.id} role="listitem" className="sub-row" style={s.depth ? { paddingLeft: 8 + s.depth * 14 } : undefined} onClick={() => (close(), void openSession(s.id))} title={s.title}>
          <span className="sub-text">
            <span className="sub-line">
              <span className={`sub-title ${isWorking(s.status) ? "busy" : ""}`}>{displayTitle(s.title, "", home) || "…"}</span>
              <KindWords a={s} />
              <StateWord state={s.status} />
            </span>
            <Meta a={s} now={now} />
          </span>
        </button>
        ),
      )}
    </div>
  );
}

type Group = "working" | "done" | "failed";
const GROUP_OF = (s: SessionStatus): Group => (isWorking(s) ? "working" : s === "error" ? "failed" : "done");
const GROUP_LABEL: Record<Group, string> = { working: "Running", done: "Done", failed: "Failed" };

/**
 * The session's subagents and teammates in detail, beside the transcript: each row nested under the one that
 * started it, filtered by state, each a card that opens to its brief and plan.
 */
export function SubagentsPane({ id, onClose }: { id: string; onClose: () => void }) {
  const home = useStore((s) => s.home);
  const list = useSubagents(id, true);
  const agentRows = list.filter(isAgentRow);
  const now = useTick(agentRows.some((s) => isWorking(s.status)));
  const [filter, setFilter] = useState<Group | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggle = (v: string) => {
    const next = new Set(expanded);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    setExpanded(next);
  };
  const counts = (["working", "done", "failed"] as Group[]).map((g) => [g, agentRows.filter((s) => GROUP_OF(s.status) === g).length] as const).filter(([, n]) => n);
  // A filtered row keeps the rows it nests under, so the tree reads the same.
  const shown = useMemo(() => {
    if (!filter) return list;
    const byId = new Map(list.map((s) => [s.id, s]));
    const keep = new Set<string>();
    for (const s of list) {
      if (!isAgentRow(s) || GROUP_OF(s.status) !== filter) continue;
      for (let cur: SubagentRow | undefined = s, d = 0; cur && !keep.has(cur.id) && d < 32; cur = cur.under ? byId.get(cur.under) : undefined, d++) keep.add(cur.id);
    }
    return list.filter((s) => keep.has(s.id));
  }, [list, filter]);

  return (
    <aside className="file-view sa-pane" aria-label="Subagents">
      <header className="file-head">
        <span className="sa-pane-title">Subagents</span>
        <span className="sa-count">{agentRows.length}</span>
        <div className="grow" />
        <button className="txt-btn" onClick={onClose}>
          Close
        </button>
      </header>
      {counts.length > 1 && (
        <div className="seg sa-filter" role="tablist">
          <button role="tab" aria-selected={!filter} className={!filter ? "on" : ""} onClick={() => setFilter(null)}>
            <span>All</span>
            <span className="chip-n">{agentRows.length}</span>
          </button>
          {counts.map(([g, n]) => (
            <button key={g} role="tab" aria-selected={filter === g} className={filter === g ? "on" : ""} onClick={() => setFilter(filter === g ? null : g)}>
              <span>{GROUP_LABEL[g]}</span>
              <span className="chip-n">{n}</span>
            </button>
          ))}
        </div>
      )}
      <div className="sa-body">
        {shown.map((s) => {
          if (!isAgentRow(s))
            return (
              <div key={s.id} className="sa-nest" style={s.depth ? { marginLeft: s.depth * 16 } : undefined}>
                <button className="txt-btn sa-nest-title" title={s.title} onClick={() => void openSession(s.id)}>
                  {displayTitle(s.title, "", home) || "…"}
                </button>
                <KindWords a={s} />
              </div>
            );
          const open = expanded.has(s.id);
          const done = s.plan?.filter((p) => p.status === "completed").length ?? 0;
          return (
            <article key={s.id} className={`sa-card ${open ? "open" : ""}`} style={s.depth ? { marginLeft: s.depth * 16 } : undefined}>
              <div className="sa-card-head" role="button" tabIndex={0} aria-expanded={open} onClick={() => toggle(s.id)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle(s.id))}>
                <span className="sa-card-title" title={s.title}>
                  {displayTitle(s.title, "", home) || "…"}
                </span>
                <span className="sa-card-time" title={new Date(s.lastAt).toLocaleString()}>
                  {isWorking(s.status) ? duration(workedMs(s, now)) : relTime(s.lastAt)}
                </span>
                <StateWord state={s.status} />
                <button
                  className="txt-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    void openSession(s.id);
                  }}
                >
                  Open
                </button>
              </div>
              {s.summary && <p className={`sa-progress sa-latest ${open ? "" : "clamp"}`}>{s.summary}</p>}
              {s.latest && <p className={`sa-latest ${open ? "" : "clamp"}`}>{s.latest}</p>}
              <div className="sa-card-foot">
                <KindWords a={s} />
                <Meta a={s} now={now} />
                {s.plan?.length ? (
                  <span className="sa-chip" title={`${done}/${s.plan.length}`}>
                    {`${done} of ${s.plan.length} steps`}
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
      </div>
    </aside>
  );
}
