import { useEffect, useMemo, useRef, useState } from "react";

import { blendedPrice, modelKey, type AppSettings, type ChoiceOption, type ModelHub as Hub, type ModelHubScope, type ModelInfo, type Sourced } from "@somnio/protocol";

import { CONTEXT_STEPS, filterModels, intelligence, PRICE_STEPS, priceLine, sortModels, tokens, usd, type HubFilter, type HubSort } from "../modelHub";
import { rpc } from "../rpc";
import { openModel, setView, useStore } from "../store";
import { VENDORS } from "../vendors";
import { ModelSettingsPanel } from "./ModelSettings";
import { Choice } from "./SettingsKit";
import { AgentMark, VendorLogo } from "./ui";

type Tab = "list" | "compare" | "picker";

const SORTS: ChoiceOption[] = [
  { id: "name", label: "Name" },
  { id: "intelligence", label: "Intelligence" },
  { id: "price", label: "Price" },
  { id: "context", label: "Context" },
  { id: "released", label: "Newest" },
];
const PRICES: ChoiceOption[] = PRICE_STEPS.map((n) => ({ id: String(n), label: n === 0 ? "Free" : `≤ ${usd(n)}` }));
const CONTEXTS: ChoiceOption[] = CONTEXT_STEPS.map((n) => ({ id: String(n), label: `≥ ${tokens(n)}` }));
const MODALITIES = ["image", "audio", "video", "file"];

const vendorName = (v: string) => VENDORS[v]?.name ?? v;
const MAX_COMPARE = 4;

/** Settings > Models: every model's page, a compare view, and the model picker's own settings. */
export function ModelsHub({ settings }: { settings: AppSettings }) {
  const page = useStore((s) => (s.view.kind === "settings" ? s.view.model : undefined));
  const pageAgent = useStore((s) => (s.view.kind === "settings" ? s.view.modelAgent : undefined));
  const [tab, setTab] = useState<Tab>("list");
  const [scope, setScope] = useState<ModelHubScope>("available");
  const [hub, setHub] = useState<Hub | null>(null);
  const [failed, setFailed] = useState("");
  const [loading, setLoading] = useState(false);
  const [compare, setCompare] = useState<string[]>([]);
  const [filter, setFilter] = useState<HubFilter>({});
  const [sort, setSort] = useState<HubSort>("name");

  // Only the latest request lands: a slower answer for the scope just left never replaces it.
  const seq = useRef(0);
  const load = (refresh = false) => {
    const n = ++seq.current;
    setLoading(true);
    setFailed("");
    rpc.call("models.hub", { scope, refresh }).then(
      (h) => {
        if (n !== seq.current) return;
        setHub(h);
        setLoading(false);
      },
      (e: Error) => {
        if (n !== seq.current) return;
        setFailed(e.message);
        setLoading(false);
      },
    );
  };
  useEffect(() => load(), [scope]);

  const toggleCompare = (key: string) => setCompare((c) => (c.includes(key) ? c.filter((k) => k !== key) : [...c, key].slice(-MAX_COMPARE)));
  const close = () => setView({ kind: "settings", tab: "models" });

  if (page) return <ModelPage key={`${pageAgent ?? ""}\n${page}`} id={page} agent={pageAgent} hub={hub} onBack={close} compare={compare} onCompare={toggleCompare} />;

  return (
    <div className="panel mh">
      <div className="mh-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "list"} className={`chip ${tab === "list" ? "on" : ""}`} onClick={() => setTab("list")}>
          <span>Models</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === "compare"} className={`chip ${tab === "compare" ? "on" : ""}`} onClick={() => setTab("compare")}>
          <span>Compare</span>
          {compare.length > 0 && <span className="count">{compare.length}</span>}
        </button>
        <button type="button" role="tab" aria-selected={tab === "picker"} className={`chip ${tab === "picker" ? "on" : ""}`} onClick={() => setTab("picker")}>
          <span>Picker</span>
        </button>
      </div>
      {tab === "picker" && <ModelSettingsPanel settings={settings} />}
      {tab === "list" && <ModelList hub={hub} loading={loading} failed={failed} scope={scope} setScope={setScope} onRefresh={() => load(true)} compare={compare} onCompare={toggleCompare} f={filter} setF={setFilter} sort={sort} setSort={setSort} />}
      {tab === "compare" && <Compare hub={hub} keys={compare} onRemove={toggleCompare} />}
    </div>
  );
}

