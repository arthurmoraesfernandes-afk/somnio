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
import { Toggle } from "./Settings";
import { AgentSelect, Choice, Field, ModelSelect, NumberChoice, TextButton } from "./SettingsKit";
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

/** A session's reviewers and its latest review (in the session's details). Reviews start when its agent calls ready. */
export function ReviewPanelFor({ summary }: { summary: SessionSummary }) {
  const settings = useStore((s) => s.settings);
  const r = summary.review;
  const enabled = !r?.off && (!!r?.on || (settings?.review?.enabled !== false && (!summary.nestedUnder || !!settings?.review?.nested)));
  return <ReviewPanel summary={summary} enabled={enabled} />;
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

/** An agent and model to run reviews with; the empty choice means another vendor than the author's (or none, for a fallback). */
export function SeatPicker({ value, onChange, empty = "Another vendor than the author" }: { value: SeatChoice | undefined; onChange: (v: SeatChoice | null) => void; empty?: string; autoIcon?: unknown }) {
  return (
    <div className="seat-picker">
      <AgentSelect value={value?.agentId} empty={empty} onChange={(id) => onChange(id ? { agentId: id } : null)} label="Reviewer agent" />
      {value?.agentId && <ModelSelect agentId={value.agentId} value={value.model} onChange={(model) => onChange({ ...value, model })} label="Reviewer model" />}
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
      <Field label="Review before ready" hint="Before a session reports its work as done, independent reviewers check the changes. Off: agents can still ask for a review with the review tool.">
        <Toggle on={r.enabled !== false} onChange={(v) => save({ enabled: v })} label="Review" />
      </Field>
      <Field label="When reviews run" hint="Only when the agent calls the ready or review tool (default), or after every turn that changed files.">
        <Choice value={r.trigger ?? "ready"} options={[{ id: "ready", label: "When the agent asks" }, { id: "changes", label: "After every turn with changes" }]} onChange={(t) => save({ trigger: (t as ReviewSettings["trigger"]) ?? "ready" })} label="When reviews run" />
      </Field>
      <Field label="Reviewer" hint="The agent and model that reviews. Default: a model from another vendor than the one that wrote the change.">
        <SeatPicker value={r.seat} onChange={(seat) => save({ seat: seat ?? undefined })} />
      </Field>
      <Field label="Fallback reviewer" hint="Used when the reviewer can't run (not installed, signed out or failing).">
        <SeatPicker value={r.fallback} onChange={(fallback) => save({ fallback: fallback ?? undefined })} empty="None" />
      </Field>
      <Field label="Reviewer effort" hint="How hard reviewers think. Higher finds more but takes longer and costs more.">
        <Choice value={r.effort ?? "medium"} options={[{ id: "", label: "The CLI's own default" }, { id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }]} onChange={(v) => save({ effort: v ?? "" })} label="Reviewer effort" />
      </Field>
      <Field label="Reviewers per change" hint="How many reviewer kinds check each change, picked from the best matches for what changed.">
        <NumberChoice value={r.count ?? 1} values={[1, 2, 3]} onChange={(n) => n && save({ count: n })} label="Reviewers per change" />
      </Field>
      <Field label="Fix rounds before the council" hint="After this many review-and-fix rounds without approval, the council settles it (when the council is on).">
        <NumberChoice value={r.maxRounds ?? 3} values={[1, 2, 3, 4, 5]} onChange={(n) => n && save({ maxRounds: n })} label="Fix rounds" />
      </Field>
      <Field label="Send findings back to fix" hint="Findings go back to the session's agent to fix, then get reviewed again.">
        <Toggle on={r.autoFix !== false} onChange={(v) => save({ autoFix: v })} label="Auto fix" />
      </Field>
      <Field label="Security changes get a second reviewer" hint="Changes to authentication, permissions, secrets or similar get one more reviewer from another vendor.">
        <Toggle on={r.guard !== false} onChange={(v) => save({ guard: v })} label="Second reviewer" />
      </Field>
      <Field label="Review nested sessions too" hint="Sessions started inside another session are reviewed as well, not only top-level ones.">
        <Toggle on={!!r.nested} onChange={(v) => save({ nested: v })} label="Nested" />
      </Field>
      <Field label="Instructions for every reviewer" hint="Extra instructions added to every reviewer's prompt.">
        <LazyArea value={r.instructions ?? ""} onCommit={(v) => save({ instructions: v || undefined })} />
      </Field>
      <div className="review-catalog">
        {kinds.map((k) => (
          <div key={k.id} className={`review-cat ${k.off ? "off" : ""}`}>
            <div className="review-cat-head">
              <button type="button" className="review-cat-name" onClick={() => setOpen(open === k.id ? null : k.id)} title={k.description}>
                {k.name}
              </button>
              <div className="grow" />
              <button type="button" className={`text-btn ${r.kinds?.includes(k.id) ? "on" : ""}`} aria-pressed={!!r.kinds?.includes(k.id)} title="Always run this reviewer, for every session" onClick={() => save({ kinds: r.kinds?.includes(k.id) ? r.kinds.filter((x) => x !== k.id) : [...(r.kinds ?? []), k.id] })}>
                {r.kinds?.includes(k.id) ? "Always" : "When it fits"}
              </button>
              <Toggle on={!k.off} onChange={(v) => saveKind({ ...k, off: !v || undefined })} label={k.name} />
            </div>
            {open === k.id && <KindEditor key={`${k.id}:${resets[k.id] ?? 0}`} kind={k} edited={catalog.some((x) => x.id === k.id)} onSave={saveKind} onReset={() => resetKind(k.id)} />}
          </div>
        ))}
        <TextButton onClick={addKind}>+ Add reviewer kind</TextButton>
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
        {kind.builtin ? (
          edited && <TextButton onClick={onReset}>Reset</TextButton>
        ) : (
          <TextButton onClick={onReset} danger>
            Delete
          </TextButton>
        )}
      </div>
    </div>
  );
}

function LazyArea({ value, onCommit, rows = 3 }: { value: string; onCommit: (v: string) => void; rows?: number }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return <textarea className="lazy-area" rows={rows} value={v} spellCheck={false} onChange={(e) => setV(e.target.value)} onBlur={() => v.trim() !== value.trim() && onCommit(v.trim())} />;
}
