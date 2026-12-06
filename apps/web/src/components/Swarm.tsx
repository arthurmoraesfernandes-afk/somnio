import { ArrowUp, ArrowUpRight, Boxes, Gauge, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleSlash, FlaskConical, Layers, ListChecks, Loader2, PanelRightOpen, Plus, RotateCcw, Route, ScanSearch, Square, Sparkles, Telescope, Trash2, Wand2, X } from "lucide-react";
import { useEffect, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import type { AgentProfile, AppSettings, ChoiceOption, SeatChoice, SwarmPattern, SwarmRecipe, SwarmRun, SwarmSettings, SwarmTask } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, openSession, useStore } from "../store";
import { duration } from "./Subagents";
import { Markdown } from "./Transcript";
import { AgentMark, IconButton, relTime } from "./ui";
import { AgentSelect, Choice, Field, ModelSelect, NumberChoice, TextButton } from "./SettingsKit";

// ---------------------------------------------------------------------------
// Runs, as the server reports them (one small store shared by the branch and the pane)
// ---------------------------------------------------------------------------

let runs: Record<string, SwarmRun> = {};
let recipesCache: SwarmRecipe[] | null = null;
const subs = new Set<() => void>();
const loaded = new Set<string>();
const emit = () => subs.forEach((f) => f());
const put = (r: SwarmRun) => {
  runs = { ...runs, [r.id]: r };
  emit();
};

rpc.on((event, data: unknown) => {
  if (event === "swarm.run") put(data as SwarmRun);
  if (event === "settings.changed") {
    recipesCache = null;
    emit();
  }
});
rpc.onStatus((connected) => {
  if (!connected) return;
  // Reconnected: what changed meanwhile is fetched again.
  for (const id of loaded) void load(id);
});

async function load(sessionId: string): Promise<void> {
  loaded.add(sessionId);
  const list = await rpc.call("swarm.list", { sessionId: sessionId || undefined }).catch(() => [] as SwarmRun[]);
  runs = { ...runs };
  for (const r of list) runs[r.id] = r;
  emit();
}

