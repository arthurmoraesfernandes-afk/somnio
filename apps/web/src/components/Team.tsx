import { ArrowUp, Check, ChevronDown, ChevronRight, FileText, FolderPlus, Loader2, Plus, Trash2, Users, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { TEAM_PROMPT_IDS, teamSessionPick, teamThreadState, type GitPullRequest, type SessionSummary, type TeamAgentModel, type TeamArea, type TeamConfig, type TeamFile, type TeamPatch, type TeamPromptId, type TeamPromptView, type TeamSummary, type TeamThreadState, type TeamView } from "@somnio/protocol";

import { desktop } from "../desktop";
import { rpc } from "../rpc";
import { act, deleteSession, openSession, sendMessage, setView as showView, toast, useStore } from "../store";
import { useTeamPrs, threadSig } from "../teamPrs";
import { groupThreads, threadName, type ThreadRow } from "../teamThreads";
import { displayTitle } from "../tools";
import { EnvEditor } from "./Composer";
import { OpenIn } from "./OpenIn";
import { THREAD_STATE, ThreadWord } from "./ThreadMark";
import { AgentSelect, Choice, EffortSelect, Field, ModeSelect, ModelSelect, Section } from "./SettingsKit";
import { Toggle } from "./Settings";
import { AgentMark, IconButton, relTime, whileDialog } from "./ui";

/**
 * Team mode's side pane (Somnio's take on a Claude project's Overview and settings): the Team's
 * threads by state, its context (instructions, added folders and files), memory and output files,
 * thread defaults and environment. Every member of the Team opens the same pane.
 */

type Tab = "context" | "settings" | "prompts" | "environment" | "threads" | "memory" | "output";
const TABS: { key: Tab; label: string }[] = [
  { key: "context", label: "Context" },
  { key: "settings", label: "Settings" },
  { key: "prompts", label: "Prompts" },
  { key: "environment", label: "Environment" },
  { key: "threads", label: "Threads" },
  { key: "memory", label: "Memory" },
  { key: "output", label: "Output" },
];

/** The Team's config and files, fetched again whenever the server says they changed. */
function useTeam(team: string): [TeamView | null, (v: TeamView) => void] {
  const [view, setView] = useState<TeamView | null>(null);
  const connected = useStore((s) => s.connected);
  useEffect(() => {
    if (!connected) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => void rpc.call("team.get", { id: team }).then((v) => live && setView(v), () => undefined);
    load();
    const off = rpc.on((event, data: unknown) => {
      if (event !== "team.changed" || (data as { id?: string })?.id !== team) return;
      clearTimeout(timer);
      timer = setTimeout(load, 150);
    });
    return () => {
      live = false;
      clearTimeout(timer);
      off?.();
    };
  }, [team, connected]);
  return [view, setView];
}

/** The Team's threads, kept current from session events. */
function useThreads(team: string): SessionSummary[] {
  const [list, setList] = useState<SessionSummary[]>([]);
  const connected = useStore((s) => s.connected);
  useEffect(() => {
    if (!connected) return;
    let live = true;
    void rpc.call("team.threads", { id: team }).then((l) => live && setList(l), () => undefined);
    const off = rpc.on((event, data: unknown) => {
      if (event === "session.summary") {
        const s = data as SessionSummary;
        setList((cur) => {
          const has = cur.some((x) => x.id === s.id);
          if (s.team !== team || s.id === team || s.kind === "subagent") return has ? cur.filter((x) => x.id !== s.id) : cur;
          return has ? cur.map((x) => (x.id === s.id ? s : x)) : [s, ...cur];
        });
      } else if (event === "session.removed") {
        const id = (data as { id: string }).id;
        setList((cur) => cur.filter((x) => x.id !== id));
      }
    });
    return () => {
      live = false;
      off?.();
    };
  }, [team, connected]);
  return useMemo(() => [...list].sort((a, b) => b.updatedAt - a.updatedAt), [list]);
}

/** The Teams working in the same repository as this one (several can run at once), kept current. */
function useRepoTeams(team: string, config: TeamConfig | undefined): TeamSummary[] {
  const lead = useStore((s) => s.sessions[team]);
  const connected = useStore((s) => s.connected);
  const cwd = lead && !lead.cloud ? lead.cwd : undefined;
  const repo = lead?.cloud?.repo ?? config?.repos[0];
  const [list, setList] = useState<TeamSummary[]>([]);
  useEffect(() => {
    if (!connected || (!cwd && !repo)) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => void rpc.call("team.list", { cwd, repo }).then((l) => live && setList(l), () => undefined);
    load();
    const off = rpc.on((event, data: unknown) => {
      // Any member's change (a thread joining, resolved or reopened) can change a Team's count.
      const member = event === "session.summary" && !!(data as SessionSummary).team;
      if (event !== "team.changed" && event !== "session.removed" && !member) return;
      // At most one read per half second, even while members stream.
      timer ??= setTimeout(() => {
        timer = undefined;
        load();
      }, 500);
    });
    return () => {
      live = false;
      clearTimeout(timer);
      off?.();
    };
  }, [connected, cwd, repo]);
  return list;
}

/** The Team's name, and a switch to another Team of the same repository or a new one there. */
function TeamSwitch({ team, view, leadTitle }: { team: string; view: TeamView | null; leadTitle?: string }) {
  const lead = useStore((s) => s.sessions[team]);
  const teams = useRepoTeams(team, view?.config);
  const name = view ? view.config.name || leadTitle || "" : "";
  const others = teams.filter((t) => t.id !== team && !t.archived);
  if (!lead || !view) return <span className="team-name">{name}</span>;
  return (
    <select
      className="team-switch"
      value={team}
      aria-label="Team"
      title={name}
      onChange={(e) => {
        const v = e.target.value;
        if (v === "+") showView({ kind: "new", team: lead.cloud ? { repo: lead.cloud.repo ?? view.config.repos[0] } : { cwd: lead.cwd } });
        else if (v !== team) void openSession(v);
      }}
    >
      <option value={team}>{name}</option>
      {others.map((t) => (
        <option key={t.id} value={t.id}>
          {t.name || t.leadTitle || t.id}
          {t.threads ? ` (${t.threads})` : ""}
        </option>
      ))}
      <option value="+">New Team</option>
    </select>
  );
}

export function TeamPane({ id, onClose }: { id: string; onClose: () => void }) {
  const team = useStore((s) => s.sessions[id]?.team) ?? id;
  const leadTitle = useStore((s) => s.sessions[team]?.title);
  const [tab, setTab] = useState<Tab>("threads");
  const [view, setView] = useTeam(team);
  const threads = useThreads(team);
  const prs = useTeamPrs({ [team]: threads.map(threadSig).join("|") });
  const waiting = threads.filter((t) => teamThreadState(t, prs[t.id]) === "waiting").length;
  const save = useCallback(async (patch: TeamPatch) => {
    const config = await act(rpc.call("team.update", { id: team, patch }));
    if (config && view) setView({ ...view, config });
  }, [team, view, setView]);

  return (
    <aside className="file-view sa-pane team-pane" aria-label="Team">
      <header className="file-head team-head">
        <Users size={14} />
        <TeamSwitch team={team} view={view} leadTitle={leadTitle} />
        <div className="grow" />
        <IconButton icon={X} label="Close" size={14} onClick={onClose} />
      </header>
      <nav className="team-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} className={`team-tab ${tab === t.key ? "on" : ""}`} onClick={() => setTab(t.key)}>
            {t.label}
            {t.key === "threads" && waiting > 0 && <span className="team-dot" aria-label={`${waiting} waiting`} />}
          </button>
        ))}
      </nav>
      <div className="sa-body team-body">
        {!view ? (
          <Loader2 size={16} className="spin" />
        ) : tab === "threads" ? (
          <Threads team={team} config={view.config} list={threads} prs={prs} />
        ) : tab === "context" ? (
          <ContextTab config={view.config} onSave={save} />
        ) : tab === "settings" ? (
          <SettingsTab config={view.config} leadTitle={leadTitle} onSave={save} />
        ) : tab === "prompts" ? (
          <PromptsTab config={view.config} onSave={save} />
        ) : tab === "environment" ? (
          <EnvironmentTab config={view.config} onSave={save} />
        ) : tab === "memory" ? (
          <Files team={team} area="memory" files={view.memory} dir={view.dirs.memory} onView={setView} editable />
        ) : (
          <Files team={team} area="outputs" files={view.outputs} dir={view.dirs.outputs} onView={setView} />
        )}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

