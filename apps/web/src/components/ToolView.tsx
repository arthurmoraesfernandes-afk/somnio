import { Bot, Check, ChevronRight, CornerDownRight, FileText, GitBranch, Layers, Minus, X } from "lucide-react";
import { useState } from "react";

import { parseSessionHref, type TranscriptItem } from "@somnio/protocol";

import { openSession, useStore } from "../store";
import { humanize, shapeOf, type Shape, type Spawn } from "../toolView";
import { AgentMark } from "./ui";
import { SessionRef } from "./SessionRef";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;

/** A value as people read it: text, lists, tables and labelled fields instead of JSON. */
export function Readable({ value, className = "" }: { value: unknown; className?: string }) {
  return (
    <div className={`readable ${className}`.trim()}>
      <ShapeView shape={shapeOf(value)} />
    </div>
  );
}

function Cell({ value }: { value: unknown }) {
  if (value == null || value === "") return <Minus size={11} className="rd-none" />;
  if (typeof value === "boolean") return value ? <Check size={12} className="ok" /> : <X size={12} className="rd-no" />;
  return <>{String(value)}</>;
}

function ShapeView({ shape, session }: { shape: Shape; session?: boolean }) {
  switch (shape.kind) {
    case "empty":
      return <Minus size={11} className="rd-none" />;
    case "bool":
      return <Cell value={shape.value} />;
    case "text": {
      // Somnio's session tools name sessions by id and by a ready-made Markdown link.
      const link = /^\[([^\]\\]|\\.)*\]\((somnio:\/\/session\/[^)\s]+)\)$/.exec(shape.value);
      const linked = link && parseSessionHref(link[2]);
      if (linked) return <SessionRef id={linked}>{shape.value.slice(1, shape.value.lastIndexOf("]("))}</SessionRef>;
      if (session) return <SessionRef id={shape.value} />;
      return shape.long ? <div className="rd-long">{shape.value}</div> : <span className="rd-text">{shape.value}</span>;
    }
    case "list":
      return (
        <ul className="rd-list">
          {shape.values.map((v, i) => (
            <li key={i}>
              <ShapeView shape={v} />
            </li>
          ))}
        </ul>
      );
    case "table":
      return (
        <div className="rd-table-wrap">
          <table className="rd-table">
            <thead>
              <tr>
                {shape.columns.map((c) => (
                  <th key={c}>{humanize(c)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shape.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((v, j) => (
                    <td key={j}>
                      <Cell value={v} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "fields":
      return (
        <dl className="rd-fields">
          {shape.fields.map(([k, v]) => (
            <div key={k} className={v.kind === "text" && !v.long ? "" : "block"}>
              <dt>{humanize(k)}</dt>
              <dd>
                <ShapeView shape={v} session={v.kind === "text" && isSessionField(k, shape.fields)} />
              </dd>
            </div>
          ))}
        </dl>
      );
  }
}

/** A started session or subagent: who runs it, on what, with which brief. A click opens it. */
export function SpawnCard({ item, spawn, statusIcon }: { item: ToolItem; spawn: Spawn; statusIcon: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const child = useStore((s) => (spawn.childId ? s.sessions[spawn.childId] : undefined));
  const agents = useStore((s) => s.agents);
  // The child's own summary knows its agent and resolved model better than the request did.
  const agentId = spawn.kind === "session" ? (child?.agentId ?? spawn.agent) : child?.agentId;
  const agent = agentId ? agents.find((a) => a.id === agentId || a.name.toLowerCase() === agentId.toLowerCase()) : undefined;
  const model = child?.model ?? spawn.model;
  const title = child?.title || spawn.title || spawn.prompt?.split("\n")[0] || item.title;
  const chips = [spawn.kind === "subagent" ? spawn.agent : undefined, model, spawn.effort, spawn.mode].filter((c): c is string => !!c);
  const go = spawn.childId ? () => void openSession(spawn.childId!) : undefined;
  return (
    <div className={`spawn-card ${item.status} ${open ? "open" : ""}`}>
      <div className="spawn-head">
        <button className="spawn-main" onClick={() => setOpen(!open)} aria-expanded={open} title={title}>
          <span className="spawn-mark">
            {agent || agentId ? <AgentMark agent={agent} id={agent?.id ?? agentId!} size={16} /> : <Bot size={15} />}
            {spawn.kind === "session" ? <CornerDownRight size={10} className="spawn-kind" /> : <Layers size={10} className="spawn-kind" />}
          </span>
          <span className="spawn-title">{title}</span>
          {spawn.worktree && <GitBranch size={12} className="spawn-tree" />}
          {statusIcon}
        </button>
        {go && (
          <button className="icon-btn spawn-go" aria-label="Open" title="Open" onClick={go}>
            <ChevronRight size={14} />
          </button>
        )}
      </div>
      {chips.length > 0 && (
        <div className="spawn-chips">
          {chips.map((c, i) => (
            <span key={i} className="chip">
              {c}
            </span>
          ))}
        </div>
      )}
      {spawn.context && (
        <div className={`spawn-context ${open ? "" : "clamp"}`} onClick={() => setOpen(!open)}>
          <FileText size={11} />
          <span>{spawn.context}</span>
        </div>
      )}
      {spawn.prompt && (
        <div className={`spawn-prompt ${open ? "" : "clamp"}`} onClick={() => setOpen(!open)}>
          {spawn.prompt}
        </div>
      )}
      {open && item.output && (spawn.kind === "subagent" || item.status === "error" || !spawn.childId) && <Readable value={item.output} className="spawn-out" />}
    </div>
  );
}

/** Fields of Somnio's session tools that hold a session id (an `id` counts beside an `agent`). */
function isSessionField(key: string, fields: [string, Shape][]): boolean {
  if (/^(session_id|nested_under|nestedUnder|parent_session|lead|you|from_session)$/.test(key)) return true;
  return key === "id" && fields.some(([k]) => k === "agent" || k === "agentName");
}
