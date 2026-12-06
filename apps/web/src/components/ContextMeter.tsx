import { useEffect, useRef, useState } from "react";

import type { ContextCategory, ContextUsage } from "@somnio/protocol";

import { rpc } from "../rpc";
import { useStore } from "../store";
import { Popover } from "./ui";

/** Colours for breakdown rows, by key; unknown rows take the next free colour. */
const COLORS: Record<string, string> = {
  system_prompt: "#8b8f98",
  system: "#8b8f98",
  system_tools: "#5b8def",
  mcp_tools: "#3fb4c7",
  mcp_instructions: "#2aa198",
  custom_agents: "#c27cd6",
  memory_files: "#e0a43c",
  skills: "#d9774b",
  messages: "#7b6cf0",
  user: "#7b6cf0",
  assistant: "#a99cff",
  thinking: "#c9a7ff",
  tools: "#3fb4c7",
  images: "#e07aa5",
  autocompact_buffer: "var(--line-2)",
  compact_buffer: "var(--line-2)",
};
const SPARE = ["#5b8def", "#e0a43c", "#2f9e6a", "#e07aa5", "#c27cd6", "#3fb4c7"];

function colorOf(c: ContextCategory, i: number): string {
  return (c.id && COLORS[c.id]) || SPARE[i % SPARE.length]!;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

/** Hollow ring: the filled arc is the share of the window in use. */
export function Donut({ fraction, size = 18, stroke = 3, segments }: { fraction: number; size?: number; stroke?: number; segments?: { value: number; color: string }[] }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(1, fraction));
  const level = f >= 0.9 ? "crit" : f >= 0.7 ? "warn" : "ok";
  let offset = 0;
  return (
    <svg className={`donut ${level}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <circle className="donut-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} fill="none" />
      {segments
        ? segments.map((s, i) => {
            const len = c * Math.max(0, s.value);
            const el = <circle key={i} cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} fill="none" stroke={s.color} strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-offset} transform={`rotate(-90 ${size / 2} ${size / 2})`} />;
            offset += len;
            return el;
          })
        : f > 0 && <circle className="donut-fill" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} fill="none" strokeLinecap="round" strokeDasharray={`${c * f} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />}
    </svg>
  );
}

/** The session's context meter; clicking it shows what fills the window. */
export function ContextMeter({ sessionId }: { sessionId: string }) {
  const reported = useStore((s) => s.sessions[sessionId]?.context);
  // What the estimate depends on: the transcript as it stands once a turn settles (streaming text
  // changes nothing until then), so a refresh walks the transcript once per turn, not per chunk.
  const busy = useStore((s) => ["running", "starting", "awaiting"].includes(s.sessions[sessionId]?.status ?? ""));
  const items = useStore((s) => s.transcripts[sessionId]?.items);
  const settled = busy ? "busy" : items;
  const [usage, setUsage] = useState<ContextUsage | null>(null);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  // Refreshed when the agent reports a new total, and (debounced) as the transcript grows.
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      rpc.call("sessions.context", { id: sessionId }).then(
        (u) => live && setUsage(u),
        () => undefined
      );
    }, usage ? 800 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [sessionId, reported?.used, reported?.max, settled, open]);

  // The ring follows the latest reported total; the breakdown shows its own snapshot's totals, so
  // its rows always add up to the figures beside them.
  const used = reported?.used ?? usage?.used ?? 0;
  const max = reported?.max ?? usage?.max;
  const snapUsed = usage?.used ?? used;
  const snapMax = usage ? usage.max : max;
  if (!usage && !reported) return null;
  const fraction = max ? used / max : 0;
  const pct = max ? Math.round(fraction * 100) : undefined;
  const label = `${fmtTokens(used)}${max ? ` / ${fmtTokens(max)} · ${pct}%` : ""}`;
  const rows = usage?.categories ?? [];
  const inWindow = rows.filter((r) => r.kind !== "free");

  return (
    <>
      <button ref={ref} type="button" className="chip ctx-meter" aria-label={`Context ${label}`} title={label} onClick={() => setOpen(!open)}>
        <Donut fraction={fraction} />
      </button>
      <Popover anchor={ref.current} open={open} onClose={() => setOpen(false)} width={300}>
        <div className="ctx-pop">
          <div className="ctx-head">
            <Donut
              fraction={snapMax ? snapUsed / snapMax : 0}
              size={64}
              stroke={9}
              segments={snapMax ? inWindow.map((r, i) => ({ value: r.tokens / snapMax, color: colorOf(r, i) })) : undefined}
            />
            <div className="ctx-total">
              <span className="ctx-pct">{snapMax ? `${Math.round((snapUsed / snapMax) * 100)}%` : fmtTokens(snapUsed)}</span>
              <span className="ctx-of">{snapMax ? `${fmtTokens(snapUsed)} / ${fmtTokens(snapMax)}` : ""}</span>
              {usage?.estimated && <span className="ctx-est" title="≈">≈</span>}
            </div>
          </div>
          <div className="ctx-rows">
            {rows.map((r, i) => (
              <div key={`${r.id ?? r.name}-${i}`} className={`ctx-row ${r.kind}`}>
                <span className="ctx-dot" style={{ background: r.kind === "free" ? "transparent" : colorOf(r, i) }} />
                <span className="ctx-name">{r.name}</span>
                <span className="ctx-tokens">{fmtTokens(r.tokens)}</span>
                {snapMax ? <span className="ctx-share">{((r.tokens / snapMax) * 100).toFixed(r.tokens / snapMax < 0.1 ? 1 : 0)}%</span> : null}
              </div>
            ))}
          </div>
        </div>
      </Popover>
    </>
  );
}