function ModelList({ hub, loading, failed, scope, setScope, onRefresh, compare, onCompare, f, setF, sort, setSort }: { hub: Hub | null; loading: boolean; failed: string; scope: ModelHubScope; setScope: (s: ModelHubScope) => void; onRefresh: () => void; compare: string[]; onCompare: (key: string) => void; f: HubFilter; setF: React.Dispatch<React.SetStateAction<HubFilter>>; sort: HubSort; setSort: (s: HubSort) => void }) {
  const agents = useStore((s) => s.agents);
  const models = hub?.models ?? [];
  const vendors = useMemo(() => [...new Set(models.map((m) => m.vendor))].sort((a, b) => vendorName(a).localeCompare(vendorName(b))).map((v) => ({ id: v, label: vendorName(v) })), [models]);
  const runners = useMemo(() => [...new Set(models.flatMap((m) => m.runners.map((r) => r.agent)))].map((id) => ({ id, label: agents.find((a) => a.id === id)?.name ?? id })), [models, agents]);
  const shown = useMemo(() => sortModels(filterModels(models, f), sort), [models, f, sort]);
  const set = (patch: Partial<HubFilter>) => setF((x) => ({ ...x, ...patch }));
  const flip = (list: string[] | undefined, v: string) => (list?.includes(v) ? list.filter((x) => x !== v) : [...(list ?? []), v]);

  return (
    <>
      <div className="mh-bar">
        <input className="mh-search" type="search" placeholder="Search" aria-label="Search models" spellCheck={false} value={f.text ?? ""} onChange={(e) => set({ text: e.target.value })} />
        <Choice value={f.vendor} options={vendors} onChange={(v) => set({ vendor: v })} empty="Vendor" label="Vendor" />
        <Choice value={f.agent} options={runners} onChange={(v) => set({ agent: v })} empty="Agent" label="Agent" />
        <Choice value={f.maxPrice === undefined ? undefined : String(f.maxPrice)} options={PRICES} onChange={(v) => set({ maxPrice: v === undefined ? undefined : Number(v) })} empty="Price" label="Price" />
        <Choice value={f.minContext === undefined ? undefined : String(f.minContext)} options={CONTEXTS} onChange={(v) => set({ minContext: v === undefined ? undefined : Number(v) })} empty="Context" label="Context" />
        <Choice value={sort} options={SORTS} onChange={(v) => setSort((v as HubSort) ?? "name")} label="Sort" />
      </div>
      <div className="mh-chips">
        <button type="button" className={`chip ${scope === "all" ? "on" : ""}`} aria-pressed={scope === "all"} onClick={() => setScope(scope === "all" ? "available" : "all")}>
          <span>All catalogs</span>
        </button>
        {MODALITIES.map((m) => (
          <button key={m} type="button" className={`chip ${f.inputs?.includes(m) ? "on" : ""}`} aria-pressed={!!f.inputs?.includes(m)} onClick={() => set({ inputs: flip(f.inputs, m) })}>
            <span>{m} in</span>
          </button>
        ))}
        {["image", "audio"].map((m) => (
          <button key={`o${m}`} type="button" className={`chip ${f.outputs?.includes(m) ? "on" : ""}`} aria-pressed={!!f.outputs?.includes(m)} onClick={() => set({ outputs: flip(f.outputs, m) })}>
            <span>{m} out</span>
          </button>
        ))}
        {(["reasoning", "tools", "openWeights"] as const).map((k) => (
          <button key={k} type="button" className={`chip ${f[k] ? "on" : ""}`} aria-pressed={!!f[k]} onClick={() => set({ [k]: !f[k] || undefined })}>
            <span>{k === "openWeights" ? "Open weights" : k === "tools" ? "Tools" : "Reasoning"}</span>
          </button>
        ))}
        <button type="button" className="chip" onClick={onRefresh} disabled={loading}>
          <span>Refresh</span>
        </button>
        <span className="mh-count">{hub ? `${shown.length} / ${models.length}` : ""}</span>
      </div>
      {failed && <div className="mh-error">{failed}</div>}
      {hub && hub.sources.some((s) => s.error) && (
        <div className="mh-sources">
          {hub.sources
            .filter((s) => s.error)
            .map((s) => (
              <span key={s.id} title={s.error}>
                {s.name}: {s.error === "off" ? "off" : s.ok ? "stale" : "unreachable"}
              </span>
            ))}
        </div>
      )}
      <table className="mh-table">
        <thead>
          <tr>
            <th aria-label="Compare" />
            <th>Model</th>
            <th>Context</th>
            <th>Output</th>
            <th>$ in / out</th>
            <th>Released</th>
            <th>AA</th>
            <th>Agents</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((m) => (
            <tr key={m.key} onClick={() => openModel(m.key)} className="mh-row">
              <td onClick={(e) => e.stopPropagation()}>
                <input type="checkbox" aria-label={`Compare ${m.name}`} checked={compare.includes(m.key)} onChange={() => onCompare(m.key)} />
              </td>
              <td>
                <span className="mh-name">
                  <VendorLogo vendor={m.vendor} size={14} />
                  <span>{m.name}</span>
                </span>
              </td>
              <td>{tokens(m.contextWindow?.value)}</td>
              <td>{tokens(m.maxOutput?.value)}</td>
              <td>{priceLine(m.pricing?.value)}</td>
              <td>{m.released?.value.slice(0, 10) ?? ""}</td>
              <td>{intelligence(m) ?? ""}</td>
              <td>
                <span className="mh-agents">
                  {m.runners
                    .map((r) => r.agent)
                    .filter((a, i, all) => all.indexOf(a) === i)
                    .map((a) => (
                      <AgentMark key={a} agent={agents.find((x) => x.id === a)} id={a} size={13} />
                    ))}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {loading && !hub && <div className="mp-loading" aria-busy="true" />}
      {hub && (
        <div className="mh-foot">
          {hub.sources.map((s) => (
            <span key={s.id} className={s.ok ? "" : "off"} title={s.error}>
              {s.url ? (
                <a href={s.url} target="_blank" rel="noreferrer">
                  {s.name}
                </a>
              ) : (
                s.name
              )}{" "}
              {s.asOf?.slice(0, 10)}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

/** A figure with its source and date, or "unknown". */
function Fact({ f, render }: { f: Sourced<any> | undefined; render?: (v: any) => React.ReactNode }) {
  if (!f) return <span className="mh-unknown">unknown</span>;
  return (
    <span className="mh-fact">
      <span>{render ? render(f.value) : String(f.value)}</span>
      <Src source={f.source} url={f.url} asOf={f.asOf} />
    </span>
  );
}

function Src({ source, url, asOf }: { source: string; url?: string; asOf: string }) {
  return (
    <span className="mh-src" title={`${source} ${asOf}`}>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer">
          {source}
        </a>
      ) : (
        source
      )}{" "}
      {asOf}
    </span>
  );
}

const yesNo = (v: boolean) => (v ? "yes" : "no");
const list = (v: string[]) => v.join(", ");

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mh-kv">
      <span className="mh-k">{label}</span>
      <span className="mh-v">{children}</span>
    </div>
  );
}

function ModelPage({ id, agent, hub, onBack, compare, onCompare }: { id: string; agent?: string; hub: Hub | null; onBack: () => void; compare: string[]; onCompare: (key: string) => void }) {
  const agents = useStore((s) => s.agents);
  const [m, setM] = useState<ModelInfo | null | undefined>(() => (agent ? hub?.models.find((x) => x.runners.some((r) => r.agent === agent && r.model === id)) : hub?.models.find((x) => x.key === modelKey(id))));
  useEffect(() => {
    let live = true;
    rpc.call("models.details", { key: id, ...(agent ? { agent } : {}) }).then(
      (d) => live && setM(d),
      () => live && setM((x) => x ?? null),
    );
    return () => {
      live = false;
    };
  }, [id, agent]);

  return (
    <div className="panel mh mh-page">
      <div className="mh-tabs">
        <button type="button" className="chip" onClick={onBack}>
          <span>Models</span>
        </button>
        {m && (
          <button type="button" className={`chip ${compare.includes(m.key) ? "on" : ""}`} aria-pressed={compare.includes(m.key)} onClick={() => onCompare(m.key)}>
            <span>Compare</span>
          </button>
        )}
      </div>
      {m === undefined && <div className="mp-loading" aria-busy="true" />}
      {m === null && <div className="mh-error">{id}</div>}
      {m && (
        <>
          <h2 className="mh-title">
            <VendorLogo vendor={m.vendor} size={20} />
            <span>{m.name}</span>
          </h2>
          <div className="mh-sub">
            {vendorName(m.vendor)}
            {m.family ? ` · ${m.family}` : ""}
          </div>
          {m.description && (
            <p className="mh-desc">
              {m.description.value} <Src {...m.description} />
            </p>
          )}
          <section className="mh-sec">
            <h3>Limits</h3>
            <Row label="Context window">
              <Fact f={m.contextWindow} render={(v) => `${tokens(v)} tokens`} />
            </Row>
            <Row label="Max output">
              <Fact f={m.maxOutput} render={(v) => `${tokens(v)} tokens`} />
            </Row>
            <Row label="Input">
              <Fact f={m.inputModalities} render={list} />
            </Row>
            <Row label="Output">
              <Fact f={m.outputModalities} render={list} />
            </Row>
          </section>
          <section className="mh-sec">
            <h3>Pricing</h3>
            {m.pricing ? (
              <>
                <Row label="Input">{usd(m.pricing.value.input) || <span className="mh-unknown">unknown</span>}</Row>
                <Row label="Output">{usd(m.pricing.value.output) || <span className="mh-unknown">unknown</span>}</Row>
                <Row label="Cache read">{usd(m.pricing.value.cacheRead) || <span className="mh-unknown">unknown</span>}</Row>
                <Row label="Cache write">{usd(m.pricing.value.cacheWrite) || <span className="mh-unknown">unknown</span>}</Row>
                {m.pricing.value.reasoning !== undefined && <Row label="Reasoning">{usd(m.pricing.value.reasoning)}</Row>}
                <Row label="Blended 3:1">{usd(blendedPrice(m.pricing.value)) || <span className="mh-unknown">unknown</span>}</Row>
                {m.pricing.value.note && <Row label="Notes">{m.pricing.value.note}</Row>}
                <Row label="Per">
                  <span className="mh-fact">
                    <span>1M tokens, USD</span>
                    <Src {...m.pricing} />
                  </span>
                </Row>
              </>
            ) : (
              <Row label="Price">
                <span className="mh-unknown">unknown</span>
              </Row>
            )}
          </section>
          <section className="mh-sec">
            <h3>Dates</h3>
            <Row label="Released">
              <Fact f={m.released} />
            </Row>
            <Row label="Knowledge cutoff">
              <Fact f={m.knowledgeCutoff} />
            </Row>
            <Row label="Deprecated">
              <Fact f={m.deprecated} />
            </Row>
            <Row label="Retired">
              <Fact f={m.retired} />
            </Row>
          </section>
          <section className="mh-sec">
            <h3>Model</h3>
            <Row label="Architecture">
              <Fact f={m.architecture} />
            </Row>
            <Row label="Parameters">
              <Fact f={m.parameters} />
            </Row>
            <Row label="Open weights">
              <Fact f={m.openWeights} render={yesNo} />
            </Row>
            <Row label="License">
              <Fact f={m.license} />
            </Row>
            <Row label="Reasoning">
              <Fact f={m.reasoning} render={yesNo} />
            </Row>
            <Row label="Effort">
              <Fact f={m.efforts} render={list} />
            </Row>
            <Row label="Tools">
              <Fact f={m.tools} render={yesNo} />
            </Row>
          </section>
          <section className="mh-sec">
            <h3>Benchmarks</h3>
            {m.benchmarks.length ? (
              <table className="mh-table mh-bench">
                <tbody>
                  {m.benchmarks.map((b, i) => (
                    <tr key={`${b.name}${i}`}>
                      <td>{b.name}</td>
                      <td className="num">
                        {b.score}
                        {b.unit === "%" ? "%" : b.unit ? ` ${b.unit}` : ""}
                      </td>
                      <td className="mh-muted">{b.note ?? ""}</td>
                      <td>
                        <Src source={b.source} url={b.url} asOf={b.asOf} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <span className="mh-unknown">unknown</span>
            )}
          </section>
          <section className="mh-sec">
            <h3>Rate limits</h3>
            {m.rateLimits?.value.length ? (
              <>
                <table className="mh-table">
                  <thead>
                    <tr>
                      <th>Tier</th>
                      <th>RPM</th>
                      <th>RPS</th>
                      <th>TPM</th>
                      <th>Input TPM</th>
                      <th>Output TPM</th>
                      <th>RPD</th>
                    </tr>
                  </thead>
                  <tbody>
                    {m.rateLimits.value.map((r) => (
                      <tr key={r.tier}>
                        <td>{r.tier}</td>
                        <td className="num">{r.rpm?.toLocaleString() ?? ""}</td>
                        <td className="num">{r.rps?.toLocaleString() ?? ""}</td>
                        <td className="num">{r.tpm?.toLocaleString() ?? ""}</td>
                        <td className="num">{r.inputTpm?.toLocaleString() ?? ""}</td>
                        <td className="num">{r.outputTpm?.toLocaleString() ?? ""}</td>
                        <td className="num">{r.rpd?.toLocaleString() ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Src {...m.rateLimits} />
              </>
            ) : (
              <span className="mh-unknown">unknown</span>
            )}
          </section>
          <section className="mh-sec">
            <h3>Agents</h3>
            {m.runners.length ? (
              m.runners.map((r) => (
                <Row key={`${r.agent}\n${r.model}`} label={agents.find((a) => a.id === r.agent)?.name ?? r.agent}>
                  <span className="mh-agent">
                    <AgentMark agent={agents.find((a) => a.id === r.agent)} id={r.agent} size={14} />
                    <code>{r.model}</code>
                  </span>
                </Row>
              ))
            ) : (
              <span className="mh-unknown">none</span>
            )}
          </section>
          <section className="mh-sec">
            <h3>Ids</h3>
            <div className="mh-ids">
              {[...new Set([m.key, ...m.ids])].map((x) => (
                <code key={x}>{x}</code>
              ))}
            </div>
            {m.aliases.length > 0 && (
              <div className="mh-ids">
                {m.aliases.map((x) => (
                  <code key={x} className="alias">
                    {x}
                  </code>
                ))}
              </div>
            )}
          </section>
          {m.links.length > 0 && (
            <section className="mh-sec">
              <h3>Links</h3>
              <div className="mh-links">
                {m.links.map((l) => (
                  <a key={l.url} href={l.url} target="_blank" rel="noreferrer">
                    {l.label}
                  </a>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

const COMPARE_ROWS: [string, (m: ModelInfo) => React.ReactNode][] = [
  ["Vendor", (m) => vendorName(m.vendor)],
  ["Context", (m) => tokens(m.contextWindow?.value)],
  ["Max output", (m) => tokens(m.maxOutput?.value)],
  ["Input", (m) => m.inputModalities?.value.join(", ")],
  ["Output", (m) => m.outputModalities?.value.join(", ")],
  ["$ in / out", (m) => priceLine(m.pricing?.value)],
  ["Cache read", (m) => usd(m.pricing?.value.cacheRead)],
  ["Blended 3:1", (m) => usd(blendedPrice(m.pricing?.value))],
  ["Released", (m) => m.released?.value],
  ["Knowledge cutoff", (m) => m.knowledgeCutoff?.value],
  ["Retired", (m) => m.retired?.value],
  ["Open weights", (m) => (m.openWeights ? yesNo(m.openWeights.value) : undefined)],
  ["Parameters", (m) => m.parameters?.value],
  ["Reasoning", (m) => (m.reasoning ? yesNo(m.reasoning.value) : undefined)],
  ["Effort", (m) => m.efforts?.value.join(", ")],
  ["Tools", (m) => (m.tools ? yesNo(m.tools.value) : undefined)],
  ["AA Intelligence", (m) => intelligence(m)],
];

function Compare({ hub, keys, onRemove }: { hub: Hub | null; keys: string[]; onRemove: (key: string) => void }) {
  const agents = useStore((s) => s.agents);
  const rows: typeof COMPARE_ROWS = [...COMPARE_ROWS, ["Agents", (m) => [...new Set(m.runners.map((r) => agents.find((a) => a.id === r.agent)?.name ?? r.agent))].join(", ")]];
  const models = keys.map((k) => hub?.models.find((m) => m.key === k)).filter((m): m is ModelInfo => !!m);
  if (!models.length) return <div className="mh-empty" />;
  return (
    <table className="mh-table mh-compare">
      <thead>
        <tr>
          <th />
          {models.map((m) => (
            <th key={m.key}>
              <button type="button" className="text-btn" onClick={() => openModel(m.key)}>
                {m.name}
              </button>
              <button type="button" className="text-btn mh-x" onClick={() => onRemove(m.key)} aria-label={`Remove ${m.name}`}>
                ×
              </button>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, get]) => (
          <tr key={label}>
            <td className="mh-k">{label}</td>
            {models.map((m) => {
              const v = get(m);
              return <td key={m.key}>{v === undefined || v === "" ? <span className="mh-unknown">unknown</span> : v}</td>;
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
