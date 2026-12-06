import { useEffect, useMemo, useRef, useState } from "react";

import type { AgentProfile } from "@somnio/protocol";

import { groupByVendor, type ModelRow } from "../vendors";
import { AgentMark, VendorLogo } from "./ui";

/**
 * Models grouped by maker: a rail of vendor logos filters the list, and typing filters or enters any
 * id the CLI accepts. Rows from several agents show which agent runs them.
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
  onPick: (agentId: string, model: string) => void;
}) {
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState<string | null>(null);
  const [hi, setHi] = useState(0);
  const groups = useMemo(() => groupByVendor(rows), [rows]);
  const text = q.trim().toLowerCase();
  const shown = useMemo(() => {
    // The CLI's own default comes first.
    const out: ModelRow[] = text || vendor || noDefault ? [] : [{ agentId, model: { id: "", label: "—" }, vendor: "" }];
    for (const g of groups) {
      if (vendor && g.vendor.id !== vendor) continue;
      for (const r of g.rows) if (!text || r.model.label.toLowerCase().includes(text) || r.model.id.toLowerCase().includes(text)) out.push(r);
    }
    return out;
  }, [groups, vendor, text, agentId, noDefault]);
  // A typed id is offered unless the list on screen already holds it for this agent.
  const custom = q.trim() && !shown.some((r) => r.model.id === q.trim() && r.agentId === agentId) ? q.trim() : "";
  const total = shown.length + (custom ? 1 : 0);
  const at = Math.max(0, Math.min(hi, total - 1));
  const listRef = useRef<HTMLDivElement>(null);
  // Keyboard moves keep the highlighted row on screen.
  const keyed = useRef(false);
  useEffect(() => {
    if (!keyed.current) return;
    keyed.current = false;
    (listRef.current?.children[at] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const pick = (i: number) => {
    if (i >= 0 && i < shown.length) onPick(shown[i]!.agentId, shown[i]!.model.id);
    else if (i === shown.length && custom) onPick(agentId, custom);
  };

  return (
    <div className="model-picker">
      {groups.length > 1 && (
        <div className="mp-rail" role="tablist">
          {groups.map((g) => (
            <button
              key={g.vendor.id}
              type="button"
              role="tab"
              aria-selected={vendor === g.vendor.id}
              className={`mp-vendor ${vendor === g.vendor.id ? "on" : ""}`}
              title={g.vendor.name}
              aria-label={g.vendor.name}
              // Keep the caret in the search box so typing and arrow keys still work after picking a maker.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setVendor(vendor === g.vendor.id ? null : g.vendor.id);
                setHi(0);
              }}
            >
              <VendorLogo vendor={g.vendor.id} size={18} />
            </button>
          ))}
        </div>
      )}
      <div className="mp-main">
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
        <div ref={listRef} className="picker-list mp-list" role="listbox">
          {shown.map((r, i) => (
            <button
              key={`${r.agentId}\n${r.model.id}`}
              type="button"
              role="option"
              aria-selected={r.agentId === agentId && r.model.id === (value ?? "")}
              className={`picker-row ${r.agentId === agentId && r.model.id === (value ?? "") ? "selected" : ""} ${i === at ? "hi" : ""}`}
              onMouseEnter={() => setHi(i)}
              onClick={() => pick(i)}
              title={r.model.description ? `${r.model.id}\n${r.model.description}` : r.model.id}
            >
              {r.vendor ? <VendorLogo vendor={r.vendor} size={15} /> : <span className="logo none" style={{ width: 15, height: 15 }} />}
              <span className="picker-label">{r.model.label}</span>
              {r.model.id && r.model.id !== r.model.label && <span className="picker-id">{r.model.id}</span>}
              {prices && r.model.price && <span className="picker-price">{r.model.price}</span>}
              {showAgent && <AgentMark agent={agents.find((a) => a.id === r.agentId)} id={r.agentId} size={14} />}
            </button>
          ))}
          {custom && (
            <button type="button" className={`picker-row ${at === shown.length ? "hi" : ""}`} onMouseEnter={() => setHi(shown.length)} onClick={() => pick(shown.length)}>
              <span className="plus">+</span>
              <span className="picker-label">{custom}</span>
              {showAgent && <AgentMark agent={agents.find((a) => a.id === agentId)} id={agentId} size={14} />}
            </button>
          )}
          {loading && !shown.length && <div className="mp-loading" aria-busy="true" />}
        </div>
      </div>
    </div>
  );
}
