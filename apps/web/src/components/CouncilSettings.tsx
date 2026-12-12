import { useEffect, useState } from "react";

import { COUNCIL_USES, type AppSettings, type CouncilLineup, type CouncilSeat, type CouncilSettings, type CouncilUse, type CouncilUseSettings } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, useStore } from "../store";
import { USE_LABEL, useCouncilModelsVersion } from "./Council";
import { Toggle } from "./Settings";
import { AgentSelect, EffortSelect, Field, ModeSelect, ModelSelect, NumberChoice, TextButton } from "./SettingsKit";

/** Per-use defaults the server applies when a use has no settings of its own. */
const AUTO_DEFAULT: Partial<Record<CouncilUse, boolean>> = { plan: true, tension: true };
const CAN_AUTO: CouncilUse[] = ["plan", "tension"];

function Seat({ seat, onChange, onRemove }: { seat: CouncilSeat; onChange: (s: CouncilSeat) => void; onRemove?: () => void }) {
  const agents = useStore((s) => s.agents);
  const driver = agents.find((a) => a.id === seat.agentId)?.driver;
  return (
    <div className="cn-seat">
      <AgentSelect
        value={seat.agentId}
        onChange={(id) => {
          if (!id) return;
          // Effort and permission values are per driver: they carry over only to an agent with the same one.
          const same = agents.find((a) => a.id === id)?.driver === driver;
          onChange(same ? { ...seat, agentId: id, model: undefined } : { agentId: id });
        }}
      />
      <ModelSelect agentId={seat.agentId} value={seat.model} onChange={(model) => onChange({ ...seat, model })} />
      <EffortSelect driver={driver} value={seat.effort} onChange={(effort) => onChange({ ...seat, effort })} />
      <ModeSelect driver={driver} value={seat.mode} onChange={(mode) => onChange({ ...seat, mode })} />
      {onRemove && (
        <TextButton onClick={onRemove} danger>
          Remove
        </TextButton>
      )}
    </div>
  );
}

function Seats({ seats, lineup, onChange }: { seats: CouncilSeat[]; lineup: CouncilLineup | null; onChange: (s: CouncilSeat[]) => void }) {
  const agents = useStore((s) => s.agents);
  const [refreshing, setRefreshing] = useState(false);
  // Asks every CLI for its models again; the lineup follows through the council.models event.
  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void act(rpc.call("council.models", { refresh: true })).finally(() => setRefreshing(false));
  };
  // Empty: the automatic lineup shows as suggestions; editing one makes the list explicit.
  const shown = seats.length ? seats : lineup?.members.map(({ agentId, model, effort, mode }) => ({ agentId, model, effort, mode })) ?? [];
  return (
    <div className={`cn-seats ${seats.length ? "" : "auto"}`}>
      {shown.map((s, i) => (
        <Seat key={i} seat={s} onChange={(n) => onChange(shown.map((x, j) => (j === i ? n : x)))} onRemove={() => onChange(shown.filter((_, j) => j !== i))} />
      ))}
      <div className="cn-seats-foot">
        {shown.length < 8 && <TextButton onClick={() => onChange([...shown, { agentId: agents.find((a) => a.enabled)?.id ?? agents[0]?.id ?? "claude" }])}>+ Add member</TextButton>}
        {seats.length > 0 && (
          <TextButton onClick={() => onChange([])} title="Picks the strongest model of each installed vendor (Artificial Analysis ranking)">
            Use the strongest available
          </TextButton>
        )}
        <TextButton onClick={refresh} title="Ask each agent for its models again">
          {refreshing ? "Refreshing…" : "Refresh models"}
        </TextButton>
      </div>
    </div>
  );
}

function Passes({ value, onChange, inherit }: { value?: number; onChange: (n: number | undefined) => void; inherit?: number }) {
  return <NumberChoice value={value} values={[1, 2, 3]} onChange={onChange} empty={inherit !== undefined ? `Same as the council (${inherit})` : undefined} label="Passes" />;
}

