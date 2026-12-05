import { CornerDownRight, CornerLeftUp, FolderOpen, GitFork, Info, PanelLeftOpen, Play, Power, ScrollText } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { EMPTY_OPTIONS } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, ElsewhereError, loadOlder, openSession, sendMessage, setView, toast, toggleSidebar, useStore } from "../store";
import { Composer } from "./Composer";
import { Transcript } from "./Transcript";
import { AgentMark, IconButton, OriginIcon, Popover, baseName } from "./ui";

export function SessionView({ id }: { id: string }) {
  const summary = useStore((s) => s.sessions[id]);
  const transcript = useStore((s) => s.transcripts[id]);
  const options = useStore((s) => s.options[id]) ?? EMPTY_OPTIONS;
  const agent = useStore((s) => s.agents.find((a) => a.id === summary?.agentId));
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const [infoOpen, setInfoOpen] = useState(false);
  const [logs, setLogs] = useState<string[] | null>(null);
  const infoRef = useRef<HTMLButtonElement>(null);
  const logsRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!transcript) void openSession(id);
  }, [id, transcript]);

  const items = transcript?.items ?? [];
  const pending = items.find((i) => (i.type === "permission" && !i.resolution) || (i.type === "question" && !i.answers));

  // Number keys answer a pending permission when focus is not in a text field.
  useEffect(() => {
    if (!pending || pending.type !== "permission") return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA") return;
      const n = Number(e.key);
      const opt = pending.request.options[n - 1];
      if (opt) void act(rpc.call("sessions.respond", { id, requestId: pending.request.requestId, response: { kind: "permission", optionId: opt.id } }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, id]);

  if (!summary) return <div className="empty" />;
  const running = ["running", "starting", "awaiting"].includes(summary.status);
  const isSub = summary.kind === "subagent";
  const canResume = !summary.live && !isSub && !!summary.nativeId;

  return (
    <div className="session">
      <header className="session-head">
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        {isSub && summary.parentId && <IconButton icon={CornerLeftUp} label="Parent" onClick={() => openSession(summary.parentId!)} />}
        {!isSub && summary.nestedUnder && <IconButton icon={CornerLeftUp} label="Parent" onClick={() => openSession(summary.nestedUnder!)} />}
        <AgentMark agent={agent} id={summary.agentId} size={18} />
        <h1 className="session-title" title={summary.title}>
          {summary.title}
        </h1>
        <OriginIcon origin={summary.origin} detail={summary.originDetail} size={14} />
        {summary.cwd && (
          <span className="cwd" title={summary.cwd}>
            <FolderOpen size={13} />
            {baseName(summary.cwd)}
          </span>
        )}
        <div className="grow" />
        {!isSub && <IconButton icon={CornerDownRight} label="New nested session" onClick={() => setView({ kind: "new", under: id })} />}
        {canResume && <IconButton icon={Play} label="Resume" onClick={() => act(rpc.call("sessions.resume", { id }))} />}
        {!isSub && summary.nativeId && <IconButton icon={GitFork} label="Fork" onClick={async () => {
          const s = await act(rpc.call("sessions.fork", { id }));
          if (s) void openSession(s.id);
        }} />}
        {summary.live && <IconButton icon={Power} label="Close" onClick={() => act(rpc.call("sessions.close", { id }))} />}
        <button
          ref={logsRef}
          className="icon-btn"
          aria-label="Logs"
          title="Logs"
          onClick={async () => setLogs(logs ? null : (await act(rpc.call("sessions.logs", { id }))) ?? [])}
        >
          <ScrollText size={16} strokeWidth={1.8} />
        </button>
        <button ref={infoRef} className="icon-btn" aria-label="Details" title="Details" onClick={() => setInfoOpen(!infoOpen)}>
          <Info size={16} strokeWidth={1.8} />
        </button>
      </header>
      <Popover anchor={infoRef.current} open={infoOpen} onClose={() => setInfoOpen(false)} placement="bottom" width={360}>
        <dl className="details">
          {[
            ["id", summary.id],
            ["native", summary.nativeId],
            ["agent", agent?.name ?? summary.agentId],
            ["origin", [summary.origin, summary.originDetail].filter(Boolean).join(" · ")],
            ["cwd", summary.cwd],
            ["model", summary.model],
            ["nested under", summary.nestedUnder],
            ["mode", summary.mode],
            ["file", summary.historyPath],
          ]
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd onClick={() => navigator.clipboard.writeText(String(v))}>{v}</dd>
              </div>
            ))}
        </dl>
      </Popover>
      <Popover anchor={logsRef.current} open={logs !== null} onClose={() => setLogs(null)} placement="bottom" width={560}>
        <pre className="logs">{logs?.length ? logs.join("\n") : "—"}</pre>
      </Popover>
      <Transcript sessionId={id} items={items} running={running && !pending} active={running} more={!!transcript?.more} lead={transcript?.lead ?? 0} onOlder={(auto) => void loadOlder(id, auto)} />
      {!isSub && (
        <div className="composer-dock">
          <Composer
            draftKey={id}
            cwd={summary.cwd || undefined}
            driver={agent?.driver ?? "acp"}
            options={options}
            running={running}
            values={{ model: summary.model, mode: summary.mode, effort: summary.effort, env: summary.env }}
            autoFocus
            onSend={(text, images, clear) =>
              sendMessage(id, text, images, clear).catch((e) => {
                toast(e instanceof Error ? e.message : String(e));
                // Still queued for its own backend: handing it back too would send it twice.
                if (!(e instanceof ElsewhereError)) throw e;
              })
            }
            onStop={() => act(rpc.call("sessions.interrupt", { id }))}
            onModel={(model) => act(rpc.call("sessions.setModel", { id, model }))}
            onMode={(mode) => act(rpc.call("sessions.setMode", { id, mode }))}
            onEffort={(effort) => act(rpc.call("sessions.setEffort", { id, effort }))}
            onEnv={(env) => act(rpc.call("sessions.setEnv", { id, env }))}
            loadModels={() => rpc.call("agents.models", { id: summary.agentId })}
          />
        </div>
      )}
    </div>
  );
}