const CHECKS: Record<string, [string, string]> = { pass: ["checks pass", "s-ok"], fail: ["checks fail", "s-error"], pending: ["checks running", "s-awaiting"] };

/** The thread's pull request: its number (a link), checks and review decision, in words. */
function ThreadPr({ pr }: { pr: GitPullRequest }) {
  const checks = pr.state === "open" ? CHECKS[pr.summary] : undefined;
  return (
    <>
      <a className={`pr-chip team-pr pr-${pr.state}${pr.draft ? " pr-draft" : ""}`} href={pr.url} target="_blank" rel="noreferrer" title={pr.title} onClick={(e) => e.stopPropagation()}>
        #{pr.number}
      </a>
      {checks && <span className={`sa-word ${checks[1]}`}>{checks[0]}</span>}
      {pr.state === "open" && pr.review === "approved" && <span className="sa-word s-ok">approved</span>}
      {pr.state === "open" && pr.review === "changes_requested" && <span className="sa-word s-error">changes requested</span>}
      {pr.state === "open" && pr.autoMerge && <span className="sa-word">auto-merge</span>}
    </>
  );
}

function Thread({ row }: { row: ThreadRow }) {
  const { s, state, pr, branch, latest } = row;
  const home = useStore((st) => st.home);
  const agent = useStore((st) => st.agents.find((a) => a.id === s.agentId));
  const [reply, setReply] = useState<string | null>(null);
  const title = displayTitle(threadName(s), "", home) || "…";
  const where = s.cloud ? (s.cloud.repo ?? "") : s.cwd;
  const send = async () => {
    const text = reply?.trim();
    if (!text) return;
    setReply(null);
    try {
      await sendMessage(s.id, text);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
      setReply(text);
    }
  };
  return (
    <div className={`team-thread t-${state} ${s.cloud ? "t-cloud" : "t-local"}`} data-state={state}>
      <div className="team-thread-head" role="button" tabIndex={0} onClick={() => void openSession(s.id)} onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && void openSession(s.id)}>
        <AgentMark agent={agent} id={s.agentId} size={14} />
        <span className="sa-card-title" title={title}>
          {title}
        </span>
        <ThreadWord s={s} state={state} pr={pr} />
        <span className="sa-word team-where" title={where}>
          {s.cloud ? "cloud" : "local"}
        </span>
        <span className="sa-card-time">{relTime(s.updatedAt)}</span>
        <span className="team-acts" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          {state === "working" && (
            <button className="txt-btn" onClick={() => void act(rpc.call("sessions.interrupt", { id: s.id }))}>
              Stop
            </button>
          )}
          <button className={`txt-btn ${reply !== null ? "on" : ""}`} aria-pressed={reply !== null} onClick={() => setReply(reply === null ? "" : null)}>
            Follow up
          </button>
          <button className="txt-btn" onClick={() => void act(rpc.call("sessions.update", { id: s.id, archived: !s.archived }))}>
            {s.archived ? "Reopen" : "Resolve"}
          </button>
          {state === "resolved" && (
            <button className="txt-btn" onClick={() => deleteSession(s.id, title)}>
              Delete
            </button>
          )}
        </span>
      </div>
      {latest && state !== "resolved" && (
        <div className={`team-latest ${state === "waiting" ? "needs" : ""}`} title={latest}>
          {latest}
        </div>
      )}
      {(pr || branch) && (
        <div className="team-thread-foot">
          {pr && <ThreadPr pr={pr} />}
          {branch && (
            <span className="team-branch" title={branch}>
              {branch}
            </span>
          )}
        </div>
      )}
      {reply !== null && (
        <div className="team-reply">
          <textarea
            autoFocus
            rows={1}
            value={reply}
            aria-label="Follow up"
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setReply(null);
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button className="txt-btn" disabled={!reply.trim()} onClick={() => void send()}>
            Send
          </button>
        </div>
      )}
    </div>
  );
}

