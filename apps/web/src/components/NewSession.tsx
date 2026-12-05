import { ArrowUp, ChevronLeft, Folder, FolderOpen, PanelLeftOpen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { EMPTY_OPTIONS, type AgentProbe, type ChoiceOption, type DirEntry } from "@somnio/protocol";

import { rpc } from "../rpc";
import { openSession, toast, toggleSidebar, useStore } from "../store";
import { vendorOf, type ModelRow } from "../vendors";
import { Composer, type ComposerValues } from "./Composer";
import { AgentMark, IconButton, Moon, Popover, baseName, shortPath } from "./ui";

const probeCache: Record<string, AgentProbe> = {};
/** Each agent's models, asked once per page (the server keeps its own short cache too). */
const modelCache: Record<string, ChoiceOption[]> = {};

export function NewSession() {
  const allAgents = useStore((s) => s.agents);
  const agents = useMemo(() => allAgents.filter((a) => a.enabled), [allAgents]);
  const settings = useStore((s) => s.settings);
  const home = useStore((s) => s.home);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const [agentId, setAgentId] = useState<string>("");
  const [cwd, setCwd] = useState<string>("");
  const [values, setValues] = useState<ComposerValues>({});
  const [probes, setProbes] = useState<Record<string, AgentProbe>>(probeCache);
  const [folderOpen, setFolderOpen] = useState(false);
  const folderRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [models, setModels] = useState<Record<string, ChoiceOption[]>>(modelCache);
  const [modelsPending, setModelsPending] = useState(0);
  /** A model picked from another agent's list, applied once that agent is selected. */
  const pendingModel = useRef<string | undefined>(undefined);

  const agent = agents.find((a) => a.id === agentId) ?? agents.find((a) => a.id === settings?.defaultAgentId) ?? agents[0];

  useEffect(() => {
    if (!cwd && settings) setCwd(settings.recentCwds[0] ?? settings.defaultCwd ?? home);
  }, [settings, home, cwd]);

  useEffect(() => {
    if (!agent) return;
    const model = pendingModel.current ?? (agent.defaultModel || undefined);
    pendingModel.current = undefined;
    setValues((v) => ({ ...v, model, mode: agent.defaultMode || undefined, effort: agent.defaultEffort || undefined }));
  }, [agent?.id]);

  useEffect(() => {
    if (!connected) return;
    for (const a of agents) {
      if (probeCache[a.id]) continue;
      // A failed probe (e.g. a dropped connection) stays uncached, so the next render retries it.
      rpc.call("agents.probe", { id: a.id }).then(
        (p) => {
          probeCache[a.id] = p;
          setProbes({ ...probeCache });
        },
        () => undefined
      );
    }
  }, [agents.map((a) => a.id).join(","), connected]);

  const installed = (id: string) => probes[id]?.ok !== false;
  const sorted = [...agents].sort((a, b) => Number(installed(b.id)) - Number(installed(a.id)));

  // Every installed agent's models, for the picker: what this machine can run, grouped by maker.
  useEffect(() => {
    if (!connected) return;
    for (const a of agents) {
      if (modelCache[a.id] || probes[a.id]?.ok !== true) continue;
      modelCache[a.id] = [];
      setModelsPending((n) => n + 1);
      rpc
        .call("agents.models", { id: a.id })
        .then(
          (list) => (modelCache[a.id] = list),
          () => delete modelCache[a.id]
        )
        .finally(() => {
          setModels({ ...modelCache });
          setModelsPending((n) => n - 1);
        });
    }
  }, [agents.map((a) => a.id).join(","), connected, probes]);

  const catalog = useMemo(() => {
    const rows: ModelRow[] = [];
    const order = agent ? [agent, ...sorted.filter((a) => a.id !== agent.id)] : sorted;
    for (const a of order) for (const m of models[a.id] ?? []) rows.push({ agentId: a.id, model: m, vendor: vendorOf(m, a.id) });
    return rows;
  }, [models, agent?.id, sorted.map((a) => a.id).join(",")]);

  return (
    <div className="new-session">
      {!sidebarOpen && (
        <div className="floating-left">
          <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />
        </div>
      )}
      <div className="new-center">
        <div className="hero">
          <Moon size={44} />
        </div>
        <div className="agent-row" role="radiogroup">
          {sorted.map((a) => (
            <button
              key={a.id}
              role="radio"
              aria-checked={a.id === agent?.id}
              className={`agent-pick ${a.id === agent?.id ? "on" : ""} ${installed(a.id) ? "" : "missing"}`}
              title={`${a.name}${probes[a.id]?.version ? ` · ${probes[a.id]!.version}` : ""}${installed(a.id) ? "" : " · not found"}`}
              onClick={() => setAgentId(a.id)}
            >
              <AgentMark agent={a} size={30} />
            </button>
          ))}
        </div>
        {agent && (
          <Composer
            draftKey="new"
            cwd={cwd || undefined}
            driver={agent.driver}
            agentId={agent.id}
            agents={allAgents}
            catalog={catalog}
            catalogLoading={modelsPending > 0}
            options={EMPTY_OPTIONS}
            values={values}
            running={false}
            disabled={busy || !cwd}
            autoFocus
            leading={
              <button ref={folderRef} className="chip" title={cwd} onClick={() => setFolderOpen(!folderOpen)}>
                <FolderOpen size={14} />
                <span>{baseName(cwd) || "/"}</span>
              </button>
            }
            onSend={async (text, images) => {
              setBusy(true);
              try {
                const s = await rpc.call("sessions.create", { agentId: agent.id, cwd, prompt: text, images, model: values.model, mode: values.mode, effort: values.effort, env: values.env });
                void openSession(s.id);
              } catch (e) {
                toast(e instanceof Error ? e.message : String(e));
                throw e; // the composer puts the input back
              } finally {
                setBusy(false);
              }
            }}
            onModel={(model, from) => {
              if (from && from !== agent.id) {
                pendingModel.current = model || undefined;
                setAgentId(from);
              } else setValues({ ...values, model: model || undefined });
            }}
            onMode={(mode) => setValues({ ...values, mode: mode || undefined })}
            onEffort={(effort) => setValues({ ...values, effort: effort || undefined })}
            onEnv={(env) => setValues({ ...values, env })}
            loadModels={() => rpc.call("agents.models", { id: agent.id })}
          />
        )}
      </div>
      <Popover anchor={folderRef.current} open={folderOpen} onClose={() => setFolderOpen(false)} width={380}>
        <FolderPicker
          start={cwd}
          recent={settings?.recentCwds ?? []}
          home={home}
          onPick={(p) => {
            setCwd(p);
            setFolderOpen(false);
          }}
        />
      </Popover>
    </div>
  );
}

export function FolderPicker({ start, recent, home, onPick }: { start: string; recent: string[]; home: string; onPick: (p: string) => void }) {
  const [dir, setDir] = useState(start || home);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [parent, setParent] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  useEffect(() => {
    void rpc.call("fs.list", { path: dir }).then((r) => {
      setEntries(r.entries.filter((e) => e.isDir));
      setParent(r.parent);
      setDir(r.path);
    });
  }, [dir]);
  return (
    <div className="folder-picker">
      <div className="fp-path">
        <IconButton icon={ChevronLeft} label="Up" disabled={!parent} onClick={() => parent && setDir(parent)} size={14} />
        <input
          value={typed || dir}
          spellCheck={false}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              setDir(typed || dir);
              setTyped("");
            }
          }}
        />
        <button className="icon-btn" aria-label="Use this folder" title="Use this folder" onClick={() => onPick(dir)}>
          <ArrowUp size={14} style={{ transform: "rotate(90deg)" }} />
        </button>
      </div>
      {recent.length > 0 && !typed && (
        <div className="fp-recent">
          {recent.slice(0, 6).map((r) => (
            <button key={r} className="fp-row recent" onClick={() => onPick(r)} title={r}>
              <FolderOpen size={13} />
              <span>{shortPath(r, home)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="fp-list">
        {entries.map((e) => (
          <button key={e.path} className="fp-row" onClick={() => setDir(e.path)} onDoubleClick={() => onPick(e.path)}>
            <Folder size={13} />
            <span>{e.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
