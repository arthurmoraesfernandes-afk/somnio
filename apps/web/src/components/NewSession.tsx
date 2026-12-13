import { Braces, Check, ChevronLeft, ChevronRight, Cloud, CornerDownRight, FolderOpen, FolderSearch, GitBranch, GitBranchPlus, PanelLeftOpen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { cloudKind, cloudSessionId, EMPTY_OPTIONS, sameFolder, type AgentProbe, type AgentProfile, type ChoiceOption, type GitBranches } from "@somnio/protocol";

import { useAgentDefaults } from "../agentDefaults";
import { desktop } from "../desktop";
import { rpc } from "../rpc";
import { openSession, setView, toast, toggleSidebar, useCodingView, useStore } from "../store";
import { vendorOf, type ModelRow } from "../vendors";
import { useGitStatus } from "./Changes";
import { Composer, EnvEditor, type ComposerValues } from "./Composer";
import { rankedSort } from "../modelList";
import { Greeting, Headlines, RecentFolders, useHomeInfo } from "./HomeExtras";
import { SignInChip } from "./Profile";
import { CloudNeedChip, CloudRepos, fixCloudNeed, useCloudNeed } from "./CloudPicker";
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
/** Other agents' lists load one after another: each may start its CLI, and all at once froze the app. */
let modelQueue: Promise<unknown> = Promise.resolve();
/** Queued lists not started yet, by key: calling one starts it now (the agent the user just picked). */
const queued = new Map<string, () => void>();
/** Prices are only sent while their setting is on, so the setting is part of the key. */
const modelKey = (a: AgentProfile, cwd: string, env: Record<string, string> | undefined, prices?: boolean, ranked?: boolean) => JSON.stringify([a, cwd, env ?? {}, !!prices, !!ranked]);

export function NewSession({ under, team: teamIn }: { under?: string; team?: { cwd?: string; repo?: string } } = {}) {
  const host = useStore((s) => (under ? s.sessions[under] : undefined));
  const hostAgent = useStore((s) => s.agents.find((a) => a.id === host?.agentId));
  const allAgents = useStore((s) => s.agents);
  const agents = useMemo(() => allAgents.filter((a) => a.enabled), [allAgents]);
  const settings = useStore((s) => s.settings);
  const home = useStore((s) => s.home);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const showPrices = useStore((s) => !!s.settings?.prices?.chat);
  const ranked = useStore((s) => rankedSort(s.settings?.models?.sort));
  // A folder the list is narrowed to is where a new session most likely belongs.
  const folderFilter = useStore((s) => s.list.query.cwd);
  const [agentId, setAgentId] = useState<string>("");
  const [cwd, setCwd] = useState<string>(teamIn?.cwd ?? "");
  // Like Claude Code: a session works in the folder's own checkout unless a worktree is asked for.
  const [worktree, setWorktree] = useState(false);
  // Run on the vendor's cloud instead of this machine: on a GitHub repository, in a cloud environment or project if one is named.
  const [cloudRepo, setCloudRepo] = useState(teamIn?.repo ?? "");
  const [cloudEnv, setCloudEnv] = useState("");
  // Team mode: chosen only here, when a top-level session starts.
  const [team, setTeam] = useState(!!teamIn && !under);
  const coding = useCodingView();
  const [repo] = useGitStatus(cwd || undefined, 0);
  const [values, setValues] = useState<ComposerValues>({});
  const [probes, setProbes] = useState<Record<string, AgentProbe>>(probeCache);
  const [folderOpen, setFolderOpen] = useState(false);
  const [branchesGot, setBranches] = useState<{ cwd: string; b: GitBranches | null } | null>(null);
  const branches = branchesGot?.cwd === cwd ? branchesGot.b : null;
  useEffect(() => {
    if (!folderOpen || !repo) return;
    let live = true;
    void rpc.call("git.branches", { cwd }).then((b) => live && setBranches({ cwd, b }), () => live && setBranches({ cwd, b: null }));
    return () => {
      live = false;
    };
  }, [folderOpen, cwd, !!repo]);
  const folderRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [, setModelsRev] = useState(0);
  const [modelsPending, setModelsPending] = useState(0);
  /** A model picked from another agent's list, applied once that agent is selected. */
  const pendingModel = useRef<string | undefined>(undefined);

  const agent = agents.find((a) => a.id === agentId) ?? agents.find((a) => a.id === settings?.defaultAgentId) ?? agents[0];
  const cloudOn = !!cloudRepo && !!agent && !!cloudKind(agent);
  const cloudNeed = useCloudNeed(agent, cloudOn);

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
      const key = modelKey(a, cwd, env, showPrices, ranked);
      if (asking.has(key) && a.id === agent?.id) queued.get(key)?.();
      if (cachedList(key) || asking.has(key) || probeOf(a)?.ok !== true) continue;
      asking.add(key);
      setModelsPending((n) => n + 1);
      const ask = () => rpc.call("agents.models", { id: a.id, cwd });
      let asked: Promise<ChoiceOption[]>;
      if (a.id === agent?.id) asked = ask();
      else {
        let now!: () => void;
        const promoted = new Promise<void>((r) => (now = r));
        queued.set(key, now);
        asked = Promise.race([modelQueue, promoted]).then(() => {
          queued.delete(key);
          return ask();
        });
        // A CLI that never answers holds the line for 30 s at most.
        modelQueue = Promise.race([asked.catch(() => undefined), new Promise((r) => setTimeout(r, 30_000))]);
      }
      asked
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
  }, [JSON.stringify(agents), connected, probes, cwd, JSON.stringify(env), tick, showPrices, ranked, agent?.id]);

  const catalog = useMemo(() => {
    const rows: ModelRow[] = [];
    const order = agent ? [agent, ...sorted.filter((a) => a.id !== agent.id)] : sorted;
    // While a list with ranks or prices loads, the plain one stands in.
    const list = (a: AgentProfile) => cachedList(modelKey(a, cwd, env, showPrices, ranked)) ?? cachedList(modelKey(a, cwd, env, !showPrices, ranked)) ?? cachedList(modelKey(a, cwd, env, showPrices, !ranked)) ?? cachedList(modelKey(a, cwd, env, !showPrices, !ranked));
    for (const a of order) for (const m of list(a) ?? []) rows.push({ agentId: a.id, model: m, vendor: vendorOf(m, a.id) });
    return rows;
  }, [modelsPending, agent?.id, JSON.stringify(sorted), cwd, JSON.stringify(env), tick, showPrices, ranked]);

  const homeInfo = useHomeInfo();
  const [envOpen, setEnvOpen] = useState(false);
  const envCount = Object.keys(values.env ?? {}).length;
  const defaults = useAgentDefaults(agent, cwd || undefined, !!agent && probeOf(agent)?.ok === true);

  return (
    <div className="new-session owns-titlebar">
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
                {cloudOn && <CloudNeedChip agent={agent} need={cloudNeed} />}
                <button ref={folderRef} className={`chip ${cloudOn ? "on" : ""}`} title={cloudOn ? cloudRepo : cwd} onClick={() => setFolderOpen(!folderOpen)}>
                  {cloudOn ? <Cloud size={14} /> : <FolderOpen size={14} />}
                  <span>{cloudOn ? cloudRepo.split("/")[1] : baseName(cwd) || "/"}</span>
                  {repo && worktree && coding && !cloudOn && <GitBranchPlus size={13} className="wt-on" aria-label="Worktree" />}
                  {envCount > 0 && <span className="count" aria-label="Environment">{envCount}</span>}
                </button>
              </>
            }
            onSend={async (text, images) => {
              // A cloud session that needs a sign-in or an update first opens that fix; the text stays.
              if (cloudOn && cloudNeed) {
                fixCloudNeed(agent, cloudNeed);
                throw new Error(cloudNeed.text);
              }
              setBusy(true);
              try {
                const s = await rpc.call("sessions.create", { agentId: agent.id, cwd, prompt: text, images, model: values.model, mode: values.mode, effort: values.effort, env: values.env, nestedUnder: under, team: !under && team ? true : undefined, ...(cloudOn ? { cloud: { repo: cloudRepo, env: cloudEnv.trim() || undefined, session: cloudKind(agent) === "claude" && !images?.length && cloudSessionId(text) ? text : undefined } } : { worktree: worktree && coding && !!repo }) });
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
            team={under ? undefined : { on: team, onToggle: setTeam }}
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
        <div className="pick-section">
          <div className="pick-title">Working folder</div>
          <FolderPicker
            start={cwd}
            recent={settings?.recentCwds ?? []}
            home={home}
            onPick={(p) => {
              setCwd(p);
              setCloudRepo("");
              setFolderOpen(false);
              const recent = settings && [p, ...settings.recentCwds.filter((c) => !sameFolder(c, p))].slice(0, 12);
              if (recent && JSON.stringify(recent) !== JSON.stringify(settings.recentCwds)) void rpc.call("settings.save", { recentCwds: recent }).catch(() => undefined);
            }}
          />
        </div>
        {repo && coding && !cloudOn && (
          <div className="pick-section">
            <div className="pick-title">Branch and worktree</div>
            {(branches?.worktrees.length ? branches.worktrees : [{ path: repo.root, branch: repo.branch }]).map((w) => {
              const here = sameFolder(w.path, repo.root);
              return (
                <button
                  key={w.path}
                  className={`menu-item ${here ? "on" : ""}`}
                  title={w.path}
                  onClick={() => {
                    if (!here) setCwd(w.path);
                  }}
                >
                  <GitBranch size={14} />
                  <span className="grow">{w.branch ?? w.head?.slice(0, 8) ?? "detached"}</span>
                  <span className="pick-sub">{sameFolder(w.path, branches?.worktrees[0]?.path ?? repo.root) ? "main checkout" : baseName(w.path)}</span>
                  {here && <Check size={13} />}
                </button>
              );
            })}
            <button className={`menu-item wt-toggle ${worktree ? "on" : ""}`} role="switch" aria-checked={worktree} title={`A new branch from ${repo.branch ?? "HEAD"}, in its own folder`} onClick={() => setWorktree(!worktree)}>
              <GitBranchPlus size={14} />
              <span className="grow">New worktree for this session</span>
              <span className={`toggle ${worktree ? "on" : ""}`} aria-hidden />
            </button>
          </div>
        )}
        {agent && cloudKind(agent) && (
          <div className="pick-section">
            <div className="pick-title">Cloud</div>
            {folderOpen && <CloudRepos agent={agent} value={cloudRepo} onPick={(r) => (setCloudRepo(r === cloudRepo ? "" : r), r !== cloudRepo && setFolderOpen(false))} />}
            {cloudOn && cloudKind(agent) !== "claude" && cloudKind(agent) !== "relay" && (
              <input className="fp-typed mono cloud-env" value={cloudEnv} onChange={(e) => setCloudEnv(e.target.value)} placeholder={cloudKind(agent) === "terminal" ? "project" : "environment id"} spellCheck={false} aria-label="Cloud environment" />
            )}
          </div>
        )}
        <div className="pick-section">
          <div className="pick-title">Environment</div>
          <button className={`menu-item ${envCount ? "on" : ""}`} onClick={() => setEnvOpen(true)}>
            <Braces size={14} />
            <span className="grow">{envCount ? `${envCount} variable${envCount > 1 ? "s" : ""}` : "Add variables"}</span>
            <ChevronRight size={14} />
          </button>
        </div>
        </>
        )}
      </Popover>
      {/* Last in the page: Electron applies drag regions in document order, so the stage's drag
          region (it fills the page) would cover this button if the button came first. */}
      {!sidebarOpen && (
        <div className="floating-left">
          <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />
        </div>
      )}
    </div>
  );
}

