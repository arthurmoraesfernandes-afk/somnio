import {
  Bug,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  ClipboardList,
  Crown,
  Eye,
  Gavel,
  Landmark,
  Loader2,
  MessageSquare,
  Palette,
  Play,
  Quote,
  Rocket,
  Scale,
  Signpost,
  Square,
  Trash2,
  TrendingUp,
  Users,
  X,
  ArrowUpRight,
  type LucideIcon,
  UserX,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { COUNCIL_USES, type AppSettings, type CouncilEntry, type CouncilLineup, type CouncilPass, type CouncilRun, type CouncilUse, type CouncilVerdict } from "@somnio/protocol";

import { shownSummary } from "../council";
import { rpc } from "../rpc";
import { act, loadCouncil, openSession, useStore } from "../store";
import { Markdown } from "./Transcript";
import { countText, PopHead } from "./BranchKit";
import { AgentMark, IconButton, relTime } from "./ui";

export const USE_ICON: Record<CouncilUse, LucideIcon> = {
  plan: ClipboardList,
  hillclimb: TrendingUp,
  ui: Palette,
  tension: Scale,
  release: Rocket,
  decision: Signpost,
  debug: Bug,
  custom: MessageSquare,
};

export const USE_LABEL: Record<CouncilUse, string> = {
  plan: "Judge the plan",
  hillclimb: "Hill-climb review",
  ui: "UI improvements",
  tension: "Adjudicate review tension",
  release: "Release review",
  decision: "Design decision",
  debug: "Root cause",
  custom: "Ask the council",
};

const NO_USES: NonNullable<NonNullable<AppSettings["council"]>["uses"]> = {};

const PASS_ICON: Record<CouncilPass["kind"], LucideIcon> = { opinions: Users, review: Eye, synthesis: Crown };

export function VerdictIcon({ verdict, status, size = 13 }: { verdict?: CouncilVerdict; status: CouncilRun["status"] | CouncilEntry["status"]; size?: number }) {
  if (status === "running") return <Loader2 size={size} className="spin s-running" aria-label="running" />;
  if (status === "stopped") return <CircleSlash size={size} className="cn-v stopped" aria-label="stopped" />;
  if (status === "error") return <CircleAlert size={size} className="cn-v s-error" aria-label="error" />;
  if (verdict === "PASS") return <CircleCheck size={size} className="cn-v pass" aria-label="PASS" />;
  if (verdict === "FAIL") return <CircleX size={size} className="cn-v fail" aria-label="FAIL" />;
  return <CircleDot size={size} className="cn-v improve" aria-label={verdict ?? "done"} />;
}

/** The council's runs for a session, newest first, kept fresh by events. */
export function useCouncilRuns(sessionId: string, active = true): CouncilRun[] {
  const council = useStore((s) => s.council);
  const connected = useStore((s) => s.connected);
  useEffect(() => {
    if (active && connected) void loadCouncil(sessionId).catch(() => undefined);
  }, [sessionId, active, connected]);
  return useMemo(() => Object.values(council).filter((r) => r.sessionId === sessionId).sort((a, b) => b.createdAt - a.createdAt), [council, sessionId]);
}

export function useCouncilOn(): boolean {
  return useStore((s) => !!s.settings?.council?.enabled);
}

/** Bumps when the server's council model list changes (a CLI listed new models, a refresh). */
export function useCouncilModelsVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => rpc.on((event) => event === "council.models" && setV((n) => n + 1)), []);
  return v;
}

function useLineup(use?: CouncilUse): CouncilLineup | null {
  const [lu, setLu] = useState<CouncilLineup | null>(null);
  const settings = useStore((s) => s.settings?.council);
  const agents = useStore((s) => s.agents);
  const models = useCouncilModelsVersion();
  useEffect(() => {
    let live = true;
    void rpc.call("council.lineup", { use }).then((l) => live && setLu(l), () => undefined);
    return () => {
      live = false;
    };
  }, [use, settings, agents, models]);
  return lu;
}

