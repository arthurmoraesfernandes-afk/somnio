import { Crown, Eye, EyeOff, Hash, Landmark, Layers, Plus, Scale, Send, Target, Trash2, TrendingUp, Users, Zap, FileText, Gavel } from "lucide-react";
import { useEffect, useState } from "react";

import { COUNCIL_USES, type AppSettings, type CouncilLineup, type CouncilSeat, type CouncilSettings, type CouncilUse, type CouncilUseSettings } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, useStore } from "../store";
import { USE_ICON, USE_LABEL } from "./Council";
import { Field, Toggle } from "./Settings";
import { AgentMark, IconButton } from "./ui";

/** Per-use defaults the server applies when a use has no settings of its own. */
const AUTO_DEFAULT: Partial<Record<CouncilUse, boolean>> = { plan: true, tension: true };
const CAN_AUTO: CouncilUse[] = ["plan", "tension"];

function Seat({ seat, onChange, onRemove }: { seat: CouncilSeat; onChange: (s: CouncilSeat) => void; onRemove?: () => void }) {
  const agents = useStore((s) => s.agents);
  const [model, setModel] = useState(seat.model ?? "");
  const [effort, setEffort] = useState(seat.effort ?? "");
  const [mode, setMode] = useState(seat.mode ?? "");
  useEffect(() => setMode(seat.mode ?? ""), [seat.mode]);
  useEffect(() => setModel(seat.model ?? ""), [seat.model]);
  useEffect(() => setEffort(seat.effort ?? ""), [seat.effort]);
  return (
    <div className="cn-seat">
      <AgentMark agent={agents.find((a) => a.id === seat.agentId)} id={seat.agentId} size={16} />
      <select value={seat.agentId} onChange={(e) => onChange({ ...seat, agentId: e.target.value, model: undefined })} aria-label="Agent">
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      <input value={model} placeholder="—" title="Model" aria-label="Model" onChange={(e) => setModel(e.target.value)} onBlur={() => model.trim() !== (seat.model ?? "") && onChange({ ...seat, model: model.trim() || undefined })} />
      <input className="narrow" value={effort} placeholder="—" title="Effort" aria-label="Effort" onChange={(e) => setEffort(e.target.value)} onBlur={() => effort.trim() !== (seat.effort ?? "") && onChange({ ...seat, effort: effort.trim() || undefined })} />
      <input className="narrow" value={mode} placeholder="—" title="Permission mode" aria-label="Permission mode" onChange={(e) => setMode(e.target.value)} onBlur={() => mode.trim() !== (seat.mode ?? "") && onChange({ ...seat, mode: mode.trim() || undefined })} />
      {onRemove && <IconButton icon={Trash2} label="Remove" size={13} onClick={onRemove} />}
    </div>
  );
}

function Seats({ seats, lineup, onChange }: { seats: CouncilSeat[]; lineup: CouncilLineup | null; onChange: (s: CouncilSeat[]) => void }) {
  const agents = useStore((s) => s.agents);
  // Empty: the automatic lineup shows as suggestions; editing one makes the list explicit.
  const shown = seats.length ? seats : lineup?.members.map(({ agentId, model, effort, mode }) => ({ agentId, model, effort, mode })) ?? [];
  return (
    <div className={`cn-seats ${seats.length ? "" : "auto"}`}>
      {shown.map((s, i) => (
        <Seat key={i} seat={s} onChange={(n) => onChange(shown.map((x, j) => (j === i ? n : x)))} onRemove={() => onChange(shown.filter((_, j) => j !== i))} />
      ))}
      <div className="cn-seats-foot">
        {shown.length < 8 && <IconButton icon={Plus} label="Add member" size={14} onClick={() => onChange([...shown, { agentId: agents.find((a) => a.enabled)?.id ?? agents[0]?.id ?? "claude" }])} />}
        {seats.length > 0 && <IconButton icon={Zap} label="Strongest available (Artificial Analysis ranking)" size={14} onClick={() => onChange([])} />}
      </div>
    </div>
  );
}

