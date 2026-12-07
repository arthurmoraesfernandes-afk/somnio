import { BadgeCheck, Ban, Brain, Coins, Combine, Download, Eye, FolderMinus, Gauge, Gift, Hourglass, Layers, Lightbulb, Search, Trash2, Timer, X } from "lucide-react";
import { useEffect, useId, useState } from "react";

import type { AppSettings, MemoryHit, MemorySettings, MemoryStatus } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, toast } from "../store";
import { Field, Toggle } from "./Settings";
import { IconButton } from "./ui";

const DISTILL = [
  ["openrouter:nvidia/nemotron-3.5-super-vl:free", "Nemotron 3.5 Super (free)"],
  ["openrouter:z-ai/glm-5.3-flash", "GLM 5.3 Flash"],
  ["claude:claude-haiku-5-5", "Haiku 5.5"],
  ["codex:gpt-6-luna", "GPT 6 Luna"],
  ["openrouter:anthropic/claude-haiku-5.5", "Haiku 5.5"],
  ["openrouter:openai/gpt-6-luna", "GPT 6 Luna"],
];
const CONSOLIDATE = [
  ["claude:claude-sonnet-5-5", "Sonnet 5.5"],
  ["codex:gpt-6.1-terra", "GPT 6.1 Terra"],
  ["openrouter:openai/gpt-6.1-terra", "GPT 6.1 Terra"],
  ["openrouter:anthropic/claude-sonnet-5.5", "Sonnet 5.5"],
];

/** A route field: free text, the usual choices offered, "auto" when empty (placeholder shows what auto resolves to). */
function RouteInput({ value, options, auto, onCommit }: { value: string; options: string[][]; auto: string; onCommit: (v: string) => void }) {
  const id = useId();
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <>
      <input className="mono" list={id} value={v} spellCheck={false} placeholder={auto || "—"} onChange={(e) => setV(e.target.value)} onBlur={() => v.trim() !== value && onCommit(v.trim())} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      <datalist id={id}>
        {options.map(([o, l]) => (
          <option key={o} value={o}>
            {l}
          </option>
        ))}
      </datalist>
    </>
  );
}