function Lineup({ lu }: { lu: CouncilLineup | null }) {
  const agents = useStore((s) => s.agents);
  if (!lu) return null;
  return (
    <span className="cn-lineup" title={lu.members.map((m) => m.label).join(" · ")}>
      {lu.mode === "council" ? <Users size={12} aria-label="council" /> : <Gavel size={12} aria-label="judges" />}
      {lu.members.map((m, i) => (
        <span key={i} className="cn-member" title={m.label}>
          <AgentMark agent={agents.find((a) => a.id === m.agentId)} id={m.agentId} size={14} />
          {lu.chair && lu.chair.agentId === m.agentId && (lu.chair.model ?? "") === (m.model ?? "") && <Crown size={9} className="cn-crown" aria-label="chair" />}
        </span>
      ))}
    </span>
  );
}

/** Pane focus requests from the button's popover. */
let pendingFocus: string | undefined;
const FOCUS_EVENT = "somnio:council-focus";
function focusRun(id: string) {
  pendingFocus = id;
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: id }));
}

function start(sessionId: string, use: CouncilUse, subject?: string, passes?: number) {
  return act(rpc.call("council.start", { use, sessionId, subject: subject?.trim() || undefined, passes }));
}

/** The council's branch of the session button: who sits, start a use, recent runs. */
export function CouncilBranch({ id, paneOpen, onPane }: { id: string; paneOpen: boolean; onPane: () => void }) {
  const runs = useCouncilRuns(id);
  const lu = useLineup();
  const disabled = useStore((s) => s.settings?.council?.uses) ?? NO_USES;
  const busy = runs.filter((r) => r.status === "running").length;
  return (
    <div className="council-branch">
      <PopHead text={countText(busy, runs.length, ["run", "runs"])} paneOpen={paneOpen} onPane={onPane} />
      <LineupText lu={lu} />
      <div className="cn-uses txt" role="toolbar">
        {COUNCIL_USES.filter((u) => disabled[u]?.enabled !== false && u !== "custom").map((u) => (
          <button key={u} className="txt-btn" onClick={() => void start(id, u)}>
            {USE_LABEL[u]}
          </button>
        ))}
        <button
          className="txt-btn"
          onClick={() => {
            pendingFocus = "new";
            if (!paneOpen) onPane();
            else window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: "new" }));
          }}
        >
          {USE_LABEL.custom}
        </button>
      </div>
      {runs.slice(0, 6).map((r) => (
        <button
          key={r.id}
          className="sub-row cn-row"
          title={USE_LABEL[r.use]}
          onClick={() => {
            focusRun(r.id);
            if (!paneOpen) onPane();
          }}
        >
          <RunLine run={r} />
        </button>
      ))}
    </div>
  );
}

function RunLine({ run }: { run: CouncilRun }) {
  const state = run.status === "done" ? run.verdict ?? "done" : run.status === "error" ? "failed" : run.status;
  return (
    <span className="cn-line">
      <span className="cn-use">{USE_LABEL[run.use]}</span>
      <span className={`sa-word cn-v ${run.verdict === "PASS" ? "pass" : run.verdict === "FAIL" ? "fail" : run.status === "running" ? "s-running" : run.status === "error" ? "s-error" : run.status === "stopped" || !run.verdict ? "stopped" : "improve"}`}>{state === "NEEDS_IMPROVEMENT" ? "needs work" : state.toLowerCase()}</span>
      {run.score !== undefined && <span className="sa-chip">{run.score}</span>}
      {run.rounds.length > 1 && <span className="sa-chip">{run.rounds.length} rounds</span>}
      <span className="grow" />
      <span className="cn-time" title={new Date(run.createdAt).toLocaleString()}>
        {relTime(run.updatedAt)}
      </span>
    </span>
  );
}

