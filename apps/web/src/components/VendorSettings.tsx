import { useEffect, useMemo, useState } from "react";

import { vendorSettingsFor, type AgentDefaults, type AgentProfile, type ChoiceOption, type VendorSetting, type VendorSettingValue, type VendorSettingsState } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act } from "../store";

type Staged = Record<string, VendorSettingValue | null>;

/** The choices a row offers: its fixed values, the agent's models when it takes one, and the current value. */
function choices(s: VendorSetting, models: ChoiceOption[], current: VendorSettingValue | undefined): { value: VendorSettingValue; label: string }[] {
  const out = [...s.options];
  if (s.source === "models") for (const m of models) if (!out.some((o) => o.value === m.id)) out.push({ value: m.id, label: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id });
  if (current !== undefined && !out.some((o) => o.value === current)) out.push({ value: current, label: String(current) });
  return out;
}

/**
 * A vendor's settings and environment variables, each explained, each opt-in, values from fixed
 * lists. `advanced` picks the half the vendor's own settings screen doesn't show.
 */
export function VendorSettingsPanel({ agent, advanced, models, initialQuery }: { agent: AgentProfile; advanced: boolean; models: ChoiceOption[]; initialQuery?: string }) {
  const spec = vendorSettingsFor(agent);
  const [state, setState] = useState<VendorSettingsState | null>(null);
  const [staged, setStaged] = useState<Staged>({});
  const [q, setQ] = useState(initialQuery ?? "");
  const [inUse, setInUse] = useState<AgentDefaults | null>(null);

  useEffect(() => {
    let live = true;
    setState(null);
    setStaged({});
    void rpc.call("vendorSettings.get", { id: agent.id }).then((s) => live && setState(s), () => live && setState({ vendor: "", values: {}, inherited: {}, fileError: "Unavailable" }));
    void rpc.call("agents.defaults", { id: agent.id }).then((d) => live && setInUse(d), () => undefined);
    return () => {
      live = false;
    };
  }, [agent.id, agent.command]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (spec?.settings ?? []).filter((s) => !!s.advanced === advanced && (!needle || `${s.label} ${s.help} ${s.key} ${s.group}`.toLowerCase().includes(needle)));
  }, [spec, advanced, q]);
  const groups = useMemo(() => {
    const m = new Map<string, VendorSetting[]>();
    for (const r of rows) m.set(r.group, [...(m.get(r.group) ?? []), r]);
    return [...m];
  }, [rows]);

  if (!spec) return null;
  if (!state) return <div className="vs-empty">Loading…</div>;

  const valueOf = (s: VendorSetting): VendorSettingValue | undefined => (s.key in staged ? (staged[s.key] ?? undefined) : state.values[s.key]);
  const activeOf = (s: VendorSetting) => valueOf(s) !== undefined;
  const dirty = Object.keys(staged).length > 0;
  const stage = (key: string, v: VendorSettingValue | null) => {
    const saved = state.values[key];
    const next = { ...staged };
    if ((v === null && saved === undefined) || v === saved) delete next[key];
    else next[key] = v;
    setStaged(next);
  };
  const apply = async () => {
    const res = await act(rpc.call("vendorSettings.set", { id: agent.id, values: staged }));
    if (res) {
      setState(res);
      setStaged({});
    }
  };

  return (
    <div className="vs">
      {!advanced && inUse && (inUse.model || inUse.mode || inUse.effort) && (
        <div className="vs-inuse">
          <span className="vs-inuse-title">In use now</span>
          {inUse.model && <span title="Model">{inUse.model}</span>}
          {inUse.mode && <span title="Permission mode">{inUse.mode}</span>}
          {inUse.effort && <span title="Effort">{inUse.effort}</span>}
        </div>
      )}
      <div className="vs-tools">
        <input className="vs-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search settings" spellCheck={false} />
        {state.file && (
          <span className="vs-file mono" title={state.file}>
            {state.file.split(/[\\/]/).slice(-2).join("/")}
          </span>
        )}
      </div>
      {state.fileError && <div className="vs-error">{state.fileError}</div>}
      {groups.length === 0 && <div className="vs-empty">No matches</div>}
      {groups.map(([name, list]) => (
        <section key={name} className="vs-group">
          <h3>{name}</h3>
          {list.map((s) => {
            const value = valueOf(s);
            const active = activeOf(s);
            const opts = choices(s, models, value);
            const firstValue = opts[0]?.value;
            const inherited = s.env ? state.inherited[s.key] : undefined;
            const changed = s.key in staged;
            return (
              <div key={s.key} className={`vs-row ${active ? "on" : ""} ${changed ? "changed" : ""}`}>
                <label className="vs-check" title={s.help}>
                  <input
                    type="checkbox"
                    checked={active}
                    disabled={!opts.length && !active}
                    onChange={(e) => stage(s.key, e.target.checked ? (state.values[s.key] ?? firstValue ?? null) : null)}
                  />
                  <span className="vs-text">
                    <span className="vs-label">
                      {s.label}
                      {s.env && <span className="vs-kind">env</span>}
                    </span>
                    <span className="vs-help">{s.help}</span>
                    <span className="vs-key mono">{s.key}</span>
                  </span>
                </label>
                <select
                  className="vs-select"
                  disabled={!active}
                  value={active ? String(opts.findIndex((o) => o.value === value)) : "-1"}
                  onChange={(e) => {
                    const o = opts[Number(e.target.value)];
                    if (o) stage(s.key, o.value);
                  }}
                  title={s.help}
                >
                  {!active && <option value="-1">{inherited !== undefined ? `Somnio environment: ${inherited}` : `Default: ${s.default ?? "set by the CLI"}`}</option>}
                  {opts.map((o, i) => (
                    <option key={i} value={i}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </section>
      ))}
      <div className="vs-actions">
        <div className="grow" />
        <button className="btn ghost" disabled={!dirty} onClick={() => setStaged({})}>
          Revert
        </button>
        <button className="btn primary" disabled={!dirty} onClick={() => void apply()}>
          Apply{dirty ? ` (${Object.keys(staged).length})` : ""}
        </button>
      </div>
    </div>
  );
}