function UseEditor({ use, us, council, save }: { use: CouncilUse; us: CouncilUseSettings; council: CouncilSettings; save: (u: CouncilUseSettings) => void }) {
  const [prompt, setPrompt] = useState(us.prompt ?? "");
  useEffect(() => setPrompt(us.prompt ?? ""), [us.prompt]);
  const [lineup, setLineup] = useState<CouncilLineup | null>(null);
  const models = useCouncilModelsVersion();
  useEffect(() => {
    let live = true;
    void rpc.call("council.lineup", { use }).then((l) => live && setLineup(l), () => undefined);
    return () => {
      live = false;
    };
  }, [use, us.members, council.members, models]);
  return (
    <div className="cn-use-body">
      {CAN_AUTO.includes(use) && (
        <Field label={use === "plan" ? "Judge every plan that waits for approval" : "Adjudicate when reviews keep failing"} hint="Starts this council by itself, without anyone calling it.">
          <Toggle on={us.auto ?? AUTO_DEFAULT[use] ?? false} onChange={(v) => save({ ...us, auto: v })} label="Automatic" />
        </Field>
      )}
      <Field label="Passes" hint="1: each member answers. 2: members also review each other's answers. 3: the chair then writes one synthesis.">
        <Passes value={us.passes} inherit={council.passes ?? 3} onChange={(n) => save({ ...us, passes: n })} />
      </Field>
      <Field label="Send the outcome to the session" hint="Posts the council's verdict into the session that asked, so the agent acts on it.">
        <Toggle on={us.deliver !== false} onChange={(v) => save({ ...us, deliver: v })} label="Send" />
      </Field>
      {use === "hillclimb" && (
        <>
          <Field label="Most rounds" hint="How many improve-and-score rounds hill climbing runs at most.">
            <NumberChoice value={us.rounds} values={[1, 2, 3, 4, 5, 6, 8, 10]} empty="Default (3)" label="Most rounds" onChange={(n) => save({ ...us, rounds: n })} />
          </Field>
          <Field label="Stop at score" hint="Hill climbing stops early once the council scores the result at least this high (out of 10).">
            <NumberChoice value={us.target} values={[6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10]} empty="Default (8.5)" label="Stop at score" onChange={(n) => save({ ...us, target: n })} />
          </Field>
        </>
      )}
      <Field label="Members for this use" hint="By default this use sits the council's members. Give it its own to change who answers here only.">
        {us.members?.length ? (
          <Seats seats={us.members} lineup={lineup} onChange={(m) => save({ ...us, members: m.length ? m : undefined })} />
        ) : (
          <TextButton onClick={() => save({ ...us, members: lineup?.members.map(({ agentId, model, effort, mode }) => ({ agentId, model, effort, mode })) ?? [] })}>Use own members</TextButton>
        )}
      </Field>
      <Field label="Brief" hint="Extra instructions every member reads for this use.">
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
  const models = useCouncilModelsVersion();
  useEffect(() => {
    let live = true;
    void rpc.call("council.lineup", {}).then((l) => live && setLineup(l), () => undefined);
    return () => {
      live = false;
    };
  }, [c.members, c.chair, agents, models]);
  const save = (p: Partial<CouncilSettings>) => void act(rpc.call("settings.save", { council: { ...c, ...p } }));
  const saveUse = (use: CouncilUse, us: CouncilUseSettings) => save({ uses: { ...c.uses, [use]: us } });
  return (
    <div className="panel cn-settings">
      <Field label="Council" hint="A panel of models from different vendors that answer, review each other and agree on one verdict. Agents can call it as a tool.">
        <Toggle on={!!c.enabled} onChange={(v) => save({ enabled: v })} label="Council" />
      </Field>
      {c.enabled && (
        <>
          <Field label={lineup?.mode === "judges" ? "Judges (fewer than three vendors)" : "Members"} hint="Who sits on the council: an agent, its model, effort and permissions. Left empty, Somnio picks the strongest model of each installed vendor.">
            <Seats seats={c.members ?? []} lineup={lineup} onChange={(m) => save({ members: m.length ? m : undefined })} />
          </Field>
          {lineup?.mode === "council" && (
            <Field label="Chair" hint="Writes the final synthesis. Left automatic, Somnio picks the strongest member.">
              {c.chair ? (
                <Seat seat={c.chair} onChange={(s) => save({ chair: s })} onRemove={() => save({ chair: undefined })} />
              ) : (
                <span className="cn-auto-chair">
                  <span className="muted">Automatic{lineup.chair ? `: ${agents.find((a) => a.id === lineup.chair?.agentId)?.name ?? lineup.chair.agentId}${lineup.chair.model ? ` · ${lineup.chair.model}` : ""}` : ""}</span>
                  <TextButton onClick={() => lineup.chair && save({ chair: { agentId: lineup.chair.agentId, model: lineup.chair.model } })}>Choose</TextButton>
                </span>
              )}
            </Field>
          )}
          <Field label="Passes" hint="1: each member answers. 2: members also review each other's answers. 3: the chair then writes one synthesis.">
            <Passes value={c.passes ?? 3} onChange={(n) => save({ passes: n })} />
          </Field>
          <Field label="Anonymous peer review" hint="Members review each other's answers without seeing which model wrote them, so no vendor gets favoured.">
            <Toggle on={c.anonymize !== false} onChange={(v) => save({ anonymize: v })} label="Anonymous" />
          </Field>
          <Field label="Failing reviews before a tension council" hint="After this many failed review rounds on the same change, the council steps in to settle the disagreement.">
            <NumberChoice value={c.tensionAfter} values={[1, 2, 3, 4, 5, 6, 8, 10]} empty="Default (3)" label="Failing reviews" onChange={(n) => save({ tensionAfter: n })} />
          </Field>
          <div className="cn-uses-list">
            {COUNCIL_USES.map((u) => {
              const us = c.uses?.[u] ?? {};
              const on = us.enabled !== false;
              return (
                <section key={u} className={`cn-use ${on ? "" : "off"}`}>
                  <div className="cn-use-head">
                    <button className="cn-use-title" aria-expanded={openUse === u} onClick={() => setOpenUse(openUse === u ? null : u)}>
                      <span>{USE_LABEL[u]}</span>
                      {(us.auto ?? AUTO_DEFAULT[u]) && on && <span className="cn-tag">Automatic</span>}
                      {us.passes && <span className="cn-tag">{us.passes} passes</span>}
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