function useRecipes(): SwarmRecipe[] {
  const [, force] = useState(0);
  const settings = useStore((s) => s.settings);
  useEffect(() => {
    let live = true;
    rpc.call("swarm.recipes").then((r) => {
      recipesCache = r;
      if (live) force((n) => n + 1);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [settings?.swarm]);
  return recipesCache ?? [];
}

/** A session's swarm runs ("" = runs started from nowhere), newest first. */
export function useSwarmRuns(sessionId: string): SwarmRun[] {
  const connected = useStore((s) => s.connected);
  useEffect(() => {
    if (connected) void load(sessionId);
  }, [sessionId, connected]);
  const all = useSyncExternalStore(
    (f) => (subs.add(f), () => void subs.delete(f)),
    () => runs,
  );
  return useMemo(() => Object.values(all).filter((r) => (r.sessionId ?? "") === sessionId).sort((a, b) => b.createdAt - a.createdAt), [all, sessionId]);
}

const LIVE = new Set<SwarmRun["state"]>(["planning", "running", "synthesizing"]);
export const swarmLive = (r: SwarmRun) => LIVE.has(r.state);

const PATTERN_ICON: Record<SwarmPattern, typeof Boxes> = { research: Telescope, sweep: ScanSearch, map: ListChecks };
const RECIPE_ICON: Record<string, typeof Boxes> = { research: Telescope, "deep-research": FlaskConical, sweep: ScanSearch, map: ListChecks };
const recipeIcon = (r: Pick<SwarmRecipe, "id" | "pattern">) => RECIPE_ICON[r.id] ?? PATTERN_ICON[r.pattern] ?? Boxes;

function RunState({ r, size = 13 }: { r: Pick<SwarmRun, "state">; size?: number }) {
  if (r.state === "done") return <CircleCheck size={size} className="sa-st s-done" aria-label={r.state} />;
  if (r.state === "error") return <CircleAlert size={size} className="sa-st s-error" aria-label={r.state} />;
  if (r.state === "stopped") return <CircleSlash size={size} className="sa-st" aria-label={r.state} />;
  return <Loader2 size={size} className="sa-st spin s-running" aria-label={r.state} />;
}

function TaskState({ t, size = 12 }: { t: SwarmTask; size?: number }) {
  if (t.state === "running" && t.awaiting) return <CircleDot size={size} className="sa-st s-awaiting" aria-label="awaiting" />;
  if (t.state === "running") return <Loader2 size={size} className="sa-st spin s-running" aria-label={t.state} />;
  if (t.state === "done") return <CircleCheck size={size} className="sa-st s-done" aria-label={t.state} />;
  if (t.state === "error") return <CircleAlert size={size} className="sa-st s-error" aria-label={t.state} />;
  if (t.state === "stopped") return <CircleSlash size={size} className="sa-st" aria-label={t.state} />;
  return <CircleDashed size={size} className="sa-st" aria-label={t.state} />;
}

/** Done workers out of all, as a thin bar. */
function Progress({ r }: { r: SwarmRun }) {
  const done = r.tasks.filter((t) => t.state === "done" || t.state === "error").length;
  const total = r.tasks.length;
  const pct = total ? (done / total) * 100 : 0;
  return (
    <span className="sw-progress" title={`${done}/${total}`} aria-label={`${done}/${total}`}>
      <span className="sa-ctx-bar">
        <span style={{ width: `${Math.max(total ? 3 : 0, pct)}%` }} />
      </span>
      <span className="sa-ctx-n">
        {done}/{total}
      </span>
    </span>
  );
}

function useTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return on ? now : Date.now();
}

// ---------------------------------------------------------------------------
// Starting a run
// ---------------------------------------------------------------------------

/** Task text, a recipe, start. */
function StartForm({ sessionId, compact, onStarted }: { sessionId: string; compact?: boolean; onStarted?: (r: SwarmRun) => void }) {
  const recipes = useRecipes().filter((r) => !r.off);
  const [task, setTask] = useState("");
  const [recipe, setRecipe] = useState("research");
  const [busy, setBusy] = useState(false);
  const start = async () => {
    if (!task.trim() || busy) return;
    setBusy(true);
    const r = await act(rpc.call("swarm.start", { task: task.trim(), recipe, sessionId: sessionId || undefined }));
    setBusy(false);
    if (r) {
      put(r);
      setTask("");
      onStarted?.(r);
    }
  };
  return (
    <div className={`sw-start ${compact ? "compact" : ""}`}>
      <textarea
        value={task}
        rows={compact ? 2 : 3}
        placeholder="…"
        aria-label="Swarm task"
        spellCheck={false}
        onChange={(e) => setTask(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void start();
          }
        }}
      />
      <div className="sw-start-row">
        <div className="seg text wrap">
          {recipes.map((r) => (
            <button key={r.id} type="button" className={recipe === r.id ? "on" : ""} title={r.description} onClick={() => setRecipe(r.id)}>
              {r.name}
            </button>
          ))}
        </div>
        <div className="grow" />
        <button className="send" type="button" aria-label="Start swarm" title="Start swarm" disabled={!task.trim() || busy} onClick={() => void start()}>
          {busy ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} />}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The branch in the subagents button's popover
// ---------------------------------------------------------------------------

/** The session's swarms in the subagents/council/swarm popover: recent runs and a quick start. */
export function SwarmBranch({ id, paneOpen, onPane }: { id: string; paneOpen: boolean; onPane: () => void }) {
  const list = useSwarmRuns(id);
  const live = list.filter(swarmLive).length;
  const recipes = useRecipes();
  return (
    <div className="subagents sw-branch" role="list">
      <div className="sa-pop-head">
        <Boxes size={13} />
        <span className="sa-count">{live ? `${live}/${list.length}` : list.length}</span>
        <span className="grow" />
        <IconButton icon={PanelRightOpen} label="Side pane" size={14} active={paneOpen} onClick={onPane} />
      </div>
      <StartForm sessionId={id} compact />
      {list.slice(0, 8).map((r) => {
        const rec = recipes.find((x) => x.id === r.recipe) ?? { id: r.recipe, pattern: r.pattern };
        const Icon = recipeIcon(rec);
        return (
          <button key={r.id} role="listitem" className="sub-row" title={r.task} onClick={onPane}>
            <span className="sb-mark">
              <Icon size={14} />
            </span>
            <span className="sub-text">
              <span className="sub-line">
                <RunState r={r} size={12} />
                <span className={`sub-title ${swarmLive(r) ? "busy" : ""}`}>{r.task.split("\n")[0]}</span>
              </span>
              <span className="sa-meta">
                <Progress r={r} />
                {r.rounds > 1 && (
                  <span className="sa-chip" title={`${r.round}/${r.rounds}`}>
                    <RotateCcw size={11} />
                    {r.round}/{r.rounds}
                  </span>
                )}
                <span className="sa-chip">{relTime(r.updatedAt)}</span>
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Whether the swarm branch has something to show for this session (runs), for the button's visibility. */
export function useHasSwarm(id: string): boolean {
  return useSwarmRuns(id).length > 0;
}

// ---------------------------------------------------------------------------
// The side pane
// ---------------------------------------------------------------------------

function SeatLine({ icon: Icon, agentId, model, state, seatId, label }: { icon: typeof Boxes; agentId: string; model?: string; state: string; seatId?: string; label: string }) {
  const agents = useStore((s) => s.agents);
  return (
    <div className="sw-seat" title={label}>
      <Icon size={12} aria-label={label} />
      <AgentMark agent={agents.find((a) => a.id === agentId)} id={agentId} size={13} />
      {model && <span className="sa-model">{model}</span>}
      <span className="grow" />
      {state === "running" ? <Loader2 size={12} className="spin s-running" /> : state === "error" ? <CircleAlert size={12} className="s-error" /> : <CircleCheck size={12} className="s-done" />}
      {seatId && <IconButton icon={ArrowUpRight} label="Open" size={12} onClick={() => void openSession(seatId)} />}
    </div>
  );
}

function RunCard({ r, recipes, now }: { r: SwarmRun; recipes: SwarmRecipe[]; now: number }) {
  const agents = useStore((s) => s.agents);
  const [open, setOpen] = useState(swarmLive(r));
  const waiting = r.tasks.filter((t) => t.awaiting).length;
  const [showTasks, setShowTasks] = useState(false);
  // A worker waiting on a prompt is shown at once, so it can be opened and answered.
  useEffect(() => {
    if (waiting) {
      setOpen(true);
      setShowTasks(true);
    }
  }, [waiting]);
  const rec = recipes.find((x) => x.id === r.recipe);
  const Icon = recipeIcon(rec ?? { id: r.recipe, pattern: r.pattern });
  const live = swarmLive(r);
  return (
    <article className={`sa-card sw-card ${open ? "open" : ""}`}>
      <div className="sa-card-head" role="button" tabIndex={0} aria-expanded={open} onClick={() => setOpen(!open)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setOpen(!open))}>
        <RunState r={r} />
        <Icon size={13} aria-label={rec?.name ?? r.recipe} />
        <span className="sa-card-title" title={r.task}>
          {r.task.split("\n")[0]}
        </span>
        <span className="sa-card-time" title={new Date(r.updatedAt).toLocaleString()}>
          {live ? duration(now - r.createdAt) : relTime(r.updatedAt)}
        </span>
        {live && (
          <IconButton
            icon={Square}
            label="Stop"
            size={12}
            onClick={(e) => {
              e.stopPropagation();
              void act(rpc.call("swarm.stop", { id: r.id }).then(put));
            }}
          />
        )}
      </div>
      <div className="sa-card-foot">
        <Progress r={r} />
        {waiting > 0 && (
          <span className="sa-chip s-awaiting" title={`${waiting}`}>
            <CircleDot size={11} />
            {waiting}
          </span>
        )}
        {r.rounds > 1 && (
          <span className="sa-chip" title={`${r.round}/${r.rounds}`}>
            <RotateCcw size={11} />
            {r.round}/{r.rounds}
          </span>
        )}
        <span className="sw-marks">
          {[...new Set(r.tasks.map((t) => t.agentId))].map((a) => (
            <AgentMark key={a} agent={agents.find((x) => x.id === a)} id={a} size={12} />
          ))}
        </span>
      </div>
      {open && (
        <div className="sa-detail">
          <pre className="sa-task">{r.task}</pre>
          {r.planner && <SeatLine icon={Route} label="Planner" {...r.planner} />}
          <button className="sa-group-head" aria-expanded={showTasks} onClick={() => setShowTasks(!showTasks)}>
            <Layers size={12} />
            <span>{r.tasks.length}</span>
            {showTasks ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          {showTasks && (
            <ul className="sw-tasks">
              {r.tasks.map((t) => (
                <li key={t.id} className={`t-${t.state}`} title={t.error ?? t.item ?? ""}>
                  <TaskState t={t} />
                  <AgentMark agent={agents.find((a) => a.id === t.agentId)} id={t.agentId} size={12} />
                  {t.model && <span className="sa-model">{t.model}</span>}
                  <span className="sw-item">{t.item ?? ""}</span>
                  {t.startedAt && <span className="sa-chip">{duration((t.endedAt ?? now) - t.startedAt)}</span>}
                  {t.seatId && <IconButton icon={ArrowUpRight} label="Open" size={12} onClick={() => void openSession(t.seatId!)} />}
                </li>
              ))}
            </ul>
          )}
          {r.synth && <SeatLine icon={Sparkles} label="Synthesizer" {...r.synth} />}
          {r.error && <p className="sw-error">{r.error}</p>}
          {r.result && (
            <div className="sw-result">
              <Markdown text={r.result} />
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/** The session's swarms in detail, beside the transcript. */
export function SwarmPane({ id, onClose }: { id: string; onClose: () => void }) {
  const list = useSwarmRuns(id);
  const recipes = useRecipes();
  const now = useTick(list.some(swarmLive));
  return (
    <aside className="file-view sa-pane sw-pane" aria-label="Swarm">
      <header className="file-head">
        <Boxes size={14} />
        <span className="sa-count">{list.length}</span>
        <div className="grow" />
        <IconButton icon={X} label="Close" size={14} onClick={onClose} />
      </header>
      <div className="sa-body">
        <StartForm sessionId={id} />
        {list.map((r) => (
          <RunCard key={r.id} r={r} recipes={recipes} now={now} />
        ))}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** An agent and its model, both picked from lists. */
function SeatRow({ seat, onChange, onRemove }: { seat: SeatChoice; agents?: AgentProfile[]; onChange: (s: SeatChoice) => void; onRemove?: () => void }) {
  return (
    <div className="sw-seat-row">
      <AgentSelect value={seat.agentId} onChange={(id) => id && onChange({ agentId: id })} />
      <ModelSelect agentId={seat.agentId} value={seat.model} onChange={(model) => onChange({ ...seat, model })} />
      {onRemove && (
        <TextButton onClick={onRemove} danger>
          Remove
        </TextButton>
      )}
    </div>
  );
}

const PATTERN_LABEL: Record<SwarmPattern, string> = { research: "Research", sweep: "Sweep", map: "Map" };

const CONCURRENCY = [2, 4, 8, 16];
const MAX_TASKS = [6, 12, 24, 48];
const PATTERNS: SwarmPattern[] = ["research", "sweep", "map"];

function RecipeEditor({ r, onSave, onReset, onDelete }: { r: SwarmRecipe; onSave: (r: SwarmRecipe) => void; onReset?: () => void; onDelete?: () => void }) {
  const [open, setOpen] = useState(false);
  const text = (k: "name" | "description" | "worker" | "synth", rows?: number) =>
    rows ? (
      <textarea key={`${k}:${r[k] ?? ""}`} defaultValue={r[k] ?? ""} rows={rows} aria-label={k} title={k} spellCheck={false} placeholder={k === "synth" ? "—" : k} onBlur={(e) => e.target.value !== (r[k] ?? "") && onSave({ ...r, [k]: e.target.value })} />
    ) : (
      <input key={`${k}:${r[k] ?? ""}`} defaultValue={r[k] ?? ""} aria-label={k} title={k} placeholder={k} spellCheck={false} onBlur={(e) => e.target.value !== (r[k] ?? "") && onSave({ ...r, [k]: e.target.value })} />
    );
  return (
    <article className={`sa-card sw-recipe ${r.off ? "off" : ""}`}>
      <div className="sa-card-head" role="button" tabIndex={0} aria-expanded={open} onClick={() => setOpen(!open)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setOpen(!open))}>
        <span className="sa-card-title" title={r.description}>
          {r.name}
        </span>
        <span onClick={(e) => e.stopPropagation()}>
          <button type="button" role="switch" aria-checked={!r.off} aria-label="On" title="On" className={`toggle ${r.off ? "" : "on"}`} onClick={() => onSave({ ...r, off: !r.off })} />
        </span>
      </div>
      {open && (
        <div className="sw-recipe-body">
          {text("name")}
          {text("description")}
          <div className="sw-recipe-row">
            <Choice value={r.pattern} options={PATTERNS.map((p) => ({ id: p, label: PATTERN_LABEL[p] }))} onChange={(p) => p && onSave({ ...r, pattern: p as SwarmPattern })} label="Pattern" />
            <Choice value={r.plan ? "plan" : "fixed"} options={[{ id: "plan", label: "Planner splits the task" }, { id: "fixed", label: "Fixed items" }]} onChange={(v) => onSave({ ...r, plan: v === "plan" })} label="Planner" />
            <Choice value={String(r.rounds ?? 1)} options={[1, 2, 3].map((n) => ({ id: String(n), label: `${n} round${n > 1 ? "s" : ""}` }))} onChange={(v) => onSave({ ...r, rounds: Number(v ?? 1) })} label="Rounds" />
            <div className="grow" />
            {onReset && <TextButton onClick={onReset}>Reset</TextButton>}
            {onDelete && (
              <TextButton onClick={onDelete} danger>
                Delete
              </TextButton>
            )}
          </div>
          <label className="sw-label">
            <span className="sw-label-name" title="Placeholders: {task} {item} {angle}">
              Worker prompt
            </span>
            {text("worker", 6)}
          </label>
          <label className="sw-label">
            <span className="sw-label-name" title="Placeholders: {task} {answers} {count}">
              Synthesizer prompt
            </span>
            {text("synth", 6)}
          </label>
        </div>
      )}
    </article>
  );
}

/** Settings > Swarm: on/off, the worker pool, synthesizer and planner, limits, recipes. */
export function SwarmSettingsPanel({ settings }: { settings: AppSettings }) {
  const agents = useStore((s) => s.agents);
  const enabled = agents.filter((a) => a.enabled);
  const sw: SwarmSettings = settings.swarm ?? {};
  const recipes = useRecipes();
  const save = (p: Partial<SwarmSettings>) => act(rpc.call("settings.save", { swarm: { ...sw, ...p } }));
  const workers = sw.workers ?? [];
  const first = enabled[0]?.id ?? "claude";
  const saveRecipe = (r: SwarmRecipe) => {
    const { builtin: _b, ...rest } = r;
    const others = (sw.recipes ?? []).filter((x) => x.id !== r.id);
    void save({ recipes: [...others, rest] });
  };
  return (
    <div className="panel sw-settings">
      <Field label="Swarm" hint="Runs many cheap workers in parallel on parts of one task, then merges their answers. Agents can call it as a tool.">
        <button type="button" role="switch" aria-checked={sw.enabled !== false} aria-label="Swarm" title="Swarm" className={`toggle ${sw.enabled !== false ? "on" : ""}`} onClick={() => void save({ enabled: sw.enabled === false })} />
      </Field>
      <Field label="Workers" hint="The agents and models workers run on. Several rows spread the work across them.">
        <div className="sw-seats">
          {workers.map((w, i) => (
            <SeatRow key={i} seat={w} agents={agents} onChange={(s) => void save({ workers: workers.map((x, j) => (j === i ? s : x)) })} onRemove={() => void save({ workers: workers.filter((_, j) => j !== i) })} />
          ))}
          <TextButton onClick={() => void save({ workers: [...workers, { agentId: first }] })}>+ Add worker</TextButton>
        </div>
      </Field>
      <Field label="Synthesizer" hint="Merges the workers' answers into one. Left unset, the session's own agent does it.">
        <div className="sw-seats">
          {sw.synth ? <SeatRow seat={sw.synth} agents={agents} onChange={(s) => void save({ synth: s })} onRemove={() => void save({ synth: undefined })} /> : <TextButton onClick={() => void save({ synth: { agentId: first } })}>+ Choose synthesizer</TextButton>}
        </div>
      </Field>
      <Field label="Planner" hint="Splits the task into items for the workers. Left unset, the session's own agent does it.">
        <div className="sw-seats">
          {sw.planner ? <SeatRow seat={sw.planner} agents={agents} onChange={(s) => void save({ planner: s })} onRemove={() => void save({ planner: undefined })} /> : <TextButton onClick={() => void save({ planner: { agentId: first } })}>+ Choose planner</TextButton>}
        </div>
      </Field>
      <Field label="Workers at once" hint="How many workers run at the same time.">
        <NumberChoice value={sw.concurrency ?? 4} values={CONCURRENCY} onChange={(n) => n && void save({ concurrency: n })} label="Workers at once" />
      </Field>
      <Field label="Tasks per run" hint="The most items one swarm run splits into.">
        <NumberChoice value={sw.maxTasks ?? 12} values={MAX_TASKS} onChange={(n) => n && void save({ maxTasks: n })} label="Tasks per run" />
      </Field>
      <Field label="Instructions for every worker" hint="Extra instructions added to every worker's prompt.">
        <textarea key={sw.instructions ?? ""} defaultValue={sw.instructions ?? ""} rows={3} placeholder="—" spellCheck={false} onBlur={(e) => e.target.value !== (sw.instructions ?? "") && void save({ instructions: e.target.value || undefined })} />
      </Field>
      <div className="sw-recipes">
        {recipes.map((r) => (
          <RecipeEditor
            key={r.id}
            r={r}
            onSave={saveRecipe}
            onReset={r.builtin && sw.recipes?.some((x) => x.id === r.id) ? () => void save({ recipes: (sw.recipes ?? []).filter((x) => x.id !== r.id) }) : undefined}
            onDelete={r.builtin ? undefined : () => void save({ recipes: (sw.recipes ?? []).filter((x) => x.id !== r.id) })}
          />
        ))}
        <TextButton
          onClick={() => saveRecipe({ id: `custom-${Date.now().toString(36)}`, name: "Recipe", description: "", pattern: "map", plan: true, worker: "{task}\n\nYour item: {item}", synth: "{task}\n\n{answers}" })}
        >
          + Add recipe
        </TextButton>
      </div>
    </div>
  );
}
