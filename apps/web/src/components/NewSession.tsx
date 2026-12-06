import { ArrowUp, Braces, ChevronLeft, ChevronRight, CornerDownRight, Folder, FolderOpen, FolderSearch, GitBranchPlus, PanelLeftOpen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { EMPTY_OPTIONS, sameFolder, type AgentProbe, type AgentProfile, type ChoiceOption, type DirEntry } from "@somnio/protocol";

import { useAgentDefaults } from "../agentDefaults";
import { desktop } from "../desktop";
import { rpc } from "../rpc";
import { openSession, setView, toast, toggleSidebar, useStore } from "../store";
import { vendorOf, type ModelRow } from "../vendors";
import { useGitStatus } from "./Changes";
import { Composer, EnvEditor, type ComposerValues } from "./Composer";
import { Greeting, Headlines, RecentFolders, useHomeInfo } from "./HomeExtras";
import { SignInChip } from "./Profile";
import { AgentMark, IconButton, Logo, Popover, baseName, shortPath, whileDialog } from "./ui";

/** Probe answers keyed by the profile and global environment they answered for, so an edit probes again and a late answer for an older setup never stands in for the current one. */
const probeCache: Record<string, AgentProbe> = {};
const probing = new Set<string>();
/** Mounted pickers, told when any probe answers (one may finish after the picker that asked left). */
const probeListeners = new Set<() => void>();
const probeKey = (a: AgentProfile, env: Record<string, string> | undefined) => JSON.stringify([a, env ?? {}]);
/**
 * Models per agent profile and folder, asked once per page (the server keeps its own cache). Keyed by
 * the whole profile, so an edited profile is asked again; an empty or failed answer is not kept.
 */
const modelCache: Record<string, { at: number; list: ChoiceOption[] }> = {};
const MODEL_TTL = 10 * 60_000;
const cachedList = (key: string) => {
  const hit = modelCache[key];
  return hit && Date.now() - hit.at < MODEL_TTL ? hit.list : undefined;
};
const asking = new Set<string>();
/** Prices are only sent while their setting is on, so the setting is part of the key. */
const modelKey = (a: AgentProfile, cwd: string, env: Record<string, string> | undefined, prices?: boolean) => JSON.stringify([a, cwd, env ?? {}, !!prices]);

export function NewSession({ under }: { under?: string } = {}) {
  const host = useStore((s) => (under ? s.sessions[under] : undefined));
  const hostAgent = useStore((s) => s.agents.find((a) => a.id === host?.agentId));
  const allAgents = useStore((s) => s.agents);
  const agents = useMemo(() => allAgents.filter((a) => a.enabled), [allAgents]);
  const settings = useStore((s) => s.settings);
  const home = useStore((s) => s.home);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const showPrices = useStore((s) => !!s.settings?.prices?.chat);
  // A folder the list is narrowed to is where a new session most likely belongs.
  const folderFilter = useStore((s) => s.list.query.cwd);
  const [agentId, setAgentId] = useState<string>("");
  const [cwd, setCwd] = useState<string>("");
  const [worktree, setWorktree] = useState(() => localStorage.getItem("somnio-worktree") === "1");
  const [repo] = useGitStatus(cwd || undefined, 0);
  const [values, setValues] = useState<ComposerValues>({});
  const [probes, setProbes] = useState<Record<string, AgentProbe>>(probeCache);
  const [folderOpen, setFolderOpen] = useState(false);
  const folderRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [, setModelsRev] = useState(0);
  const [modelsPending, setModelsPending] = useState(0);
  /** A model picked from another agent's list, applied once that agent is selected. */
  const pendingModel = useRef<string | undefined>(undefined);

  const agent = agents.find((a) => a.id === agentId) ?? agents.find((a) => a.id === settings?.defaultAgentId) ?? agents[0];

  /** Picks are saved as they're made, so the next new session (after a restart too) starts from them. */
  const remember = (id: string, p: { model?: string; mode?: string; effort?: string }) =>
    void rpc.call("settings.save", { defaultAgentId: id, lastPicks: { [id]: p } }).catch(() => undefined);
  const pick = (patch: Partial<ComposerValues>) => {
    const next = { ...values, ...patch };
    setValues(next);
    if (agent) remember(agent.id, { model: next.model, mode: next.mode, effort: next.effort });
  };

  useEffect(() => {
    if (!cwd && settings) setCwd(host?.cwd || folderFilter || settings.recentCwds[0] || settings.defaultCwd || home);
  }, [settings, home, cwd, host?.cwd, folderFilter]);

  useEffect(() => {
    if (!agent) return;
    // What was picked for this agent's last new session comes back, else the agent's defaults.
    const last = settings?.lastPicks?.[agent.id];
    const model = pendingModel.current ?? (last ? last.model : agent.defaultModel || undefined);
    pendingModel.current = undefined;
    setValues((v) => ({ ...v, model, mode: last ? last.mode : agent.defaultMode || undefined, effort: last ? last.effort : agent.defaultEffort || undefined }));
  }, [agent?.id, agent?.defaultModel, agent?.defaultMode, agent?.defaultEffort, !!settings]);

  useEffect(() => {
    const l = () => setProbes({ ...probeCache });
    probeListeners.add(l);
    l();
    return () => void probeListeners.delete(l);
  }, []);

  useEffect(() => {
    if (!connected) return;
    for (const a of agents) {
      const sig = probeKey(a, settings?.env);
      if (probeCache[sig] || probing.has(sig)) continue;
      probing.add(sig);
      // A failed probe (e.g. a dropped connection) stays uncached, so the next render retries it.
      rpc
        .call("agents.probe", { id: a.id })
        .then(
          (p) => {
            probeCache[sig] = p;
            for (const l of probeListeners) l();
          },
          () => undefined
        )
        .finally(() => probing.delete(sig));
    }
  }, [JSON.stringify(agents), connected, JSON.stringify(settings?.env ?? {})]);

  // A probe counts only for the profile it answered for.
  const probeOf = (a: AgentProfile) => probes[probeKey(a, settings?.env)];
  const installed = (id: string) => {
    const a = agents.find((x) => x.id === id);
    return !a || probeOf(a)?.ok !== false;
  };
  const env = settings?.env;
  // Expired lists are asked again when the picker list is rebuilt.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), MODEL_TTL);
    return () => clearInterval(t);
  }, []);
  const sorted = [...agents].sort((a, b) => Number(installed(b.id)) - Number(installed(a.id)));

  // Every installed agent's models, for the picker: what this machine can run, grouped by maker.
  useEffect(() => {
    if (!connected || !cwd) return;
    for (const a of agents) {
      const key = modelKey(a, cwd, env, showPrices);
      if (cachedList(key) || asking.has(key) || probeOf(a)?.ok !== true) continue;
      asking.add(key);
      setModelsPending((n) => n + 1);
      rpc
        .call("agents.models", { id: a.id, cwd })
        .then(
          (list) => {
            if (list.length) modelCache[key] = { at: Date.now(), list };
          },
          () => undefined
        )
        .finally(() => {
          asking.delete(key);
          setModelsRev((n) => n + 1);
          setModelsPending((n) => n - 1);
        });
    }
  }, [JSON.stringify(agents), connected, probes, cwd, JSON.stringify(env), tick, showPrices]);

  const catalog = useMemo(() => {
    const rows: ModelRow[] = [];
    const order = agent ? [agent, ...sorted.filter((a) => a.id !== agent.id)] : sorted;
    for (const a of order) for (const m of cachedList(modelKey(a, cwd, env, showPrices)) ?? []) rows.push({ agentId: a.id, model: m, vendor: vendorOf(m, a.id) });
    return rows;
  }, [modelsPending, agent?.id, JSON.stringify(sorted), cwd, JSON.stringify(env), tick, showPrices]);

  const homeInfo = useHomeInfo();
  const [envOpen, setEnvOpen] = useState(false);
  const envCount = Object.keys(values.env ?? {}).length;
  const defaults = useAgentDefaults(agent, cwd || undefined, !!agent && probeOf(agent)?.ok === true);

  return (
    <div className="new-session">
      {!sidebarOpen && (
        <div className="floating-left">
          <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />
        </div>
      )}
      <div className="new-stage">
        <div className="new-hero">
          <Logo size={56} />
          <Greeting name={homeInfo?.name} />
          {!host && (
            <RecentFolders
              recent={settings?.recentCwds ?? []}
              current={cwd}
              home={home}
              onPick={(p) => {
                setCwd(p);
                document.querySelector<HTMLTextAreaElement>(".new-dock .composer textarea")?.focus();
              }}
            />
          )}
        </div>
        {homeInfo && homeInfo.news.length > 0 && <Headlines items={homeInfo.news} />}
      </div>
      <div className="composer-dock new-dock">
        {agent && (
          <Composer
            draftKey={under ? `new:${under}` : "new"}
            cwd={cwd || undefined}
            driver={agent.driver}
            agentId={agent.id}
            agents={allAgents}
            catalog={catalog}
            catalogLoading={modelsPending > 0}
            options={EMPTY_OPTIONS}
            values={values}
            defaults={defaults}
            running={false}
            disabled={busy || !cwd}
            autoFocus
            envElsewhere
            leading={
              <>
                <SignInChip agent={agent} />
                {host && (
                  <button className="chip nest-chip" title={host.title} aria-label="Nested under" onClick={() => setView({ kind: "new" })}>
                    <CornerDownRight size={14} />
                    <AgentMark agent={hostAgent} id={host.agentId} size={14} />
                  </button>
                )}
                <button ref={folderRef} className="chip" title={cwd} onClick={() => setFolderOpen(!folderOpen)}>
                  <FolderOpen size={14} />
                  <span>{baseName(cwd) || "/"}</span>
                  {repo && worktree && <GitBranchPlus size={13} className="wt-on" aria-label="Worktree" />}
                  {envCount > 0 && <span className="count" aria-label="Environment">{envCount}</span>}
                </button>
              </>
            }
            onSend={async (text, images) => {
              setBusy(true);
              try {
                const s = await rpc.call("sessions.create", { agentId: agent.id, cwd, prompt: text, images, model: values.model, mode: values.mode, effort: values.effort, env: values.env, nestedUnder: under, worktree: worktree && !!repo });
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
                remember(from, { ...settings?.lastPicks?.[from], model: model || undefined });
              } else pick({ model: model || undefined });
            }}
            onMode={(mode) => pick({ mode: mode || undefined })}
            onEffort={(effort) => pick({ effort: effort || undefined })}
            onEnv={(env) => setValues({ ...values, env })}
            loadModels={() => rpc.call("agents.models", { id: agent.id, cwd: cwd || undefined })}
          />
        )}
      </div>
      <Popover anchor={folderRef.current} open={folderOpen} onClose={() => (setFolderOpen(false), setEnvOpen(false))} width={380}>
        {envOpen ? (
          <>
            <button className="menu-item" onClick={() => setEnvOpen(false)}>
              <ChevronLeft size={14} />
              <Braces size={14} />
              <span className="grow">Environment</span>
            </button>
            <EnvEditor value={values.env ?? {}} onChange={(env) => setValues({ ...values, env })} autoFocus />
          </>
        ) : (
        <>
        <button className={`menu-item ${envCount ? "on" : ""}`} onClick={() => setEnvOpen(true)}>
          <Braces size={14} />
          <span className="grow">Environment</span>
          {envCount > 0 && <span className="count">{envCount}</span>}
          <ChevronRight size={14} />
        </button>
        {repo && (
          <button
            className={`menu-item wt-toggle ${worktree ? "on" : ""}`}
            role="switch"
            aria-checked={worktree}
            title={`Worktree from ${repo.branch ?? "HEAD"}`}
            onClick={() => {
              localStorage.setItem("somnio-worktree", worktree ? "0" : "1");
              setWorktree(!worktree);
            }}
          >
            <GitBranchPlus size={14} />
            <span className="grow">Worktree</span>
            <span className="wt-branch">{repo.branch ?? "HEAD"}</span>
            <span className={`toggle ${worktree ? "on" : ""}`} aria-hidden />
          </button>
        )}
        <FolderPicker
          start={cwd}
          recent={settings?.recentCwds ?? []}
          home={home}
          onPick={(p) => {
            setCwd(p);
            setFolderOpen(false);
            const recent = settings && [p, ...settings.recentCwds.filter((c) => !sameFolder(c, p))].slice(0, 12);
            if (recent && JSON.stringify(recent) !== JSON.stringify(settings.recentCwds)) void rpc.call("settings.save", { recentCwds: recent }).catch(() => undefined);
          }}
        />
        </>
        )}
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
        {desktop?.pickFolder && (
          <button
            className="icon-btn"
            aria-label="Browse"
            title="Browse"
            onClick={() => void whileDialog(() => desktop!.pickFolder!(dir)).then((p) => p && onPick(p), () => {})}
          >
            <FolderSearch size={14} />
          </button>
        )}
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