function Passes({ value, onChange, inherit }: { value?: number; onChange: (n: number | undefined) => void; inherit?: number }) {
  return (
    <div className="seg" role="radiogroup" aria-label="Passes">
      {[1, 2, 3].map((n) => (
        <button key={n} type="button" role="radio" aria-checked={(value ?? inherit) === n} className={value === n ? "on" : !value && inherit === n ? "on inherit" : ""} onClick={() => onChange(value === n && inherit !== undefined ? undefined : n)} title={`${n}`}>
          {n}
        </button>
      ))}
    </div>
  );
}

function NumberInput({ value, placeholder, min, max, step = 1, onCommit }: { value?: number; placeholder: string; min: number; max: number; step?: number; onCommit: (n: number | undefined) => void }) {
  const [v, setV] = useState(value === undefined ? "" : String(value));
  useEffect(() => setV(value === undefined ? "" : String(value)), [value]);
  return (
    <input
      className="narrow"
      type="number"
      min={min}
      max={max}
      step={step}
      value={v}
      placeholder={placeholder}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        const n = v.trim() === "" ? undefined : Math.max(min, Math.min(max, Number(v)));
        if (n !== value && (n === undefined || Number.isFinite(n))) onCommit(n);
      }}
    />
  );
}

function UseEditor({ use, us, council, save }: { use: CouncilUse; us: CouncilUseSettings; council: CouncilSettings; save: (u: CouncilUseSettings) => void }) {
  const [prompt, setPrompt] = useState(us.prompt ?? "");
  useEffect(() => setPrompt(us.prompt ?? ""), [us.prompt]);
  const [lineup, setLineup] = useState<CouncilLineup | null>(null);
  useEffect(() => {
    let live = true;
    void rpc.call("council.lineup", { use }).then((l) => live && setLineup(l), () => undefined);
    return () => {
      live = false;
    };
  }, [use, us.members, council.members]);
  return (
    <div className="cn-use-body">
      {CAN_AUTO.includes(use) && (
        <Field icon={Zap} label={use === "plan" ? "Judge every plan that waits for approval" : "Adjudicate when reviews keep failing"}>
          <Toggle on={us.auto ?? AUTO_DEFAULT[use] ?? false} onChange={(v) => save({ ...us, auto: v })} label="Automatic" />
        </Field>
      )}
      <Field icon={Layers} label="Passes">
        <Passes value={us.passes} inherit={council.passes ?? 3} onChange={(n) => save({ ...us, passes: n })} />
      </Field>
      <Field icon={Send} label="Send the outcome to the session">
        <Toggle on={us.deliver !== false} onChange={(v) => save({ ...us, deliver: v })} label="Send" />
      </Field>
      {use === "hillclimb" && (
        <>
          <Field icon={TrendingUp} label="Most rounds">
            <NumberInput value={us.rounds} placeholder="3" min={1} max={10} onCommit={(n) => save({ ...us, rounds: n })} />
          </Field>
          <Field icon={Target} label="Stop at score">
            <NumberInput value={us.target} placeholder="8.5" min={0} max={10} step={0.5} onCommit={(n) => save({ ...us, target: n })} />
          </Field>
        </>
      )}
      <Field icon={Users} label="Members for this use">
        {us.members?.length ? <Seats seats={us.members} lineup={lineup} onChange={(m) => save({ ...us, members: m.length ? m : undefined })} /> : <IconButton icon={Plus} label="Own members" size={14} onClick={() => save({ ...us, members: lineup?.members.map(({ agentId, model, effort, mode }) => ({ agentId, model, effort, mode })) ?? [] })} />}
      </Field>
      <Field icon={FileText} label="Brief">
        <textarea className="cn-brief" rows={3} value={prompt} placeholder="…" onChange={(e) => setPrompt(e.target.value)} onBlur={() => prompt.trim() !== (us.prompt ?? "") && save({ ...us, prompt: prompt.trim() || undefined })} />
      </Field>
    </div>
  );
}

