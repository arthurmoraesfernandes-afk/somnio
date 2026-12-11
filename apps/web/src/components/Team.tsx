import { ArrowUp, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleDot, FileText, FolderPlus, Loader2, Plus, RotateCcw, Trash2, Users, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { SessionSummary, TeamArea, TeamConfig, TeamFile, TeamPatch, TeamView } from "@somnio/protocol";

import { desktop } from "../desktop";
import { rpc } from "../rpc";
import { act, openSession, useStore } from "../store";
import { displayTitle } from "../tools";
import { EnvEditor } from "./Composer";
import { OpenIn } from "./OpenIn";
import { AgentSelect, Choice, EffortSelect, Field, ModeSelect, ModelSelect, Section } from "./SettingsKit";
import { Toggle } from "./Settings";
import { AgentMark, IconButton, relTime, whileDialog } from "./ui";

/**
 * Team mode's side pane (Somnio's take on a Claude project's Overview and settings): the Team's
 * threads by state, its context (instructions, added folders and files), memory and output files,
 * thread defaults and environment. Every member of the Team opens the same pane.
 */

type Tab = "context" | "settings" | "environment" | "threads" | "memory" | "output";
const TABS: { key: Tab; label: string }[] = [
  { key: "context", label: "Context" },
  { key: "settings", label: "Settings" },
  { key: "environment", label: "Environment" },
  { key: "threads", label: "Threads" },
  { key: "memory", label: "Memory" },
  { key: "output", label: "Output" },
];

type ThreadGroup = "waiting" | "working" | "idle" | "resolved";
const GROUPS: ThreadGroup[] = ["waiting", "working", "idle", "resolved"];
const GROUP_LABEL: Record<ThreadGroup, string> = { waiting: "Waiting on you", working: "Working", idle: "Idle", resolved: "Resolved" };

export function threadGroup(s: SessionSummary): ThreadGroup {
  if (s.archived) return "resolved";
  if (s.status === "awaiting" || s.status === "error" || s.turnState?.state === "blocked" || s.turnState?.state === "failed") return "waiting";
  if (s.status === "running" || s.status === "starting") return "working";
  return "idle";
}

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

export function TeamPane({ id, onClose }: { id: string; onClose: () => void }) {
  const team = useStore((s) => s.sessions[id]?.team) ?? id;
  const leadTitle = useStore((s) => s.sessions[team]?.title);
  const [tab, setTab] = useState<Tab>("threads");
  const [view, setView] = useTeam(team);
  const threads = useThreads(team);
  const waiting = threads.filter((t) => threadGroup(t) === "waiting").length;
  const save = useCallback(async (patch: TeamPatch) => {
    const config = await act(rpc.call("team.update", { id: team, patch }));
    if (config && view) setView({ ...view, config });
  }, [team, view, setView]);

  return (
    <aside className="file-view sa-pane team-pane" aria-label="Team">
      <header className="file-head team-head">
        <Users size={14} />
        <span className="team-name" title={view?.config.name || leadTitle}>{view ? view.config.name || leadTitle || "" : ""}</span>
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
          <Threads team={team} config={view.config} list={threads} />
        ) : tab === "context" ? (
          <ContextTab config={view.config} onSave={save} />
        ) : tab === "settings" ? (
          <SettingsTab config={view.config} leadTitle={leadTitle} onSave={save} />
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

function ThreadIcon({ s }: { s: SessionSummary }) {
  const g = threadGroup(s);
  if (g === "waiting") return s.status === "error" || s.turnState?.state === "failed" ? <CircleAlert size={13} className="sa-st s-error" /> : <CircleDot size={13} className="sa-st s-awaiting" />;
  if (g === "working") return <Loader2 size={13} className="sa-st spin s-running" />;
  return <CircleCheck size={13} className="sa-st s-done" />;
}

function Threads({ team, config, list }: { team: string; config: TeamConfig; list: SessionSummary[] }) {
  const home = useStore((s) => s.home);
  const agents = useStore((s) => s.agents);
  const [folded, setFolded] = useState<Set<ThreadGroup>>(() => new Set(["resolved"]));
  const groups = GROUPS.map((g) => [g, list.filter((s) => threadGroup(s) === g)] as const).filter(([, l]) => l.length);
  return (
    <>
      <NewThread team={team} config={config} />
      {groups.map(([g, l]) => {
        const isFolded = folded.has(g);
        return (
          <section key={g} className={`sa-group g-${g}`}>
            <button
              className="sa-group-head"
              aria-expanded={!isFolded}
              onClick={() => {
                const next = new Set(folded);
                if (isFolded) next.delete(g);
                else next.add(g);
                setFolded(next);
              }}
            >
              <span>{GROUP_LABEL[g]}</span>
              <span>{l.length}</span>
              {isFolded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            </button>
            {!isFolded &&
              l.map((s) => (
                <div key={s.id} className="team-thread" role="button" tabIndex={0} onClick={() => void openSession(s.id)} onKeyDown={(e) => e.key === "Enter" && void openSession(s.id)}>
                  <ThreadIcon s={s} />
                  <AgentMark agent={agents.find((a) => a.id === s.agentId)} id={s.agentId} size={13} />
                  <span className="sa-card-title" title={s.title}>
                    {displayTitle(s.title, "", home) || "…"}
                  </span>
                  {s.model && <span className="team-model">{s.model}</span>}
                  <span className="sa-card-time">{relTime(s.updatedAt)}</span>
                  <IconButton
                    icon={s.archived ? RotateCcw : Check}
                    label={s.archived ? "Reopen" : "Resolve"}
                    size={13}
                    onClick={(e) => {
                      e.stopPropagation();
                      void act(rpc.call("sessions.update", { id: s.id, archived: !s.archived }));
                    }}
                  />
                  <IconButton icon={ArrowUpRight} label="Open" size={13} onClick={(e) => (e.stopPropagation(), void openSession(s.id))} />
                </div>
              ))}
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
        <ModelSelect agentId={agent?.id} value={model ?? (!agentId ? config.threads.model : undefined)} onChange={setModel} />
        <EffortSelect driver={agent?.driver} value={effort ?? (!agentId ? config.threads.effort : undefined)} onChange={setEffort} />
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
    </div>
  );
}

/** Any effort the CLI takes: the known levels, or another typed in. */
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
  if (open) return <FileEditor key={open} team={team} area={area} path={open} editable={editable} onBack={() => setOpen(null)} onView={onView} />;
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
            const v = await act(rpc.call("team.write", { id: team, area, path: name, text: "" }));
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

function FileEditor({ team, area, path, editable, onBack, onView }: { team: string; area: TeamArea; path: string; editable?: boolean; onBack: () => void; onView: (v: TeamView) => void }) {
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
    const v = await act(rpc.call("team.write", { id: team, area, path, text: draft }));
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
              const v = await act(rpc.call("team.remove", { id: team, area, path }));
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
