import { useEffect, useMemo, useRef, useState } from "react";
import { CircleDollarSign, CopyMinus, ListTree, Trophy, type LucideIcon } from "lucide-react";

import type { AgentProfile, ModelPickerSettings, ModelSort } from "@somnio/protocol";

import { arrange, cleanLabel, labsOf, providersOf, railHides, refKey, shortCost, withGroups } from "../modelList";
import { rpc } from "../rpc";
import { getState, openModel, useStore } from "../store";
import { VENDORS, vendorOf, type ModelRow } from "../vendors";
import { AgentMark, VendorLogo } from "./ui";

const SORTS: [ModelSort, LucideIcon, string][] = [
  ["default", ListTree, "By provider"],
  ["rank", Trophy, "By Artificial Analysis ranking"],
  ["cost", CircleDollarSign, "By cost"],
];

const EMPTY: ModelPickerSettings = {};
const NONE: ReadonlySet<string> = new Set();

/** Saves the picker's settings, merged over what the app has now. */
export function saveModelSettings(patch: Partial<ModelPickerSettings>): void {
  const now = getState().settings?.models ?? EMPTY;
  void rpc.call("settings.save", { models: { ...now, ...patch } }).catch(() => undefined);
}

/**
 * Models by provider (the agent that runs them), with labs grouped inside aggregators. The rail
 * hides a provider or lab on click (click again to bring it back); typing filters or enters any id
 * the CLI accepts. Chat pickers also sort by ranking or cost, and offer the user's own lists.
 */