function Threads({ team, config, list, prs }: { team: string; config: TeamConfig; list: SessionSummary[]; prs: Record<string, GitPullRequest> }) {
  const pendingDelete = useStore((s) => s.pendingDelete);
  const [folded, setFolded] = useState<Set<TeamThreadState>>(() => new Set(["resolved"]));
  const groups = useMemo(() => groupThreads(list.filter((s) => !pendingDelete[s.id]), prs), [list, prs, pendingDelete]);
  return (
    <>
      <NewThread team={team} config={config} />
      {groups.map(([g, rows]) => {
        const isFolded = folded.has(g);
        const { label, tone } = THREAD_STATE[g];
        return (
          <section key={g} className={`sa-group team-group g-${g}`} aria-label={label}>
            <button
              className="sa-group-head team-group-head"
              aria-expanded={!isFolded}
              onClick={() => {
                const next = new Set(folded);
                if (isFolded) next.delete(g);
                else next.add(g);
                setFolded(next);
              }}
            >
              <span className={`team-group-name ${tone}`}>{label}</span>
              <span className="sa-count">{rows.length}</span>
              {isFolded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            </button>
            {!isFolded && rows.map((row) => <Thread key={row.s.id} row={row} />)}
          </section>
        );
      })}
    </>
  );
}

/** Start a thread by hand: it nests under the lead, which hears when its turns end. Any agent, model and effort. */
function NewThread({ team, config }: { team: string; config: TeamConfig }) {
  const agents = useStore((s) => s.agents);
  const [text, setText] = useState("");
  const [agentId, setAgentId] = useState<string | undefined>(undefined);
  const [model, setModel] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const agent = agents.find((a) => a.id === (agentId ?? config.threads.agentId));
  // What the thread will start with, as the server picks it (see teamSessionPick).
  const shown = teamSessionPick(config, agent?.id, { model, effort });
  const send = async () => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    setBusy(true);
    const s = await act(rpc.call("team.thread", { id: team, prompt, agentId, model, effort }));
    setBusy(false);
    if (s) {
      setText("");
      void openSession(s.id);
    }
  };
  return (
    <div className="team-new">
      <textarea
        value={text}
        rows={2}
        aria-label="New thread"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="team-new-row">
        <AgentSelect value={agentId} onChange={(v) => (setAgentId(v), setModel(undefined), setEffort(undefined))} empty={config.threads.agentId ? `${agents.find((a) => a.id === config.threads.agentId)?.name ?? config.threads.agentId}` : "Agent"} />
        <ModelSelect agentId={agent?.id} value={shown.model} onChange={setModel} />
        <EffortSelect driver={agent?.driver} value={shown.effort} onChange={setEffort} />
        <div className="grow" />
        <button className="send" aria-label="Start thread" title="Start thread" disabled={!text.trim() || busy || !agent} onClick={() => void send()}>
          {busy ? <Loader2 size={15} className="spin" /> : <ArrowUp size={15} />}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Context, settings, environment
// ---------------------------------------------------------------------------

/** A text area saved when it loses focus (or Ctrl+Enter). */
function SavedText({ value, onSave, label, rows = 10, mono }: { value: string; onSave: (v: string) => void; label: string; rows?: number; mono?: boolean }) {
  const [draft, setDraft] = useState(value);
  const last = useRef(value);
  useEffect(() => {
    if (value !== last.current) {
      last.current = value;
      setDraft(value);
    }
  }, [value]);
  const commit = () => {
    if (draft === value) return;
    last.current = draft;
    onSave(draft);
  };
  return (
    <textarea
      className={`team-text ${mono ? "mono" : ""}`}
      aria-label={label}
      rows={rows}
      value={draft}
      spellCheck={!mono}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          commit();
        }
      }}
    />
  );
}

