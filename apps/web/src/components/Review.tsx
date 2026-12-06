import {
  ArrowUpRight,
  Bot,
  Check,
  CircleCheck,
  CopyCheck,
  FileDiff,
  Gauge,
  Flag,
  Layers,
  Loader2,
  MessageSquareText,
  Network,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  ShieldX,
  Square,
  Star,
  Trash2,
  Undo2,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { AppSettings, ReviewerKind, ReviewerPick, ReviewSettings, SeatChoice, SessionSummary } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, getState, openSession, useStore } from "../store";
import { Field, Toggle } from "./Settings";
import { AgentMark, IconButton, Popover } from "./ui";

/** Reviewer kinds, fetched once and refreshed when settings change. */
function useKinds(): ReviewerKind[] {
  const settings = useStore((s) => s.settings);
  const [kinds, setKinds] = useState<ReviewerKind[]>([]);
  useEffect(() => {
    let live = true;
    void rpc.call("reviews.kinds").then(
      (k) => live && setKinds(k),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [settings?.review]);
  return kinds;
}

const STATE_ICON: Record<string, [LucideIcon, string]> = {
  reviewing: [Loader2, "spin"],
  passed: [ShieldCheck, "ok"],
  changes: [ShieldAlert, "warn"],
  stopped: [ShieldX, "err"],
  failed: [ShieldX, "err"],
};

/** Whether a session's work can be reviewed at all (Somnio's own top-level sessions, not seats). */
export function reviewable(s: SessionSummary): boolean {
  return s.origin === "somnio" && s.kind === "top" && !s.role;
}

/** The session header's review control: its state at a glance, and its reviewers on click. */
export function ReviewButton({ summary }: { summary: SessionSummary }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const settings = useStore((s) => s.settings);
  const r = summary.review;
  const enabled = !r?.off && (!!r?.on || (settings?.review?.enabled !== false && (!summary.nestedUnder || !!settings?.review?.nested)));
  const [Icon, tone] = !enabled ? [ShieldOff, "muted"] : (r?.state && STATE_ICON[r.state]) || [Shield, "muted"];
  const label = !enabled ? "Review off" : r?.state ? `Review ${r.state}${r.verdict ? ` · ${r.verdict}` : ""}` : "Review";
  return (
    <>
      <button ref={ref} type="button" className={`icon-btn review-btn ${tone} ${open ? "active" : ""}`} title={label} aria-label={label} onClick={() => setOpen(!open)}>
        <Icon size={16} strokeWidth={1.8} className={tone === "spin" ? "spin" : undefined} />
      </button>
      <Popover anchor={ref.current} open={open} onClose={() => setOpen(false)} placement="bottom" width={360}>
        {open && <ReviewPanel summary={summary} enabled={enabled} />}
      </Popover>
    </>
  );
}

function ReviewPanel({ summary, enabled }: { summary: SessionSummary; enabled: boolean }) {
  const kinds = useKinds();
  const agents = useStore((s) => s.agents);
  const [picks, setPicks] = useState<ReviewerPick[] | null>(null);
  const id = summary.id;
  const r = summary.review;
  useEffect(() => {
    let live = true;
    void rpc.call("reviews.recommend", { id }).then(
      (p) => live && setPicks(p),
      () => live && setPicks([])
    );
    return () => {
      live = false;
    };
  }, [id, r?.reviewed]);
  const assigned = r?.kinds ?? [];
  const byId = new Map(kinds.map((k) => [k.id, k]));
  const ranked = picks ?? [];
  const top = ranked[0]?.kind;
  const maxScore = Math.max(1, ...ranked.map((p) => p.score));
  const rows = [...ranked.filter((p) => byId.has(p.kind)), ...kinds.filter((k) => !k.off && !ranked.some((p) => p.kind === k.id)).map((k) => ({ kind: k.id, score: 0, why: [] as string[] }))];
  const assign = (p: { kinds?: string[]; seat?: SeatChoice | null; off?: boolean; on?: boolean }) => act(rpc.call("reviews.assign", { id, ...p }));
  const toggleKind = (k: string) => assign({ kinds: assigned.includes(k) ? assigned.filter((x) => x !== k) : [...assigned, k] });
  const running = r?.state === "reviewing";
  return (
    <div className="review-pop">
      <div className="review-top">
        <Toggle on={enabled} onChange={(v) => assign(v ? { off: false, on: true } : { off: true, on: false })} label="Review" />
        <div className="grow" />
        {running ? (
          <IconButton icon={Square} label="Stop review" onClick={() => act(rpc.call("reviews.stop", { id }))} />
        ) : (
          <IconButton icon={r?.state ? RotateCcw : Play} label="Review now" onClick={() => act(rpc.call("reviews.run", { id }))} />
        )}
      </div>
      {!!r?.runs?.length && (
        <div className="review-runs">
          {r.runs.map((run) => (
            <div key={run.kind} className={`review-run ${run.state}`}>
              <AgentMark agent={agents.find((a) => a.id === run.agentId)} id={run.agentId} size={16} />
              <span className="review-kind">{byId.get(run.kind)?.name ?? run.kind}</span>
              {run.state === "running" ? (
                <Loader2 size={13} className="spin" />
              ) : run.state === "error" ? (
                <span className="verdict err" title={run.error}>
                  !
                </span>
              ) : (
                <span className={`verdict ${run.verdict === "PASS" ? "ok" : run.verdict === "FAIL" ? "err" : "warn"}`} title={`${run.critical ?? 0} critical · ${run.important ?? 0} important · ${run.minor ?? 0} minor`}>
                  {run.verdict}
                </span>
              )}
              <div className="grow" />
              {r.round ? <span className="review-round" title="Round">{r.round}</span> : null}
              {run.seatId && <IconButton icon={ArrowUpRight} label="Open reviewer" size={14} onClick={() => void openSession(run.seatId!)} />}
            </div>
          ))}
        </div>
      )}
      <div className="review-kinds">
        {rows.map((p) => {
          const k = byId.get(p.kind)!;
          const on = assigned.includes(p.kind);
          return (
            <button key={p.kind} type="button" className={`review-kind-row ${on ? "on" : ""}`} onClick={() => void toggleKind(p.kind)} title={[k.description, ...p.why].join("\n")}>
              <span className="check">{on && <Check size={12} />}</span>
              <span className="review-kind">{k.name}</span>
              {p.kind === top && !assigned.length && <Star size={12} className="review-star" aria-label="Recommended" />}
              <div className="grow" />
              <span className="score" style={{ width: `${Math.round((p.score / maxScore) * 40)}px` }} />
            </button>
          );
        })}
      </div>
      <SeatPicker value={r?.seat} onChange={(seat) => void assign({ seat })} />
    </div>
  );
}

/** An agent (with an optional model) to run reviews with; the first button means another vendor than the author's. */
export function SeatPicker({ value, onChange, autoIcon = Network }: { value: SeatChoice | undefined; onChange: (v: SeatChoice | null) => void; autoIcon?: LucideIcon }) {
  const all = useStore((s) => s.agents);
  const agents = all.filter((a) => a.enabled);
  const AutoIcon = autoIcon;
  const [model, setModel] = useState(value?.model ?? "");
  useEffect(() => setModel(value?.model ?? ""), [value?.model]);
  // A model still being typed is saved when the picker goes away (a popover closing on an outside click).
  const pending = useRef<() => void>(() => undefined);
  pending.current = () => {
    if (value?.agentId && model.trim() !== (value.model ?? "")) onChange({ ...value, model: model.trim() || undefined });
  };
  useEffect(() => () => pending.current(), []);
  return (
    <div className="seat-picker">
      <div className="seg wrap">
        <button type="button" className={!value?.agentId ? "on" : ""} onClick={() => onChange(null)} title="Another vendor" aria-label="Another vendor">
          <AutoIcon size={14} />
        </button>
        {agents.map((a) => (
          <button key={a.id} type="button" className={value?.agentId === a.id ? "on" : ""} onClick={() => onChange({ agentId: a.id })} title={a.name} aria-label={a.name}>
            <AgentMark agent={a} size={16} />
          </button>
        ))}
      </div>
      {value?.agentId && (
        <input
          className="mono"
          value={model}
          placeholder={agents.find((a) => a.id === value.agentId)?.defaultModel || "—"}
          spellCheck={false}
          onChange={(e) => setModel(e.target.value)}
          onBlur={() => pending.current()}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
      )}
    </div>
  );
}

/** Settings > Review: defaults for every session, and the reviewer kinds. */
export function ReviewSettingsPanel({ settings }: { settings: AppSettings }) {
  const r = settings.review ?? {};
  const kinds = useKinds();
  // Only the changed fields go out (null clears one): the server applies them to its latest settings.
  const save = (p: Partial<ReviewSettings>) => act(rpc.call("settings.save", { review: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v === undefined ? null : v])) as ReviewSettings }));
  const [resets, setResets] = useState<Record<string, number>>({});
  const [open, setOpen] = useState<string | null>(null);
  const catalog = r.kindsCatalog ?? [];
  const latestCatalog = () => getState().settings?.review?.kindsCatalog ?? [];
  const saveKind = (k: ReviewerKind) => save({ kindsCatalog: [...latestCatalog().filter((x) => x.id !== k.id), k] });
  // A reset editor remounts once the reset kind has come back, so its fields show the built-in values.
  const [resetting, setResetting] = useState<string | null>(null);
  useEffect(() => {
    // Only once the override is really gone (an earlier edit's refresh can arrive first).
    if (!resetting || latestCatalog().some((x) => x.id === resetting)) return;
    setResets((r) => ({ ...r, [resetting]: (r[resetting] ?? 0) + 1 }));
    setResetting(null);
  }, [kinds]);
  const resetKind = (id: string) => {
    setResetting(id);
    void save({ kindsCatalog: latestCatalog().filter((x) => x.id !== id) });
  };
  const addKind = () => {
    let n = 1;
    while (kinds.some((k) => k.id === `custom-${n}`)) n++;
    const k: ReviewerKind = { id: `custom-${n}`, name: `Custom ${n}`, description: "", prompt: "" };
    void saveKind(k);
    setOpen(k.id);
  };
  return (
    <div className="panel">
      <div className="panel-hero">
        <ShieldCheck size={30} strokeWidth={1.5} />
      </div>
      <Field icon={Shield} label="Review before ready">
        <Toggle on={r.enabled !== false} onChange={(v) => save({ enabled: v })} label="Review" />
      </Field>
      <Field icon={Flag} label="When: a turn with new changes, or only when the agent calls ready">
        <div className="seg">
          {(
            [
              ["changes", FileDiff],
              ["ready", Flag],
            ] as const
          ).map(([t, Icon]) => (
            <button key={t} className={(r.trigger ?? "changes") === t ? "on" : ""} onClick={() => save({ trigger: t })} title={t} aria-label={t}>
              <Icon size={14} />
            </button>
          ))}
        </div>
      </Field>
      <Field icon={Bot} label="Reviewer">
        <SeatPicker value={r.seat} onChange={(seat) => save({ seat: seat ?? undefined })} />
      </Field>
      <Field icon={Undo2} label="Fallback reviewer">
        <SeatPicker value={r.fallback} onChange={(fallback) => save({ fallback: fallback ?? undefined })} autoIcon={ShieldOff} />
      </Field>
      <Field icon={Gauge} label="Reviewer effort">
        <div className="seg text">
          {(
            [
              ["", "CLI"],
              ["low", "low"],
              ["medium", "medium"],
              ["high", "high"],
            ] as const
          ).map(([v, label]) => (
            <button key={label} className={(r.effort ?? "medium") === v ? "on" : ""} onClick={() => save({ effort: v })}>
              {label}
            </button>
          ))}
        </div>
      </Field>
      <Field icon={Layers} label="Reviewers per change (top recommendations)">
        <div className="seg text">
          {[1, 2, 3].map((n) => (
            <button key={n} className={(r.count ?? 1) === n ? "on" : ""} onClick={() => save({ count: n })}>
              {n}
            </button>
          ))}
        </div>
      </Field>
      <Field icon={Repeat} label="Fix rounds before the council">
        <div className="seg text">
          {[1, 2, 3, 4, 5].map((n) => (
            <button key={n} className={(r.maxRounds ?? 3) === n ? "on" : ""} onClick={() => save({ maxRounds: n })}>
              {n}
            </button>
          ))}
        </div>
      </Field>
      <Field icon={Wrench} label="Send findings back to fix">
        <Toggle on={r.autoFix !== false} onChange={(v) => save({ autoFix: v })} label="Auto fix" />
      </Field>
      <Field icon={CopyCheck} label="Security changes get a second reviewer">
        <Toggle on={r.guard !== false} onChange={(v) => save({ guard: v })} label="Second reviewer" />
      </Field>
      <Field icon={Network} label="Review nested sessions too">
        <Toggle on={!!r.nested} onChange={(v) => save({ nested: v })} label="Nested" />
      </Field>
      <Field icon={MessageSquareText} label="Instructions for every reviewer">
        <LazyArea value={r.instructions ?? ""} onCommit={(v) => save({ instructions: v || undefined })} />
      </Field>
      <div className="review-catalog">
        {kinds.map((k) => (
          <div key={k.id} className={`review-cat ${k.off ? "off" : ""}`}>
            <div className="review-cat-head">
              <button type="button" className="review-cat-name" onClick={() => setOpen(open === k.id ? null : k.id)} title={k.description}>
                {k.name}
              </button>
              {r.kinds?.includes(k.id) && <CircleCheck size={13} className="review-star" aria-label="Default" />}
              <div className="grow" />
              <IconButton icon={Star} label="Default for every session" size={14} active={!!r.kinds?.includes(k.id)} onClick={() => save({ kinds: r.kinds?.includes(k.id) ? r.kinds.filter((x) => x !== k.id) : [...(r.kinds ?? []), k.id] })} />
              <Toggle on={!k.off} onChange={(v) => saveKind({ ...k, off: !v || undefined })} label={k.name} />
            </div>
            {open === k.id && <KindEditor key={`${k.id}:${resets[k.id] ?? 0}`} kind={k} edited={catalog.some((x) => x.id === k.id)} onSave={saveKind} onReset={() => resetKind(k.id)} />}
          </div>
        ))}
        <IconButton icon={Plus} label="Add reviewer kind" onClick={addKind} />
      </div>
    </div>
  );
}