/** Who sits, as words: "Council: A · B · C (chair)". */
function LineupText({ lu }: { lu: CouncilLineup | null }) {
  if (!lu || !lu.members.length) return null;
  const chairOf = (m: CouncilLineup["members"][number]) => !!lu.chair && lu.chair.agentId === m.agentId && (lu.chair.model ?? "") === (m.model ?? "");
  return (
    <div className="cn-lineup-text" title={lu.members.map((m) => m.label).join(" · ")}>
      {lu.mode === "council" ? "Council" : lu.members.length > 1 ? "Judges" : "Judge"}: {lu.members.map((m) => `${m.label}${chairOf(m) ? " (chair)" : ""}`).join(" · ")}
    </div>
  );
}

/** The council beside the transcript: ask it something, and every run in full. */
export function CouncilPane({ id, onClose }: { id: string; onClose: () => void }) {
  const runs = useCouncilRuns(id);
  const lu = useLineup();
  const [use, setUse] = useState<CouncilUse>("custom");
  const [subject, setSubject] = useState("");
  const [passes, setPasses] = useState<number | undefined>(undefined);
  const [open, setOpen] = useState<Set<string>>(() => new Set(pendingFocus && pendingFocus !== "new" ? [pendingFocus] : runs[0] ? [runs[0].id] : []));
  const [asking, setAsking] = useState(pendingFocus === "new");
  const defaultPasses = useStore((s) => s.settings?.council?.passes ?? 3);
  useEffect(() => {
    pendingFocus = undefined;
    const on = (e: Event) => {
      const d = (e as CustomEvent<string>).detail;
      pendingFocus = undefined;
      if (d === "new") setAsking(true);
      else setOpen((o) => new Set(o).add(d));
    };
    window.addEventListener(FOCUS_EVENT, on);
    return () => window.removeEventListener(FOCUS_EVENT, on);
  }, []);
  const toggle = (rid: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(rid)) n.delete(rid);
      else n.add(rid);
      return n;
    });

  return (
    <aside className="file-view sa-pane cn-pane" aria-label="Council">
      <header className="file-head">
        <Landmark size={14} />
        <span className="sa-count">{runs.length}</span>
        <Lineup lu={lu} />
        <div className="grow" />
        <IconButton icon={MessageSquare} label={USE_LABEL.custom} size={14} active={asking} onClick={() => setAsking(!asking)} />
        <IconButton icon={X} label="Close" size={14} onClick={onClose} />
      </header>
      <div className="sa-body">
        {asking && (
          <form
            className="cn-ask"
            onSubmit={(e) => {
              e.preventDefault();
              void start(id, use, subject, passes).then((r) => {
                if (!r) return;
                setSubject("");
                setAsking(false);
                setOpen((o) => new Set(o).add(r.id));
              });
            }}
          >
            <div className="cn-uses" role="radiogroup">
              {COUNCIL_USES.map((u) => {
                const Icon = USE_ICON[u];
                return (
                  <button key={u} type="button" role="radio" aria-checked={use === u} className={`icon-btn ${use === u ? "active" : ""}`} title={USE_LABEL[u]} aria-label={USE_LABEL[u]} onClick={() => setUse(u)}>
                    <Icon size={14} />
                  </button>
                );
              })}
            </div>
            <textarea value={subject} onChange={(e) => setSubject(e.target.value)} rows={4} placeholder="…" aria-label="Subject" />
            <div className="cn-ask-foot">
              <div className="seg" role="radiogroup" aria-label="Passes">
                {[1, 2, 3].map((n) => (
                  <button key={n} type="button" role="radio" aria-checked={(passes ?? defaultPasses) === n} className={(passes ?? defaultPasses) === n ? "on" : ""} title={`${n}`} onClick={() => setPasses(n)}>
                    {n}
                  </button>
                ))}
              </div>
              <span className="grow" />
              <button type="submit" className="icon-btn primary" aria-label="Start" title="Start">
                <Play size={14} />
              </button>
            </div>
          </form>
        )}
        {runs.map((r) => (
          <RunCard key={r.id} run={r} open={open.has(r.id)} onToggle={() => toggle(r.id)} />
        ))}
      </div>
    </aside>
  );
}