/** Settings > Council: who sits, how many passes, and each use. */
export function CouncilSettingsPanel({ settings }: { settings: AppSettings }) {
  const c = settings.council ?? {};
  const [lineup, setLineup] = useState<CouncilLineup | null>(null);
  const [openUse, setOpenUse] = useState<CouncilUse | null>(null);
  const agents = useStore((s) => s.agents);
  useEffect(() => {
    let live = true;
    void rpc.call("council.lineup", {}).then((l) => live && setLineup(l), () => undefined);
    return () => {
      live = false;
    };
  }, [c.members, c.chair, agents]);
  const save = (p: Partial<CouncilSettings>) => void act(rpc.call("settings.save", { council: { ...c, ...p } }));
  const saveUse = (use: CouncilUse, us: CouncilUseSettings) => save({ uses: { ...c.uses, [use]: us } });
  return (
    <div className="agent-editor cn-settings">
      <Field icon={Landmark} label="Council">
        <Toggle on={!!c.enabled} onChange={(v) => save({ enabled: v })} label="Council" />
      </Field>
      {c.enabled && (
        <>
          <Field icon={lineup?.mode === "judges" ? Gavel : Users} label={lineup?.mode === "judges" ? "Judges (fewer than three vendors)" : "Members"}>
            <Seats seats={c.members ?? []} lineup={lineup} onChange={(m) => save({ members: m.length ? m : undefined })} />
          </Field>
          {lineup?.mode === "council" && (
            <Field icon={Crown} label="Chair">
              {c.chair ? (
                <Seat seat={c.chair} onChange={(s) => save({ chair: s })} onRemove={() => save({ chair: undefined })} />
              ) : (
                <span className="cn-auto-chair" title={lineup.chair?.label}>
                  <AgentMark agent={agents.find((a) => a.id === lineup.chair?.agentId)} id={lineup.chair?.agentId} size={16} />
                  <IconButton icon={Plus} label="Choose the chair" size={13} onClick={() => lineup.chair && save({ chair: { agentId: lineup.chair.agentId, model: lineup.chair.model } })} />
                </span>
              )}
            </Field>
          )}
          <Field icon={Layers} label="Passes: answers, peer review, synthesis">
            <Passes value={c.passes ?? 3} onChange={(n) => save({ passes: n })} />
          </Field>
          <Field icon={c.anonymize === false ? Eye : EyeOff} label="Anonymous peer review">
            <Toggle on={c.anonymize !== false} onChange={(v) => save({ anonymize: v })} label="Anonymous" />
          </Field>
          <Field icon={Scale} label="Failing reviews before a tension council">
            <NumberInput value={c.tensionAfter} placeholder="3" min={1} max={20} onCommit={(n) => save({ tensionAfter: n })} />
          </Field>
          <div className="cn-uses-list">
            {COUNCIL_USES.map((u) => {
              const Icon = USE_ICON[u];
              const us = c.uses?.[u] ?? {};
              const on = us.enabled !== false;
              return (
                <section key={u} className={`cn-use ${on ? "" : "off"}`}>
                  <div className="cn-use-head">
                    <button className="cn-use-title" aria-expanded={openUse === u} onClick={() => setOpenUse(openUse === u ? null : u)} title={USE_LABEL[u]}>
                      <Icon size={15} />
                      {(us.auto ?? AUTO_DEFAULT[u]) && on && <Zap size={11} className="cn-auto" aria-label="automatic" />}
                      {us.passes && <Hash size={11} aria-label={`${us.passes} passes`} />}
                    </button>
                    <Toggle on={on} onChange={(v) => saveUse(u, { ...us, enabled: v })} label={USE_LABEL[u]} />
                  </div>
                  {openUse === u && on && <UseEditor use={u} us={us} council={c} save={(n) => saveUse(u, n)} />}
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