/** A list of strings, with an entry field (and a Browse button for paths on the desktop app). */
function StringList({ items, onChange, label, browse, valid }: { items: string[]; onChange: (v: string[]) => void; label: string; browse?: boolean; valid?: (v: string) => boolean }) {
  const [entry, setEntry] = useState("");
  const add = (v: string) => {
    const t = v.trim();
    if (!t || items.includes(t) || (valid && !valid(t))) return;
    onChange([...items, t]);
    setEntry("");
  };
  return (
    <div className="team-list">
      {items.map((it) => (
        <div key={it} className="team-list-row">
          <span className="mono" title={it}>
            {it}
          </span>
          <IconButton icon={X} label="Remove" size={12} onClick={() => onChange(items.filter((x) => x !== it))} />
        </div>
      ))}
      <div className="team-list-row add">
        <input className="mono" value={entry} aria-label={label} placeholder={label} spellCheck={false} onChange={(e) => setEntry(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add(entry)} />
        {entry.trim() ? <IconButton icon={Plus} label="Add" size={13} onClick={() => add(entry)} /> : browse && desktop?.pickFolder ? <IconButton icon={FolderPlus} label="Browse" size={13} onClick={() => void whileDialog(() => desktop!.pickFolder!()).then((p) => p && add(p), () => undefined)} /> : null}
      </div>
    </div>
  );
}

function ContextTab({ config, onSave }: { config: TeamConfig; onSave: (p: TeamPatch) => void }) {
  return (
    <div className="team-form">
      <Section title="Instructions">
        <SavedText value={config.instructions} label="Instructions" rows={14} onSave={(instructions) => onSave({ instructions })} />
      </Section>
      <Section title="Folders and files">
        <StringList items={config.context} label="Path" browse onChange={(context) => onSave({ context })} />
      </Section>
    </div>
  );
}

function SettingsTab({ config, leadTitle, onSave }: { config: TeamConfig; leadTitle?: string; onSave: (p: TeamPatch) => void }) {
  const agents = useStore((s) => s.agents);
  const t = config.threads;
  const agent = agents.find((a) => a.id === t.agentId);
  const setThreads = (patch: Partial<TeamConfig["threads"]>) => onSave({ threads: { ...t, ...patch } });
  const setModel = (agentId: string, patch: TeamAgentModel) => {
    const next = { ...config.models, [agentId]: { ...config.models?.[agentId], ...patch } };
    if (!next[agentId].model && !next[agentId].effort) delete next[agentId];
    onSave({ models: next });
  };
  return (
    <div className="team-form">
      <Section title="Team">
        <Field label="Name">
          <input className="choice" defaultValue={config.name} key={config.name} aria-label="Name" placeholder={leadTitle} onBlur={(e) => e.target.value.trim() !== config.name && onSave({ name: e.target.value.trim() })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
        </Field>
      </Section>
      <Section title="Threads">
        <Field label="Agent" hint="What new threads run unless the lead or you pick another">
          <AgentSelect value={t.agentId} empty="Lead's choice" onChange={(agentId) => setThreads({ agentId, model: undefined, effort: undefined, mode: undefined })} />
        </Field>
        <Field label="Model">
          <ModelSelect agentId={t.agentId} value={t.model} onChange={(model) => setThreads({ model })} />
        </Field>
        <Field label="Effort">
          <EffortChoice driver={agent?.driver} value={t.effort} onChange={(effort) => setThreads({ effort })} />
        </Field>
        <Field label="Permissions">
          <ModeSelect driver={agent?.driver} value={t.mode} onChange={(mode) => setThreads({ mode })} />
        </Field>
        <Field label="Cloud" hint="New threads run on the vendor's cloud, on the Team's first repository">
          <Toggle on={!!t.cloud} label="Cloud" onChange={(cloud) => setThreads({ cloud: cloud || undefined })} />
        </Field>
      </Section>
      <Section title="Models">
        {agents
          .filter((a) => a.enabled || config.models?.[a.id])
          .map((a) => (
            <Field key={a.id} label={a.name}>
              <div className="team-agent-model">
                <ModelSelect agentId={a.id} value={config.models?.[a.id]?.model} label={`${a.name} model`} onChange={(model) => setModel(a.id, { model })} />
                <EffortChoice driver={a.driver} value={config.models?.[a.id]?.effort} onChange={(effort) => setModel(a.id, { effort })} />
              </div>
            </Field>
          ))}
      </Section>
    </div>
  );
}

/** Any effort the CLI takes: the known levels, or another typed in. */
const PROMPT_NAME: Record<TeamPromptId, string> = { lead: "Lead", thread: "Thread", shared: "Lead and threads", relay: "Cloud relay" };

/** This Team's own prompts: each starts from the one Harness keeps for every Team; Reset follows Harness again. */
function PromptsTab({ config, onSave }: { config: TeamConfig; onSave: (p: TeamPatch) => void }) {
  const [id, setId] = useState<TeamPromptId>("lead");
  const [shared, setShared] = useState<TeamPromptView[]>([]);
  useEffect(() => {
    void rpc.call("teamPrompts.get").then(setShared, () => undefined);
  }, []);
  const own = config.prompts?.[id];
  const inherited = shared.find((v) => v.id === id)?.text ?? "";
  // Only this prompt changes (the server merges it), so edits of other prompts elsewhere stay.
  const set = (text: string | null) => onSave({ prompts: { [id]: text === null || !text.trim() || text === inherited ? null : text } });
  return (
    <div className="team-form">
      <div className="team-new-row">
        <select className="choice" value={id} aria-label="Team prompt" onChange={(e) => setId(e.target.value as TeamPromptId)}>
          {TEAM_PROMPT_IDS.map((p) => (
            <option key={p} value={p}>
              {PROMPT_NAME[p]}
              {config.prompts?.[p] ? " (this Team)" : ""}
            </option>
          ))}
        </select>
        <div className="grow" />
        <button type="button" className="txt-btn" disabled={own === undefined} onClick={() => set(null)}>
          Reset
        </button>
      </div>
      {(own !== undefined || shared.length > 0) && <SavedText key={id} value={own ?? inherited} label={PROMPT_NAME[id]} rows={18} mono onSave={set} />}
    </div>
  );
}

function EffortChoice({ driver, value, onChange }: { driver: string | undefined; value: string | undefined; onChange: (v: string | undefined) => void }) {
  const known = driver === "claude" ? ["low", "medium", "high", "xhigh", "max"] : driver === "codex" ? ["minimal", "low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
  return <Choice value={value} options={known.map((id) => ({ id, label: id }))} onChange={onChange} empty="Default effort" label="Effort" custom />;
}

function EnvironmentTab({ config, onSave }: { config: TeamConfig; onSave: (p: TeamPatch) => void }) {
  return (
    <div className="team-form">
      <Section title="Variables">
        <EnvEditor value={config.env} onChange={(env) => onSave({ env })} />
      </Section>
      <Section title="Repositories">
        <StringList items={config.repos} label="owner/name" valid={(v) => /^[\w.-]+\/[\w.-]+$/.test(v)} onChange={(repos) => onSave({ repos })} />
      </Section>
      <Section title="Memory folder">
        <input className="choice mono" defaultValue={config.memoryDir ?? ""} key={config.memoryDir ?? ""} aria-label="Memory folder" onBlur={(e) => e.target.value.trim() !== (config.memoryDir ?? "") && onSave({ memoryDir: e.target.value.trim() })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      </Section>
      <Section title="Cloud environment">
        <input className="choice mono" defaultValue={config.cloudEnv ?? ""} key={config.cloudEnv ?? ""} aria-label="Cloud environment" onBlur={(e) => e.target.value.trim() !== (config.cloudEnv ?? "") && onSave({ cloudEnv: e.target.value.trim() || undefined })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Memory and output files
// ---------------------------------------------------------------------------

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function Files({ team, area, files, dir, onView, editable }: { team: string; area: TeamArea; files: TeamFile[]; dir: string; onView: (v: TeamView) => void; editable?: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  if (open) return <FileEditor key={open} team={team} area={area} path={open} dir={dir} editable={editable} onBack={() => setOpen(null)} onView={onView} />;
  return (
    <div className="team-files">
      <div className="team-files-head">
        <span className="mono team-dir" title={dir}>
          {dir}
        </span>
        <OpenIn path={dir} />
        {editable && <IconButton icon={Plus} label="New file" size={13} onClick={() => setAdding(true)} />}
      </div>
      {adding && (
        <input
          className="choice mono"
          autoFocus
          aria-label="File name"
          placeholder="name.md"
          onBlur={() => setAdding(false)}
          onKeyDown={async (e) => {
            if (e.key === "Escape") setAdding(false);
            if (e.key !== "Enter") return;
            const name = e.currentTarget.value.trim();
            if (!name) return;
            const v = await act(rpc.call("team.write", { id: team, area, path: name, text: "", dir }));
            setAdding(false);
            if (v) {
              onView(v);
              setOpen(name);
            }
          }}
        />
      )}
      {files.map((f) => (
        <button key={f.path} className="team-file" onClick={() => setOpen(f.path)}>
          <FileText size={13} />
          <span className="grow mono">{f.path}</span>
          <span className="team-file-meta">{size(f.size)}</span>
          <span className="team-file-meta">{relTime(f.mtime)}</span>
        </button>
      ))}
    </div>
  );
}

function FileEditor({ team, area, path, dir: openedIn, editable, onBack, onView }: { team: string; area: TeamArea; path: string; dir: string; editable?: boolean; onBack: () => void; onView: (v: TeamView) => void }) {
  // The folder the file was opened from: a save or delete after a migration moved the folder is refused (the draft stays here).
  const [dir] = useState(openedIn);
  const [file, setFile] = useState<{ text: string; truncated?: boolean; binary?: boolean } | null>(null);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    let live = true;
    void rpc.call("team.read", { id: team, area, path }).then(
      (f) => {
        if (!live) return;
        setFile(f);
        setDraft(f.text);
      },
      () => live && setFile({ text: "", binary: true }),
    );
    return () => {
      live = false;
    };
  }, [team, area, path]);
  const canEdit = editable && file && !file.binary && !file.truncated;
  const dirty = !!file && draft !== file.text;
  const save = async () => {
    const v = await act(rpc.call("team.write", { id: team, area, path, text: draft, dir }));
    if (v) {
      onView(v);
      setFile({ text: draft });
    }
  };
  return (
    <div className="team-editor">
      <div className="team-files-head">
        <IconButton icon={ChevronRight} label="Back" size={13} className="flip" onClick={onBack} />
        <span className="grow mono">{path}</span>
        {canEdit && dirty && <IconButton icon={Check} label="Save" size={13} onClick={() => void save()} />}
        {(area === "outputs" || path !== "MEMORY.md") && (
          <IconButton
            icon={Trash2}
            label="Delete"
            size={13}
            onClick={async () => {
              const v = await act(rpc.call("team.remove", { id: team, area, path, dir }));
              if (v) {
                onView(v);
                onBack();
              }
            }}
          />
        )}
      </div>
      {!file ? (
        <Loader2 size={16} className="spin" />
      ) : file.binary ? null : canEdit ? (
        <textarea
          className="team-text mono"
          aria-label={path}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "s" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              if (dirty) void save();
            }
          }}
        />
      ) : (
        <pre className="team-pre">{file.text}</pre>
      )}
    </div>
  );
}