function RunCard({ run, open, onToggle }: { run: CouncilRun; open: boolean; onToggle: () => void }) {
  return (
    <article className={`sa-card cn-card ${open ? "open" : ""}`}>
      <div className="sa-card-head" role="button" tabIndex={0} aria-expanded={open} onClick={onToggle} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onToggle())}>
        <RunLine run={run} />
        {run.status === "running" ? (
          <IconButton icon={Square} label="Stop" size={13} onClick={(e) => (e.stopPropagation(), void act(rpc.call("council.stop", { id: run.id })))} />
        ) : (
          <IconButton icon={Trash2} label="Delete" size={13} onClick={(e) => (e.stopPropagation(), void act(rpc.call("council.delete", { id: run.id })))} />
        )}
      </div>
      {!open && run.summary && <p className="sa-latest clamp">{shownSummary(run.summary, run.dissent)}</p>}
      {open && (
        <div className="cn-detail">
          {run.error && <p className="cn-error">{run.error}</p>}
          {run.summary && (
            <div className="cn-summary">
              <Markdown text={shownSummary(run.summary, run.dissent)} />
            </div>
          )}
          {run.dissent && (
            <blockquote className="cn-dissent">
              <Quote size={12} aria-label="dissent" />
              <Markdown text={run.dissent} />
            </blockquote>
          )}
          <details className="cn-subject">
            <summary>
              <ClipboardList size={12} aria-label="subject" />
            </summary>
            <pre>{run.subject}</pre>
          </details>
          {run.rounds.map((round, ri) => (
            <section key={ri} className="cn-round">
              {run.rounds.length > 1 && (
                <div className="cn-round-head">
                  <TrendingUp size={12} />
                  <span>{ri + 1}</span>
                  {round.score !== undefined && <span className="sa-chip">{round.score}</span>}
                </div>
              )}
              {round.passes.map((p, pi) => (
                <PassView key={pi} pass={p} />
              ))}
            </section>
          ))}
        </div>
      )}
    </article>
  );
}

function PassView({ pass }: { pass: CouncilPass }) {
  const Icon = PASS_ICON[pass.kind];
  return (
    <div className={`cn-pass k-${pass.kind}`}>
      <Icon size={12} className="cn-pass-icon" aria-label={pass.kind} />
      <div className="cn-entries">
        {pass.entries.map((e, i) => (
          <EntryView key={i} entry={e} />
        ))}
      </div>
    </div>
  );
}

function EntryView({ entry }: { entry: CouncilEntry }) {
  const agents = useStore((s) => s.agents);
  const [open, setOpen] = useState(false);
  return (
    <div className={`cn-entry ${open ? "open" : ""} ${entry.dropped ? "dropped" : ""}`}>
      <div className="cn-entry-head" role="button" tabIndex={0} aria-expanded={open} onClick={() => setOpen(!open)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setOpen(!open))}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <AgentMark agent={agents.find((a) => a.id === entry.seat.agentId)} id={entry.seat.agentId} size={13} />
        <span className="cn-label" title={entry.label}>
          {entry.label}
        </span>
        {entry.dropped ? <UserX size={12} className="cn-v stopped" aria-label="sat out" /> : <VerdictIcon verdict={entry.verdict} status={entry.status} size={12} />}
        {entry.score !== undefined && <span className="sa-chip">{entry.score}</span>}
        <span className="grow" />
        {entry.sessionId && <IconButton icon={ArrowUpRight} label="Open" size={12} onClick={(ev) => (ev.stopPropagation(), void openSession(entry.sessionId!))} />}
      </div>
      {open && (entry.text || entry.error) && <div className="cn-entry-body">{entry.text ? <Markdown text={entry.text} /> : <p className="cn-error">{entry.error}</p>}</div>}
    </div>
  );
}