/** Where to work: the system folder dialog, or a recent folder. Without the desktop app, a typed path. */
export function FolderPicker({ start, recent, home, onPick }: { start: string; recent: string[]; home: string; onPick: (p: string) => void }) {
  const [typed, setTyped] = useState("");
  const rows = [...new Set([start, ...recent].filter(Boolean))].slice(0, 8);
  return (
    <div className="folder-picker">
      {desktop?.pickFolder ? (
        <button className="menu-item" onClick={() => void whileDialog(() => desktop!.pickFolder!(start || home)).then((p) => p && onPick(p), () => {})}>
          <FolderSearch size={14} />
          <span className="grow">Browse…</span>
        </button>
      ) : (
        <input
          className="fp-typed mono"
          value={typed}
          placeholder={start || home}
          spellCheck={false}
          aria-label="Folder path"
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && typed.trim() && onPick(typed.trim())}
        />
      )}
      {rows.map((r) => (
        <button key={r} className={`menu-item ${sameFolder(r, start) ? "on" : ""}`} onClick={() => onPick(r)} title={r}>
          <FolderOpen size={14} />
          <span className="grow fp-path-text">{shortPath(r, home)}</span>
          {sameFolder(r, start) && <Check size={13} />}
        </button>
      ))}
    </div>
  );
}