export function ModelPicker({
  rows,
  agents,
  agentId,
  value,
  showAgent,
  loading,
  noDefault,
  prices,
  chat,
  onPick,
}: {
  rows: ModelRow[];
  agents: AgentProfile[];
  /** Agent a typed id goes to. */
  agentId: string;
  value?: string;
  showAgent?: boolean;
  loading?: boolean;
  /** No row for the CLI's own default (lists where a model must be picked). */
  noDefault?: boolean;
  /** Show each row's short price, when it has one. */
  prices?: boolean;
  /** A chat model picker: sorting, default visibility and lists from Settings apply. */
  chat?: boolean;
  onPick: (agentId: string, model: string) => void;
}) {
  const stored = useStore((s) => s.settings?.models) ?? EMPTY;
  const ms = chat ? stored : EMPTY;
  const sort = ms.sort ?? "default";
  const [q, setQ] = useState("");
  const [hiddenP, setHiddenP] = useState<Set<string>>(() => new Set(ms.hidden?.providers));
  const [hiddenL, setHiddenL] = useState<Set<string>>(() => new Set(ms.hidden?.labs));
  const [listId, setListId] = useState(ms.list ?? "");
  const [hi, setHi] = useState(0);
  const hiddenM = useMemo(() => new Set((ms.hidden?.models ?? []).map((m) => refKey(m.agent, m.model))), [ms.hidden?.models]);
  const providers = useMemo(() => providersOf(rows), [rows]);
  const labs = useMemo(() => labsOf(rows), [rows]);
  // Only what the rail shows can be hidden, so a hidden default never empties a one-provider list for good.
  const { providers: offP, labs: offL } = useMemo(() => railHides(rows, hiddenP, hiddenL), [rows, hiddenP, hiddenL]);
  const vendorOfRef = (r: { agent: string; model: string }) => vendorOf({ id: r.model, label: r.model }, r.agent);
  // A saved list with nothing this picker can run (another agent's session) stands aside.
  const saved = (ms.lists ?? []).find((l) => l.id === listId);
  const list = saved && arrange(rows, { hiddenProviders: NONE, hiddenLabs: NONE, hiddenModels: NONE, list: saved, text: "", sort: "default" }, vendorOfRef).length ? saved : undefined;
  const text = q.trim();
  const arranged = useMemo(() => arrange(rows, { hiddenProviders: offP, hiddenLabs: offL, hiddenModels: hiddenM, list, text, sort, dedupe: !!ms.dedupe }, vendorOfRef), [rows, offP, offL, hiddenM, list, text, sort, ms.dedupe]);
  // The CLI's own default comes first.
  const shown = useMemo(
    () => (text || list || noDefault || offP.has(agentId) ? arranged : [{ agentId, model: { id: "", label: "—" }, vendor: "" }, ...arranged]),
    [arranged, text, list, noDefault, offP, agentId]
  );
  const lines = useMemo(() => (sort === "default" && !list ? withGroups(shown, rows) : shown.map((row) => ({ kind: "row" as const, row }))), [shown, rows, sort, list]);
  // A typed id is offered unless the list on screen already holds it for this agent.
  const custom = text && !shown.some((r) => r.model.id === text && r.agentId === agentId) ? text : "";
  const total = shown.length + (custom ? 1 : 0);
  const at = Math.max(0, Math.min(hi, total - 1));
  const listRef = useRef<HTMLDivElement>(null);
  // Keyboard moves keep the highlighted row on screen.
  const keyed = useRef(false);
  useEffect(() => {
    if (!keyed.current) return;
    keyed.current = false;
    listRef.current?.querySelector(`[data-i="${at}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const pick = (i: number) => {
    if (i >= 0 && i < shown.length) onPick(shown[i]!.agentId, shown[i]!.model.id);
    else if (i === shown.length && custom) onPick(agentId, custom);
  };
  const toggle = (set: Set<string>, id: string, apply: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    apply(next);
    setHi(0);
  };
  const agentOf = (id: string) => agents.find((a) => a.id === id);
  // Keep the caret in the search box so typing and arrow keys still work after a click.
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  let i = -1;
  return (
    <div className="model-picker">
      {(providers.length > 1 || labs.length > 1) && (
        <div className="mp-rail">
          {providers.length > 1 &&
            providers.map((p) => (
              <button
                key={`p:${p}`}
                type="button"
                aria-pressed={hiddenP.has(p)}
                className={`mp-vendor ${hiddenP.has(p) ? "off" : ""}`}
                title={agentOf(p)?.name ?? p}
                aria-label={agentOf(p)?.name ?? p}
                onMouseDown={keepFocus}
                onClick={() => toggle(hiddenP, p, setHiddenP)}
              >
                <AgentMark agent={agentOf(p)} id={p} size={18} />
              </button>
            ))}
          {providers.length > 1 && labs.length > 1 && <div className="mp-rail-sep" />}
          {labs.length > 1 &&
            labs.map((l) => (
              <button
                key={`l:${l}`}
                type="button"
                aria-pressed={hiddenL.has(l)}
                className={`mp-vendor lab ${hiddenL.has(l) ? "off" : ""}`}
                title={VENDORS[l]?.name ?? l}
                aria-label={VENDORS[l]?.name ?? l}
                onMouseDown={keepFocus}
                onClick={() => toggle(hiddenL, l, setHiddenL)}
              >
                <VendorLogo vendor={l} size={16} />
              </button>
            ))}
        </div>
      )}
      <div className="mp-main">
        <div className="mp-head">
          <input
            autoFocus
            className="picker-search"
            value={q}
            placeholder="…"
            aria-label="Model"
            onChange={(e) => {
              setQ(e.target.value);
              setHi(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") setHi(Math.max(0, Math.min(at + 1, total - 1)));
              else if (e.key === "ArrowUp") setHi(Math.max(at - 1, 0));
              else if (e.key === "PageDown") setHi(Math.max(0, Math.min(at + 10, total - 1)));
              else if (e.key === "PageUp") setHi(Math.max(at - 10, 0));
              else if (e.key === "Enter") pick(at);
              else return;
              keyed.current = true;
              e.preventDefault();
            }}
          />
          {chat && (
            <button
              type="button"
              aria-pressed={!!ms.dedupe}
              className={`mp-sort ${ms.dedupe ? "on" : ""}`}
              title="Hide duplicates"
              aria-label="Hide duplicates"
              onMouseDown={keepFocus}
              onClick={() => {
                saveModelSettings({ dedupe: !ms.dedupe });
                setHi(0);
              }}
            >
              <CopyMinus size={14} />
            </button>
          )}
          {chat && (
            <div className="mp-sorts" role="radiogroup" aria-label="Sort">
              {SORTS.map(([id, Icon, label]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={sort === id}
                  className={`mp-sort ${sort === id ? "on" : ""}`}
                  title={label}
                  aria-label={label}
                  onMouseDown={keepFocus}
                  onClick={() => {
                    saveModelSettings({ sort: id });
                    setHi(0);
                  }}
                >
                  <Icon size={14} />
                </button>
              ))}
            </div>
          )}
        </div>
        {chat && (ms.lists?.length ?? 0) > 0 && (
          <div className="mp-lists" role="radiogroup" aria-label="Lists">
            {ms.lists!.map((l) => (
              <button
                key={l.id}
                type="button"
                role="radio"
                aria-checked={list?.id === l.id}
                className={`chip ${list?.id === l.id ? "on" : ""}`}
                onMouseDown={keepFocus}
                onClick={() => {
                  const next = list?.id === l.id ? "" : l.id;
                  setListId(next);
                  saveModelSettings({ list: next });
                  setHi(0);
                }}
              >
                {l.name}
              </button>
            ))}
          </div>
        )}
        <div ref={listRef} className="picker-list mp-list" role="listbox">
          {lines.map((line) => {
            if (line.kind === "provider")
              return (
                <div key={`gp:${line.agentId}`} className="mp-group" aria-hidden>
                  <AgentMark agent={agentOf(line.agentId)} id={line.agentId} size={12} />
                </div>
              );
            if (line.kind === "lab") return <div key={`gl:${i}:${line.lab}`} className="mp-group lab" aria-hidden />;
            const r = line.row;
            const n = ++i;
            const selected = r.agentId === agentId && r.model.id === (value ?? "");
            const label = cleanLabel(r.model.label);
            const metric = sort === "rank" && r.model.rank !== undefined ? String(Math.round(r.model.rank)) : sort === "cost" && r.model.cost !== undefined && !(prices && r.model.price) ? shortCost(r.model.cost) : "";
            return (
              <button
                key={`${r.agentId}\n${r.model.id}`}
                data-i={n}
                type="button"
                role="option"
                aria-selected={selected}
                className={`picker-row ${selected ? "selected" : ""} ${n === at ? "hi" : ""}`}
                onMouseEnter={() => setHi(n)}
                onClick={() => pick(n)}
                title={r.model.description ? `${r.model.id}\n${r.model.description}` : r.model.id}
              >
                {r.vendor ? <VendorLogo vendor={r.vendor} size={15} /> : <span className="logo none" style={{ width: 15, height: 15 }} />}
                <span className="picker-label">{label}</span>
                {r.model.id && r.model.id !== label && <span className="picker-id">{r.model.id}</span>}
                {metric && <span className="picker-price">{metric}</span>}
                {prices && r.model.price && <span className="picker-price">{r.model.price}</span>}
                {r.model.id && (
                  <span
                    className="picker-info"
                    role="link"
                    aria-label={`About ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      openModel(r.model.resolved || r.model.id);
                    }}
                  >
                    info
                  </span>
                )}
                {showAgent && <AgentMark agent={agentOf(r.agentId)} id={r.agentId} size={14} />}
              </button>
            );
          })}
          {custom && (
            <button type="button" data-i={shown.length} className={`picker-row ${at === shown.length ? "hi" : ""}`} onMouseEnter={() => setHi(shown.length)} onClick={() => pick(shown.length)}>
              <span className="plus">+</span>
              <span className="picker-label">{custom}</span>
              {showAgent && <AgentMark agent={agentOf(agentId)} id={agentId} size={14} />}
            </button>
          )}
          {loading && !shown.length && <div className="mp-loading" aria-busy="true" />}
        </div>
      </div>
    </div>
  );
}