function KindEditor({ kind, edited, onSave, onReset }: { kind: ReviewerKind; edited: boolean; onSave: (k: ReviewerKind) => void; onReset: () => void }) {
  const [d, setD] = useState(kind);
  useEffect(() => setD(kind), [kind]);
  const commit = (p: Partial<ReviewerKind>) => {
    const next = { ...d, ...p };
    setD(next);
    if (JSON.stringify(next) !== JSON.stringify(kind)) onSave(next);
  };
  const list = (v: string[] | undefined) => (v ?? []).join(", ");
  const parse = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
  return (
    <div className="kind-editor">
      {!kind.builtin && <input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} onBlur={() => commit({ name: d.name.trim() || kind.name })} />}
      <input value={d.description} placeholder="—" onChange={(e) => setD({ ...d, description: e.target.value })} onBlur={() => commit({ description: d.description })} />
      <LazyArea value={kind.prompt} rows={5} onCommit={(prompt) => commit({ prompt })} />
      <input className="mono" defaultValue={list(kind.paths)} placeholder="**/*.tsx, **/auth*" title="Paths" onBlur={(e) => commit({ paths: parse(e.target.value) })} />
      <input className="mono" defaultValue={list(kind.words)} placeholder="ui, layout" title="Words" onBlur={(e) => commit({ words: parse(e.target.value) })} />
      <SeatPicker value={kind.seat} onChange={(seat) => commit({ seat: seat ?? undefined })} />
      <div className="kind-actions">
        {kind.builtin ? edited && <IconButton icon={RotateCcw} label="Reset" onClick={onReset} /> : <IconButton icon={Trash2} label="Delete" onClick={onReset} />}
      </div>
    </div>
  );
}

function LazyArea({ value, onCommit, rows = 3 }: { value: string; onCommit: (v: string) => void; rows?: number }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return <textarea className="lazy-area" rows={rows} value={v} spellCheck={false} onChange={(e) => setV(e.target.value)} onBlur={() => v.trim() !== value.trim() && onCommit(v.trim())} />;
}
