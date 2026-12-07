import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";

import type { AppSettings, ChoiceOption, ModelList, ModelPickerSettings, ModelRef } from "@somnio/protocol";

import { cleanLabel, labsOf, refKey } from "../modelList";
import { rpc } from "../rpc";
import { act, getState, useStore } from "../store";
import { prettyModel, VENDORS, vendorOf, type ModelRow } from "../vendors";
import { ModelPicker } from "./ModelPicker";
import { Toggle } from "./Settings";
import { Choice, Field, Section } from "./SettingsKit";
import { AgentMark, IconButton, Popover, VendorLogo } from "./ui";

const SORT_OPTIONS: ChoiceOption[] = [
  { id: "default", label: "By provider" },
  { id: "rank", label: "Artificial Analysis ranking" },
  { id: "cost", label: "Cost" },
];

/** Every enabled agent's models, for adding to lists and hiding. */
function useAllModels(): ModelRow[] {
  const agents = useStore((s) => s.agents);
  const cwd = useStore((s) => s.settings?.defaultCwd);
  const [rows, setRows] = useState<Record<string, ChoiceOption[]>>({});
  const ids = agents.filter((a) => a.enabled).map((a) => a.id);
  useEffect(() => {
    let live = true;
    for (const id of ids)
      void rpc.call("agents.models", { id, cwd }).then(
        (list) => live && setRows((r) => ({ ...r, [id]: list })),
        () => undefined
      );
    return () => {
      live = false;
    };
  }, [ids.join("\n"), cwd]);
  return useMemo(() => ids.flatMap((id) => (rows[id] ?? []).filter((m) => m.id).map((m) => ({ agentId: id, model: m, vendor: vendorOf(m, id) }))), [rows, ids.join("\n")]);
}

/** Settings > Models: how the model picker sorts, what it hides until shown, and the user's own lists. */
export function ModelSettingsPanel({ settings }: { settings: AppSettings }) {
  const agents = useStore((s) => s.agents);
  const ms: ModelPickerSettings = settings.models ?? {};
  const all = useAllModels();
  // Merged over the store's latest value at click time, so quick toggles don't undo each other.
  const latest = (): ModelPickerSettings => getState().settings?.models ?? {};
  const save = (patch: Partial<ModelPickerSettings>) => act(rpc.call("settings.save", { models: { ...latest(), ...patch } }));
  const hidden = ms.hidden ?? {};
  const setHidden = (patch: Partial<NonNullable<ModelPickerSettings["hidden"]>>) => save({ hidden: { ...latest().hidden, ...patch } });
  const toggleIn = (list: string[] | undefined, id: string) => (list?.includes(id) ? list.filter((x) => x !== id) : [...(list ?? []), id]);
  const labs = useMemo(() => [...new Set([...labsOf(all), ...(hidden.labs ?? [])])], [all, hidden.labs]);
  const lists = ms.lists ?? [];
  const setList = (id: string, patch: Partial<ModelList>) => save({ lists: (latest().lists ?? []).map((l) => (l.id === id ? { ...l, ...patch } : l)) });

  return (
    <div className="panel">
      <Section title="Model picker">
        <Field label="Sort" hint="How the model picker orders models. Ranking uses the Artificial Analysis Intelligence Index; cost is the list price per million tokens, three input tokens to one output.">
          <Choice value={ms.sort ?? "default"} options={SORT_OPTIONS} onChange={(v) => save({ sort: (v as ModelPickerSettings["sort"]) ?? "default" })} label="Sort" />
        </Field>
        <Field label="Hide duplicates" hint="One entry per model when several providers serve it, batch and regional copies included: the lab's own CLI first, then OpenCode, then OpenRouter.">
          <Toggle on={!!ms.dedupe} onChange={(v) => save({ dedupe: v })} label="Hide duplicates" />
        </Field>
        <Row label="Hidden providers" hint="Providers the picker opens with hidden. Click one in the picker's rail to show it again.">
          <div className="ms-marks">
            {agents.map((a) => (
              <button key={a.id} type="button" className={`mp-vendor ${hidden.providers?.includes(a.id) ? "off" : ""}`} aria-pressed={!!hidden.providers?.includes(a.id)} title={a.name} aria-label={a.name} onClick={() => setHidden({ providers: toggleIn(latest().hidden?.providers, a.id) })}>
                <AgentMark agent={a} size={18} />
              </button>
            ))}
          </div>
        </Row>
        <Row label="Hidden labs" hint="Model makers the picker opens with hidden.">
          <div className="ms-marks">
            {labs.map((l) => (
              <button key={l} type="button" className={`mp-vendor lab ${hidden.labs?.includes(l) ? "off" : ""}`} aria-pressed={!!hidden.labs?.includes(l)} title={VENDORS[l]?.name ?? l} aria-label={VENDORS[l]?.name ?? l} onClick={() => setHidden({ labs: toggleIn(latest().hidden?.labs, l) })}>
                <VendorLogo vendor={l} size={16} />
              </button>
            ))}
          </div>
        </Row>
        <Row label="Hidden models" hint="Models the picker leaves out. A list that holds one still shows it.">
          <Members refs={hidden.models ?? []} all={all} onChange={(models) => setHidden({ models })} />
        </Row>
      </Section>
      <Section title="Model lists">
        {lists.map((l) => (
          <div key={l.id} className="ms-list">
            <div className="ms-list-head">
              <input className="ms-list-name" defaultValue={l.name} aria-label="List name" onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== l.name && setList(l.id, { name: e.target.value.trim() })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
              <IconButton icon={Trash2} label="Delete list" onClick={() => save({ lists: (latest().lists ?? []).filter((x) => x.id !== l.id), ...(latest().list === l.id ? { list: "" } : {}) })} />
            </div>
            <Members refs={l.models} all={all} onChange={(models) => setList(l.id, { models })} />
          </div>
        ))}
        <button type="button" className="text-btn ms-new" onClick={() => save({ lists: [...(latest().lists ?? []), { id: `l${Date.now().toString(36)}`, name: `List ${lists.length + 1}`, models: [] }] })} title="New list" aria-label="New list">
          <Plus size={14} />
        </button>
      </Section>
    </div>
  );
}

