import { useEffect, useState, type ReactNode } from "react";

import type { AgentProfile, ChoiceOption, DriverKind } from "@somnio/protocol";

import { rpc } from "../rpc";
import { useStore } from "../store";
import { DRIVER_EFFORTS, DRIVER_MODES } from "./Composer";

/** A settings row: its name on the left (hover for what it does), its control on the right. */
export function Field({ label, hint, children }: { icon?: unknown; label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className={`field-label ${hint ? "has-hint" : ""}`} data-hint={hint} title={hint ? undefined : label}>
        {label}
      </span>
      <div className="field-body">{children}</div>
    </label>
  );
}

/** A titled group of fields. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="set-section">
      <h3 className="set-section-title">{title}</h3>
      {children}
    </section>
  );
}

export function TextButton({ children, onClick, title, danger }: { children: ReactNode; onClick: () => void; title?: string; danger?: boolean }) {
  return (
    <button type="button" className={`text-btn ${danger ? "danger" : ""}`} onClick={onClick} title={title}>
      {children}
    </button>
  );
}

const OTHER = "\u0000other";

/**
 * A dropdown. `empty` names the choice that sets nothing (the CLI's or Somnio's default); a saved value
 * the list doesn't know stays selectable, so nothing set elsewhere is lost. `custom` adds "Other…",
 * which turns the dropdown into a text box for a value the list doesn't have.
 */
export function Choice({ value, options, onChange, empty, label, className = "", custom }: { value: string | undefined; options: ChoiceOption[]; onChange: (v: string | undefined) => void; empty?: string; label: string; className?: string; custom?: boolean }) {
  const v = value ?? "";
  const known = !v || options.some((o) => o.id === v);
  const [typing, setTyping] = useState(false);
  if (typing)
    return (
      <input
        className={`choice mono ${className}`}
        autoFocus
        defaultValue={known ? "" : v}
        aria-label={label}
        placeholder={label}
        spellCheck={false}
        onBlur={(e) => {
          setTyping(false);
          const t = e.target.value.trim();
          if (t && t !== v) onChange(t);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") setTyping(false);
        }}
      />
    );
  return (
    <select className={`choice ${className}`} value={v} aria-label={label} title={label} onChange={(e) => (e.target.value === OTHER ? setTyping(true) : onChange(e.target.value || undefined))}>
      {empty !== undefined && <option value="">{empty}</option>}
      {!known && <option value={v}>{v}</option>}
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
      {custom && <option value={OTHER}>Other…</option>}
    </select>
  );
}

const modelLists = new Map<string, Promise<ChoiceOption[]>>();
// An agent saved with other models (or another command or catalog) lists them afresh.
rpc.on((event) => {
  // The council's list changing means a CLI listed new models: pickers ask again (the server has them cached).
  if (event === "agents.changed" || event === "council.models") modelLists.clear();
});

/** The models an agent's CLI lists (cached per agent for this window). */
export function useModels(agentId: string | undefined): ChoiceOption[] {
  const [list, setList] = useState<ChoiceOption[]>([]);
  const agents = useStore((s) => s.agents);
  useEffect(() => {
    if (!agentId) return setList([]);
    let p = modelLists.get(agentId);
    if (!p) {
      p = rpc.call("agents.models", { id: agentId }).catch(() => {
        modelLists.delete(agentId);
        return [] as ChoiceOption[];
      });
      modelLists.set(agentId, p);
    }
    let live = true;
    void p.then((l) => live && setList(l));
    return () => {
      live = false;
    };
  }, [agentId, agents]);
  return list;
}

export function AgentSelect({ value, onChange, empty, label = "Agent", agents: given }: { value: string | undefined; onChange: (id: string | undefined) => void; empty?: string; label?: string; agents?: AgentProfile[] }) {
  const all = useStore((s) => s.agents);
  const agents = given ?? all.filter((a) => a.enabled || a.id === value);
  return <Choice value={value} options={agents.map((a) => ({ id: a.id, label: a.name }))} onChange={onChange} empty={empty} label={label} />;
}

export function ModelSelect({ agentId, value, onChange, label = "Model" }: { agentId: string | undefined; value: string | undefined; onChange: (m: string | undefined) => void; label?: string }) {
  const models = useModels(agentId);
  const agent = useStore((s) => s.agents.find((a) => a.id === agentId));
  return <Choice className="model" value={value} options={models} onChange={onChange} custom empty={agent?.defaultModel ? `Default (${agent.defaultModel})` : "Default model"} label={label} />;
}

const GENERIC_EFFORTS: ChoiceOption[] = ["low", "medium", "high"].map((id) => ({ id, label: id }));

export function EffortSelect({ driver, value, onChange }: { driver: DriverKind | undefined; value: string | undefined; onChange: (v: string | undefined) => void }) {
  return <Choice value={value} options={(driver && DRIVER_EFFORTS[driver]?.length ? DRIVER_EFFORTS[driver]! : GENERIC_EFFORTS)} onChange={onChange} empty="Default effort" label="Effort" />;
}

export function ModeSelect({ driver, value, onChange }: { driver: DriverKind | undefined; value: string | undefined; onChange: (v: string | undefined) => void }) {
  return <Choice value={value} options={(driver && DRIVER_MODES[driver]) || []} onChange={onChange} empty="Default permissions" label="Permission mode" />;
}

/** Numbers as a dropdown, the empty choice naming the default. */
export function NumberChoice({ value, values, onChange, empty, label }: { value: number | undefined; values: number[]; onChange: (n: number | undefined) => void; empty?: string; label: string }) {
  return <Choice value={value === undefined ? undefined : String(value)} options={values.map((n) => ({ id: String(n), label: String(n) }))} onChange={(v) => onChange(v === undefined ? undefined : Number(v))} empty={empty} label={label} />;
}
