import { Bot, Briefcase, CalendarClock, CalendarDays, Check, Clock, FolderOpen, GitBranchPlus, MessageSquareText, PanelLeftOpen, Play, Plus, Power, Sparkles, Sun, Tag, Timer, Trash2, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { ScheduledTask } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, openSession, toggleSidebar, useStore } from "../store";
import { Field, Toggle } from "./Settings";
import { AgentMark, IconButton } from "./ui";

type Draft = Partial<ScheduledTask> & Pick<ScheduledTask, "cron" | "agentId" | "cwd" | "prompt">;

/** Cron shortcuts: hourly, every morning, weekday mornings, Monday mornings. */
const PRESETS: [string, string, LucideIcon][] = [
  ["@hourly", "Hourly", Timer],
  ["0 9 * * *", "Daily 9:00", Sun],
  ["0 9 * * 1-5", "Weekdays 9:00", Briefcase],
  ["0 9 * * 1", "Mondays 9:00", CalendarDays],
];

/** The fields the editor changes; run results arriving meanwhile don't make it dirty. */
const editable = (t: Partial<ScheduledTask>) => [t.name ?? "", t.enabled !== false, t.cron, t.agentId, t.cwd, t.prompt, t.model ?? "", t.mode ?? "", t.effort ?? "", !!t.worktree];

function when(ts: number | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Scheduled prompts: each run starts a new session. */
export function Tasks() {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const connected = useStore((s) => s.connected);
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [sel, setSel] = useState<string>("+");

  useEffect(() => {
    if (!connected) return;
    void rpc.call("tasks.list").then((l) => {
      setTasks(l);
      setSel((cur) => (cur === "+" && l[0] ? l[0].id : cur));
    }, () => undefined);
    return rpc.on((event, data: any) => {
      if (event === "tasks.changed") setTasks(data as ScheduledTask[]);
    });
  }, [connected]);

  const blank: Draft = { cron: "0 9 * * *", agentId: settings?.defaultAgentId ?? agents[0]?.id ?? "claude", cwd: settings?.recentCwds[0] ?? settings?.defaultCwd ?? "", prompt: "", enabled: true };
  const current = tasks.find((t) => t.id === sel);

  return (
    <div className="settings tasks">
      <div className="settings-nav">
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        {tasks.map((t) => (
          <button key={t.id} className={`snav ${sel === t.id ? "on" : ""} ${t.enabled ? "" : "off"}`} onClick={() => setSel(t.id)} title={t.cron}>
            <AgentMark agent={agents.find((a) => a.id === t.agentId)} id={t.agentId} size={18} />
            <span>{t.name || t.prompt}</span>
          </button>
        ))}
        <button className={`snav ${sel === "+" ? "on" : ""}`} onClick={() => setSel("+")} title="New task">
          <Plus size={16} />
        </button>
      </div>
      <div className="settings-body">
        <TaskEditor key={current?.id ?? "+"} task={current} blank={blank} onSaved={(t) => setSel(t.id)} onDeleted={() => setSel("+")} />
      </div>
    </div>
  );
}

function TaskEditor({ task, blank, onSaved, onDeleted }: { task?: ScheduledTask; blank: Draft; onSaved: (t: ScheduledTask) => void; onDeleted: () => void }) {
  const agents = useStore((s) => s.agents);
  const [d, setD] = useState<Draft>(task ?? blank);
  const [preview, setPreview] = useState<number | undefined>(task?.nextRun);
  const dirty = !task || JSON.stringify(editable(task)) !== JSON.stringify(editable(d));
  const set = (p: Partial<Draft>) => setD({ ...d, ...p });

  useEffect(() => setPreview(task?.nextRun), [task?.nextRun]);

  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    // A second click while the first save is in flight would create a second task.
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    try {
      const t = await act(rpc.call("tasks.save", d));
      if (t) {
        setD(t);
        onSaved(t);
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="panel">
      <div className="panel-hero">
        <CalendarClock size={28} strokeWidth={1.4} />
      </div>
      <Field icon={Tag} label="Name">
        <input value={d.name ?? ""} onChange={(e) => set({ name: e.target.value })} spellCheck={false} />
      </Field>
      <Field icon={Bot} label="Agent">
        <div className="task-agents">
          {agents
            .filter((a) => a.enabled || a.id === d.agentId)
            .map((a) => (
              <button key={a.id} className={`agent-pick ${a.id === d.agentId ? "on" : ""}`} title={a.name} aria-label={a.name} onClick={() => set({ agentId: a.id })}>
                <AgentMark agent={a} size={20} />
              </button>
            ))}
        </div>
      </Field>
      <Field icon={FolderOpen} label="Folder">
        <input value={d.cwd} onChange={(e) => set({ cwd: e.target.value })} spellCheck={false} />
      </Field>
      <Field icon={Clock} label="Schedule (cron)">
        <div className="task-cron">
          <input className="mono" value={d.cron} onChange={(e) => set({ cron: e.target.value })} spellCheck={false} aria-label="Cron" />
          <div className="seg">
            {PRESETS.map(([c, label, Icon]) => (
              <button key={c} className={d.cron === c ? "on" : ""} title={label} aria-label={label} onClick={() => set({ cron: c })}>
                <Icon size={14} />
              </button>
            ))}
          </div>
          <span className="task-next" title="Next run">
            {preview && !dirty ? when(preview) : ""}
          </span>
        </div>
      </Field>
      <Field icon={MessageSquareText} label="Prompt">
        <textarea className="task-prompt" value={d.prompt} rows={6} onChange={(e) => set({ prompt: e.target.value })} />
      </Field>
      <Field icon={Sparkles} label="Model">
        <input value={d.model ?? ""} onChange={(e) => set({ model: e.target.value })} spellCheck={false} />
      </Field>
      <Field icon={GitBranchPlus} label="Own worktree per run">
        <Toggle on={!!d.worktree} onChange={(v) => set({ worktree: v })} label="Worktree" />
      </Field>
      <Field icon={Power} label="Enabled">
        <Toggle on={d.enabled !== false} onChange={(v) => set({ enabled: v })} label="Enabled" />
      </Field>
      <div className="task-actions">
        {task?.lastSessionId && (
          <button className="chip" title={`${when(task.lastRun)}${task.lastError ? ` · ${task.lastError}` : ""}`} onClick={() => void openSession(task.lastSessionId!)}>
            <Clock size={13} />
            <span>{when(task.lastRun)}</span>
          </button>
        )}
        {task?.lastError && !task.lastSessionId && <span className="notice error">{task.lastError}</span>}
        <div className="grow" />
        {task && <IconButton icon={Trash2} label="Delete" onClick={async () => (await act(rpc.call("tasks.delete", { id: task.id }).then(() => true))) && onDeleted()} />}
        {task && (
          <IconButton
            icon={Play}
            label="Run now"
            onClick={async () => {
              const s = await act(rpc.call("tasks.run", { id: task.id }));
              if (s) void openSession(s.id);
            }}
          />
        )}
        <button className="send" aria-label="Save" title="Save" disabled={busy || !dirty || !d.prompt.trim() || !d.cron.trim()} onClick={() => void save()}>
          <Check size={15} />
        </button>
      </div>
    </div>
  );
}