function NumberInput({ value, min, step, onCommit, label }: { value: number; min: number; step: number; onCommit: (v: number) => void; label: string }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  return (
    <input
      type="number"
      aria-label={label}
      min={min}
      step={step}
      value={v}
      style={{ width: 110 }}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        const n = Number(v);
        if (Number.isFinite(n) && n >= min && n !== value) onCommit(n);
        else setV(String(value));
      }}
    />
  );
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Settings > Memory: Passive Memory's switches, models, budget, numbers and the memories themselves. */
export function MemoryPanel({ settings }: { settings: AppSettings }) {
  const m = settings.memory ?? {};
  const save = (p: Partial<MemorySettings>) => act(rpc.call("settings.save", { memory: { ...m, ...p } }));
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [query, setQuery] = useState("");
  const [cwd, setCwd] = useState("");
  const [hits, setHits] = useState<MemoryHit[]>([]);
  const [importPath, setImportPath] = useState("");
  const [running, setRunning] = useState<"" | "consolidate" | "import">("");

  useEffect(() => {
    let live = true;
    void rpc.call("memory.status").then((s) => live && setStatus(s), () => undefined);
    const off = rpc.on((event, data: any) => {
      if (event === "memory.changed") setStatus(data as MemoryStatus);
    });
    return () => {
      live = false;
      off();
    };
  }, [settings.env, m.enabled, m.distill, m.consolidate, m.weeklyBudgetUsd]);

  const counts = `${status?.observations ?? 0}/${status?.facts ?? 0}`;
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      void rpc.call("memory.search", { query, cwd: cwd.trim() || undefined, limit: 50 }).then((h) => live && setHits(h), () => undefined);
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query, cwd, counts]);

  const run = async (what: "consolidate" | "import") => {
    setRunning(what);
    try {
      if (what === "consolidate") {
        const r = await rpc.call("memory.consolidate", { cwd: cwd.trim() || undefined });
        toast(`+${r.added} ~${r.updated} −${r.retired}`);
      } else {
        const r = await rpc.call("memory.import", { path: importPath.trim() || undefined });
        toast(`+${r.imported}`);
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setRunning("");
    }
  };

  return (
    <div className="panel">
      <div className="panel-hero">
        <Brain size={30} strokeWidth={1.5} />
      </div>
      <Field icon={Brain} label="Passive Memory">
        <Toggle on={!!m.enabled} onChange={(v) => save({ enabled: v })} label="Passive Memory" />
      </Field>
      {m.enabled && (
        <>
          <Field icon={Lightbulb} label="Distill model">
            <RouteInput value={m.distill && m.distill !== "auto" ? m.distill : ""} options={DISTILL} auto={status?.distill.join(" › ") ?? ""} onCommit={(v) => save({ distill: v || undefined })} />
          </Field>
          <Field icon={Gift} label="Free models first">
            <Toggle on={m.free !== false} onChange={(v) => save({ free: v })} label="Free models first" />
          </Field>
          <Field icon={Combine} label="Consolidation model">
            <RouteInput value={m.consolidate && m.consolidate !== "auto" ? m.consolidate : ""} options={CONSOLIDATE} auto={status?.consolidate.join(" › ") ?? ""} onCommit={(v) => save({ consolidate: v || undefined })} />
          </Field>
          <Field icon={Eye} label="Add memories to each session's first prompt">
            <Toggle on={m.inject !== false} onChange={(v) => save({ inject: v })} label="Inject" />
          </Field>
          {m.inject !== false && (
            <Field icon={Gauge} label="Most tokens injected">
              <NumberInput value={m.injectTokens ?? 700} min={100} step={100} label="Most tokens injected" onCommit={(v) => save({ injectTokens: v })} />
            </Field>
          )}
          <Field icon={Coins} label="Weekly budget for paid models (USD)">
            <NumberInput value={m.weeklyBudgetUsd ?? 1} min={0} step={0.5} label="Weekly budget (USD)" onCommit={(v) => save({ weeklyBudgetUsd: v })} />
          </Field>
          <Field icon={Layers} label="Consolidate after this many new memories">
            <NumberInput value={m.consolidateEvery ?? 15} min={3} step={1} label="Consolidate after" onCommit={(v) => save({ consolidateEvery: v })} />
          </Field>
          <Field icon={FolderMinus} label="Never capture these folders (one per line)">
            <textarea
              className="mono"
              rows={Math.max(2, (m.exclude?.length ?? 0) + 1)}
              defaultValue={(m.exclude ?? []).join("\n")}
              spellCheck={false}
              style={{ width: "100%", border: "1px solid var(--line)", borderRadius: 9, background: "var(--panel)", padding: "8px 11px", resize: "vertical" }}
              onBlur={(e) => {
                const next = e.target.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
                if (next.join("\n") !== (m.exclude ?? []).join("\n")) save({ exclude: next });
              }}
            />
          </Field>
          {status && (
            <div className="mem-stats">
              <span title="Observations">
                <Lightbulb size={14} /> {status.observations}
              </span>
              <span title="Facts">
                <BadgeCheck size={14} /> {status.facts}
              </span>
              <span title="Sessions waiting to be distilled">
                <Hourglass size={14} /> {status.pending}
              </span>
              <span title="Paid model spend, last 7 days">
                <Coins size={14} /> ${status.weekCostUsd.toFixed(3)}
              </span>
              <span title="Model calls, last 7 days">
                <Combine size={14} /> {status.weekCalls}
              </span>
              {status.avgDistillMs !== undefined && (
                <span title="Average distill time">
                  <Timer size={14} /> {(status.avgDistillMs / 1000).toFixed(1)}s
                </span>
              )}
              {status.lastError && (
                <span className="mem-err" title={`${day(status.lastError.at)} ${status.lastError.text}`}>
                  <Ban size={14} />
                </span>
              )}
            </div>
          )}
          <div className="mem-actions">
            <IconButton icon={Combine} label="Consolidate now" onClick={() => void run("consolidate")} disabled={!!running} />
            <input className="mono" value={importPath} placeholder="~/.memctl" spellCheck={false} onChange={(e) => setImportPath(e.target.value)} aria-label="memctl store" />
            <IconButton icon={Download} label="Import from memctl" onClick={() => void run("import")} disabled={!!running} />
          </div>
          <div className="mem-search">
            <Search size={14} />
            <input value={query} placeholder="" onChange={(e) => setQuery(e.target.value)} aria-label="Search memories" />
            <input className="mono" value={cwd} placeholder="/" onChange={(e) => setCwd(e.target.value)} aria-label="Folder" title="Folder" />
            {(query || cwd) && <IconButton icon={X} label="Clear" onClick={() => (setQuery(""), setCwd(""))} />}
          </div>
          <div className="mem-list">
            {hits.map(({ record: r }) => (
              <div key={r.id} className={`mem-row ${r.level}`}>
                <div className="mem-main">
                  <div className="mem-title">
                    {r.level === "fact" ? <BadgeCheck size={13} aria-label="Fact" /> : <Lightbulb size={13} aria-label="Observation" />}
                    <span className="mem-kind">{r.kind}</span>
                    <span>{r.title}</span>
                  </div>
                  <div className="mem-claim">{r.claim}</div>
                  {r.howToApply && <div className="mem-apply">→ {r.howToApply}</div>}
                  <div className="mem-meta" title={r.project}>
                    {day(r.updatedAt)} · {r.project.split(/[\\/]/).filter(Boolean).pop()} · {r.engine ?? ""}
                  </div>
                </div>
                <IconButton
                  icon={Trash2}
                  label="Forget"
                  onClick={() =>
                    void rpc.call("memory.forget", { id: r.id }).then(
                      () => setHits((h) => h.filter((x) => x.record.id !== r.id)),
                      (e) => toast((e as Error).message)
                    )
                  }
                />
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