/** A settings row like Field, but a div: a <label> would pass a click on its name to the first button inside. */
function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <span className={`field-label ${hint ? "has-hint" : ""}`} data-hint={hint} title={hint ? undefined : label}>
        {label}
      </span>
      <div className="field-body">{children}</div>
    </div>
  );
}

/** A set of models as removable chips, with a picker to add more. */
function Members({ refs, all, onChange }: { refs: ModelRef[]; all: ModelRow[]; onChange: (refs: ModelRef[]) => void }) {
  const agents = useStore((s) => s.agents);
  const [open, setOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const have = new Set(refs.map((r) => refKey(r.agent, r.model)));
  const byKey = new Map(all.map((r) => [refKey(r.agentId, r.model.id), r]));
  const rows = all.filter((r) => !have.has(refKey(r.agentId, r.model.id)));
  return (
    <div className="ms-members">
      {refs.map((r) => {
        const row = byKey.get(refKey(r.agent, r.model));
        return (
          <span key={refKey(r.agent, r.model)} className="ms-member" title={`${r.model}`}>
            <AgentMark agent={agents.find((a) => a.id === r.agent)} id={r.agent} size={13} />
            <span>{row ? cleanLabel(row.model.label) : prettyModel(r.model)}</span>
            <button type="button" aria-label="Remove" title="Remove" onClick={() => onChange(refs.filter((x) => !(x.agent === r.agent && x.model === r.model)))}>
              <X size={12} />
            </button>
          </span>
        );
      })}
      <button ref={addRef} type="button" className="ms-add" aria-label="Add model" title="Add model" onClick={() => setOpen(!open)}>
        <Plus size={14} />
      </button>
      <Popover anchor={addRef.current} open={open} onClose={() => setOpen(false)} placement="bottom" width={460}>
        <ModelPicker
          rows={rows}
          agents={agents}
          agentId={agents.find((a) => a.enabled)?.id ?? ""}
          showAgent
          noDefault
          loading={!all.length}
          onPick={(agent, model) => {
            if (model && !have.has(refKey(agent, model))) onChange([...refs, { agent, model }]);
          }}
        />
      </Popover>
    </div>
  );
}
