import { ArrowUp, PanelLeftOpen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  PROMPT_FAMILIES,
  PROMPT_FEATURES,
  PROMPT_KINDS,
  PROMPT_OS,
  PROMPT_ROLES,
  harnessFamily,
  promptArea,
  type AgentProfile,
  type ChoiceOption,
  type PromptAgentChange,
  type PromptAgentTurn,
  type PromptArea,
  type PromptCondition,
  type PromptPreview,
  type PromptSection,
  type PromptSectionView,
} from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, toggleSidebar, useStore } from "../store";
import type { Shape } from "../settingsSchema";
import { AgentFiles } from "./AgentFiles";
import { HarnessPrompts } from "./HarnessPrompts";
import { JsonForm } from "./JsonForm";
import { IconButton, Popover } from "./ui";

type Family = (typeof PROMPT_FAMILIES)[number];
const FAMILY_NAME: Record<Family, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", other: "Other CLIs" };
const AREAS: { id: PromptArea; label: string }[] = [
  { id: "base", label: "Base prompt" },
  { id: "native", label: "Native tools" },
  { id: "somnio", label: "Somnio tools" },
  { id: "misc", label: "Misc" },
];
/** Misc entries that are not sections: the agent's own prompt layer, and its files. */
const AGENT_LAYER = "@agent";
const FILES = "@files";
const PREVIEW = "@preview";

const enumList = (e: readonly string[]): Shape => ({ d: [], items: { d: e[0] ?? "", e: [...e] } });
/** The keys a section's condition knows, for the conditions form. */
const WHEN: Shape = {
  d: {},
  k: {
    family: enumList(PROMPT_FAMILIES),
    agent: { d: [], items: { d: "" } },
    model: { d: "" },
    notModel: { d: "" },
    kind: enumList(PROMPT_KINDS),
    role: enumList(PROMPT_ROLES),
    features: enumList(PROMPT_FEATURES),
    without: enumList(PROMPT_FEATURES),
    delivery: enumList(["replace", "append"]),
    os: enumList(PROMPT_OS),
  },
};

/** Which sessions the editor is looking at; new sections and agent edits default to it. */
type Scope =
  | { kind: "all" }
  | { kind: "top" }
  | { kind: "nested" }
  | { kind: "vendor"; family: Family }
  | { kind: "agent"; agentId: string }
  | { kind: "model"; agentId: string; model: string };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const famOf = (a: AgentProfile | undefined): Family => (a ? harnessFamily(a) : "other");

function scopeWhen(s: Scope, agents: AgentProfile[]): PromptCondition | undefined {
  switch (s.kind) {
    case "all":
      return undefined;
    case "top":
      return { kind: ["top"] };
    case "nested":
      return { kind: ["nested"] };
    case "vendor":
      return { family: [s.family] };
    case "agent":
      return { agent: [s.agentId] };
    case "model":
      return s.model ? { family: [famOf(agents.find((a) => a.id === s.agentId))], model: `^${esc(s.model)}$` } : { agent: [s.agentId] };
  }
}

function scopeLabel(s: Scope, agents: AgentProfile[]): string {
  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  switch (s.kind) {
    case "all":
      return "every session";
    case "top":
      return "top sessions";
    case "nested":
      return "sub-sessions";
    case "vendor":
      return FAMILY_NAME[s.family];
    case "agent":
      return name(s.agentId);
    case "model":
      return s.model ? `the model ${s.model}` : name(s.agentId);
  }
}

const re = (src: string) => {
  try {
    return new RegExp(src, "i");
  } catch {
    return null;
  }
};

/** Whether a section can load for the scope on screen (its condition doesn't rule the scope out). */
function applies(sec: PromptSection, s: Scope, agents: AgentProfile[]): boolean {
  const w = sec.when ?? {};
  const fam = (id: string) => famOf(agents.find((a) => a.id === id));
  const forAgent = (id: string) => (!w.agent || w.agent.includes(id)) && (!w.family || w.family.includes(fam(id)));
  switch (s.kind) {
    case "all":
      return true;
    case "top":
      return !w.kind || w.kind.includes("top");
    case "nested":
      return !w.kind || w.kind.includes("nested");
    case "vendor":
      return (!w.family || w.family.includes(s.family)) && (!w.agent || w.agent.some((id) => fam(id) === s.family));
    case "agent":
      return forAgent(s.agentId);
    case "model": {
      if (!forAgent(s.agentId) || !s.model) return forAgent(s.agentId);
      const m = w.model ? re(w.model) : null;
      const n = w.notModel ? re(w.notModel) : null;
      return (!m || m.test(s.model)) && (!n || !n.test(s.model));
    }
  }
}

/** One exact model id ("^gpt-6-luna$") reads as itself; any other pattern as "some models". */
function modelText(src: string): string {
  const m = /^\^((?:[^\\^$.*+?()[\]{}|]|\\.)+)\$$/.exec(src);
  return m ? m[1]!.replace(/\\(.)/g, "$1") : "some models";
}

/** A section's condition in a few words, for the list and the editor. */
function whenText(w: PromptCondition | undefined, agents: AgentProfile[]): string {
  if (!w) return "";
  const parts: string[] = [];
  if (w.family) parts.push(w.family.map((f) => FAMILY_NAME[f]).join(", "));
  if (w.agent) parts.push(w.agent.map((id) => agents.find((a) => a.id === id)?.name ?? id).join(", "));
  if (w.model) parts.push(modelText(w.model));
  if (w.notModel) parts.push(`not ${modelText(w.notModel)}`);
  if (w.kind) parts.push(w.kind.map((k) => (k === "top" ? "Top sessions" : k === "nested" ? "Sub-sessions" : "Side chats")).join(", "));
  if (w.role) parts.push(w.role.map((r) => (r === "none" ? "Not a seat" : r[0]!.toUpperCase() + r.slice(1))).join(", "));
  if (w.os) parts.push(w.os.join(", "));
  return parts.join(" · ");
}

/** Suggestions under the agent box: what fits the area and the section on screen. */
function hints(area: PromptArea, focus: PromptSection | undefined, label: string): string[] {
  if (focus) return [`Make "${focus.title}" shorter`, `Rewrite "${focus.title}" in plainer words`, `Add an example to "${focus.title}"`];
  switch (area) {
    case "base":
      return [`Add a rule for ${label}: keep answers short`, `Tell ${label} to ask before deleting files`, "Make the whole base prompt more concise"];
    case "native":
      return ["Prefer ripgrep over grep", "Never run git push without asking", "Run tests after every change"];
    case "somnio":
      return ["Use the browser tools only when asked", "Publish artifacts for any chart", "Use sub-sessions for long research"];
    case "misc":
      return ["Make side chats answer in one paragraph", "Make reviewers flag only real bugs", "Add a reminder to keep commits small"];
  }
}

const plain = (s: PromptSection): PromptSection => {
  const out: PromptSection = { id: s.id, title: s.title, body: s.body, order: s.order };
  if (s.when && Object.keys(s.when).length) out.when = s.when;
  if (s.off) out.off = true;
  return out;
};
const key = (list: PromptSection[]) => JSON.stringify(list.map(plain));
const sorted = <T extends PromptSection>(list: T[]) => [...list].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
const ID_PREFIX: Record<PromptArea, string> = { base: "custom-", native: "tools.custom-", somnio: "somnio.custom-", misc: "misc.custom-" };

/** Unsaved edits and the agent conversation outlive the view. */
let keptDraft: PromptSection[] | null = null;
let keptTurns: Turn[] = [];
/**
 * The agent request in flight lives outside the page: leaving and coming back while it runs keeps
 * it busy, and its answer lands in whichever page is open (or waits for the next one).
 */
let agentBusy = false;
let agentResult: { turn: Turn; changes: PromptAgentChange[] } | null = null;
let agentWake: (() => void) | null = null;

interface Turn extends PromptAgentTurn {
  /** The draft before this answer's edits, while they can still be undone. */
  undo?: PromptSection[];
  error?: boolean;
}

/**
 * The system prompt editor. Somnio's prompt is built from sections that load per session by
 * condition; the editor groups them into base prompt, native tools, Somnio tools and misc, and
 * shows those that apply to the scope picked at the top (every session, top or sub-sessions, a
 * vendor, an agent or a model). Edits are made by asking the system prompt agent, or by hand.
 */
export function Harness() {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const defaultAgent = settings?.defaultAgentId ?? agents[0]?.id ?? "claude";
  const [views, setViews] = useState<PromptSectionView[]>([]);
  const [draft, setDraft] = useState<PromptSection[]>([]);
  const [area, setArea] = useState<PromptArea>("base");
  const [sel, setSel] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>({ kind: "all" });
  const [models, setModels] = useState<ChoiceOption[]>([]);
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  const [whenOpen, setWhenOpen] = useState(false);
  const whenRef = useRef<HTMLButtonElement>(null);
  const [ask, setAsk] = useState("");
  const [busy, setBusy] = useState(agentBusy || !!agentResult);
  const [wake, setWake] = useState(0);
  const [turns, setTurnsState] = useState<Turn[]>(keptTurns);
  const setTurns = (fn: (t: Turn[]) => Turn[]) => setTurnsState((t) => (keptTurns = fn(t)));
  const turnsRef = useRef<HTMLDivElement>(null);
  const askRef = useRef<HTMLTextAreaElement>(null);

  const load = (list: PromptSectionView[], keep = false) => {
    setViews(list);
    setDraft(keep && keptDraft ? keptDraft : list.map(plain));
  };
  useEffect(() => {
    void act(rpc.call("prompt.get")).then((l) => l && load(l, true));
  }, []);
  useEffect(() => {
    // Not before the saved list arrived: the first render's empty list would drop what was kept.
    if (!views.length) return;
    keptDraft = key(draft) !== key(views) ? draft : null;
  }, [draft, views]);

  const dirty = key(draft) !== key(views);
  const byId = useMemo(() => new Map(views.map((v) => [v.id, v])), [views]);
  const label = scopeLabel(scope, agents);
  const when = scopeWhen(scope, agents);
  // The open section stays listed even after its condition is edited out of the scope.
  const items = useMemo(() => sorted(draft.filter((s) => promptArea(s.id) === area && (s.id === sel || applies(s, scope, agents)))), [draft, area, scope, agents, sel]);
  const cur = sel && sel !== PREVIEW ? draft.find((s) => s.id === sel) : undefined;
  const base = cur ? byId.get(cur.id)?.base : undefined;
  const set = (id: string, patch: Partial<PromptSection>) => setDraft((d) => d.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  const scopeAgent = scope.kind === "agent" || scope.kind === "model" ? scope.agentId : scope.kind === "vendor" ? agents.find((a) => famOf(a) === scope.family)?.id ?? defaultAgent : defaultAgent;
  const [layerAgent, setLayerAgent] = useState<string>(scopeAgent);
  useEffect(() => setLayerAgent(scopeAgent), [scopeAgent]);
  const layer = agents.find((a) => a.id === layerAgent);

  // Another scope: an open section that doesn't load for it closes.
  const scopeKey = JSON.stringify(scope);
  useEffect(() => {
    setSel((s) => {
      const open = s ? draft.find((x) => x.id === s) : undefined;
      return open && !applies(open, scope, agents) ? null : s;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);
  // Nothing open in the area (first visit, another area or scope): open its first section.
  useEffect(() => {
    if (sel === PREVIEW || sel === AGENT_LAYER || sel === FILES) return;
    if (cur && promptArea(cur.id) === area) return;
    setSel(items[0]?.id ?? null);
  }, [items, sel, cur, area]);
  useEffect(() => setWhenOpen(false), [sel]);
  useEffect(() => {
    if (busy) setWhenOpen(false);
  }, [busy]);
  useEffect(() => {
    const fn = () => setWake((n) => n + 1);
    agentWake = fn;
    return () => {
      if (agentWake === fn) agentWake = null;
    };
  }, []);

  // The model list for the model scope comes from the agent's own catalog.
  const modelAgent = scope.kind === "model" ? scope.agentId : null;
  useEffect(() => {
    if (!modelAgent) return;
    let live = true;
    setModels([]);
    void rpc
      .call("agents.models", { id: modelAgent })
      .then((l) => live && setModels(l))
      .catch(() => live && setModels([]));
    return () => {
      live = false;
    };
  }, [modelAgent]);

  // The preview follows edits, a moment after typing stops.
  useEffect(() => {
    if (sel !== PREVIEW) return;
    const t = setTimeout(() => {
      void rpc
        .call("prompt.preview", { agentId: scopeAgent, model: scope.kind === "model" ? scope.model || undefined : undefined, kind: scope.kind === "nested" ? "nested" : "top", sections: draft })
        .then(setPreview)
        .catch(() => setPreview(null));
    }, 250);
    return () => clearTimeout(t);
  }, [sel, scope, scopeAgent, draft]);

  useEffect(() => {
    turnsRef.current?.scrollTo({ top: turnsRef.current.scrollHeight });
  }, [turns, busy]);

  const save = async () => {
    const list = await act(rpc.call("prompt.save", { sections: draft }));
    if (list) load(list);
  };
  const add = () => {
    let n = 1;
    while (draft.some((s) => s.id === `${ID_PREFIX[area]}${n}`)) n++;
    const id = `${ID_PREFIX[area]}${n}`;
    setDraft((d) => [...d, { id, title: "New section", body: "", order: area === "native" ? 55 : area === "somnio" ? 75 : 300, ...(when ? { when } : {}) }]);
    setSel(id);
  };

  const apply = (d: PromptSection[], changes: PromptAgentChange[]): PromptSection[] => {
    let next = [...d];
    for (const c of changes) {
      if (c.remove) next = byId.get(c.id)?.builtin ? next.map((s) => (s.id === c.id ? { ...s, off: true } : s)) : next.filter((s) => s.id !== c.id);
      else if (c.section) next = next.some((s) => s.id === c.id) ? next.map((s) => (s.id === c.id ? c.section! : s)) : [...next, c.section];
    }
    return next;
  };

  const send = async (text = ask) => {
    const request = text.trim();
    if (!request || busy || agentBusy || agentResult) return;
    setAsk("");
    const history = turns.filter((t) => !t.error).map(({ role, text: t }) => ({ role, text: t }));
    setTurns((t) => [...t.map(({ undo: _u, ...rest }) => rest), { role: "user", text: request }]);
    setBusy(true);
    agentBusy = true;
    const before = draft;
    try {
      const r = await rpc.call("prompt.agent", { request, sections: draft, scope: when, scopeLabel: label, area, focus: cur?.id, history });
      agentResult = { changes: r.changes, turn: { role: "agent", text: r.reply, ...(r.changes.length ? { undo: before } : {}) } };
    } catch (e) {
      agentResult = { changes: [], turn: { role: "agent", text: e instanceof Error ? e.message : String(e), error: true } };
    } finally {
      agentBusy = false;
      agentWake?.();
    }
  };

  // The agent's answer lands once the saved sections are loaded (the page may have been reopened).
  useEffect(() => {
    if (!views.length || !agentResult || agentBusy) return;
    const { turn, changes } = agentResult;
    agentResult = null;
    setBusy(false);
    if (changes.length) {
      setDraft((d) => apply(d, changes));
      // Show what changed: the first edited section opens in its own area.
      const first = changes.find((c) => c.section) ?? changes[0]!;
      const firstArea = promptArea(first.id);
      if (first.section && (firstArea !== area || first.id !== sel)) {
        setArea(firstArea);
        if (!applies(first.section, scope, agents)) setScope({ kind: "all" });
        setSel(first.id);
      }
    }
    setTurns((t) => [...t, turn]);
    askRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wake, views.length]);

  const pickScope = (k: Scope["kind"]) => {
    const first = agents.find((a) => a.id === defaultAgent) ?? agents[0];
    if (k === "vendor") setScope({ kind: "vendor", family: famOf(first) });
    else if (k === "agent") setScope({ kind: "agent", agentId: first?.id ?? defaultAgent });
    else if (k === "model") setScope({ kind: "model", agentId: first?.id ?? defaultAgent, model: first?.defaultModel ?? "" });
    else setScope({ kind: k });
  };
  const sectionMode = sel !== AGENT_LAYER && sel !== FILES;
  const modelList = scope.kind === "model" ? (models.some((m) => m.id === scope.model) || !scope.model ? models : [{ id: scope.model, label: scope.model }, ...models]) : [];

  return (
    <div
      className="harness owns-titlebar"
      onKeyDown={(e) => {
        if (sectionMode && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (dirty) void save();
        }
      }}
    >
      <nav className="sp-nav" aria-label="System prompt">
        {!sidebarOpen && (
          <div className="sp-nav-top">
            <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />
          </div>
        )}
        {AREAS.map((a) => (
          <div key={a.id} className="sp-area-block">
            <button
              className={`sp-area ${area === a.id ? "on" : ""}`}
              aria-expanded={area === a.id}
              onClick={() => {
                setArea(a.id);
                setSel(null);
              }}
            >
              {a.label}
            </button>
            {area === a.id && (
              <div className="sp-items">
                {items.map((s) => {
                  const v = byId.get(s.id);
                  return (
                    <button key={s.id} className={`sp-item ${sel === s.id ? "on" : ""} ${s.off ? "off" : ""}`} title={s.id} onClick={() => setSel(s.id)}>
                      <span className="hn">{s.title || s.id}</span>
                      <span className="sp-tag">{whenText(s.when, agents)}</span>
                      {(!v || key([s]) !== key([v]) || v.edited) && <span className="dot" />}
                    </button>
                  );
                })}
                {a.id === "misc" && (
                  <>
                    <button className={`sp-item ${sel === AGENT_LAYER ? "on" : ""}`} onClick={() => setSel(AGENT_LAYER)}>
                      <span className="hn">Agent prompt, tools and reminders</span>
                    </button>
                    <button className={`sp-item ${sel === FILES ? "on" : ""}`} onClick={() => setSel(FILES)}>
                      <span className="hn">Agent files</span>
                    </button>
                  </>
                )}
                <button className="sp-link sp-add" disabled={busy} onClick={add}>
                  New section
                </button>
              </div>
            )}
          </div>
        ))}
      </nav>

      <div className="sp-main">
        <div className="sp-top">
          {sectionMode ? (
            <>
              <select className="sp-select" value={scope.kind} aria-label="Applies to" title="Which sessions to look at; new sections and the agent's edits apply to them" onChange={(e) => pickScope(e.target.value as Scope["kind"])}>
                <option value="all">Every session</option>
                <option value="top">Top sessions</option>
                <option value="nested">Sub-sessions</option>
                <option value="vendor">One vendor</option>
                <option value="agent">One agent</option>
                <option value="model">One model</option>
              </select>
              {scope.kind === "vendor" && (
                <select className="sp-select" value={scope.family} aria-label="Vendor" onChange={(e) => setScope({ kind: "vendor", family: e.target.value as Family })}>
                  {PROMPT_FAMILIES.map((f) => (
                    <option key={f} value={f}>
                      {FAMILY_NAME[f]}
                    </option>
                  ))}
                </select>
              )}
              {(scope.kind === "agent" || scope.kind === "model") && (
                <select
                  className="sp-select"
                  value={scope.agentId}
                  aria-label="Agent"
                  onChange={(e) => {
                    const a = agents.find((x) => x.id === e.target.value);
                    setScope(scope.kind === "model" ? { kind: "model", agentId: e.target.value, model: a?.defaultModel ?? "" } : { kind: "agent", agentId: e.target.value });
                  }}
                >
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              )}
              {scope.kind === "model" && (
                <select className="sp-select" value={scope.model} aria-label="Model" onChange={(e) => setScope({ ...scope, model: e.target.value })}>
                  {!scope.model && <option value="">Pick a model</option>}
                  {modelList.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label || m.id}
                    </option>
                  ))}
                </select>
              )}
              <div className="grow" />
              <button type="button" className={`btn sm ${sel === PREVIEW ? "" : "ghost"}`} aria-pressed={sel === PREVIEW} title="The whole prompt a session in this scope starts with" onClick={() => setSel(sel === PREVIEW ? null : PREVIEW)}>
                Preview
              </button>
              <button type="button" className={`btn sm ${dirty ? "primary" : "ghost"}`} disabled={!dirty} title="Ctrl+S" onClick={() => void save()}>
                {dirty ? "Save" : "Saved"}
              </button>
            </>
          ) : (
            <>
              <select className="sp-select" value={layerAgent} aria-label="Agent" onChange={(e) => setLayerAgent(e.target.value)}>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <div className="grow" />
            </>
          )}
        </div>

        <div className="sp-content">
          {sel === AGENT_LAYER ? (
            layer && <HarnessPrompts key={layer.id} agent={layer} />
          ) : sel === FILES ? (
            <AgentFiles agentId={layerAgent} />
          ) : sel === PREVIEW ? (
            <div className="sp-editor">
              <div className="sp-head">
                <span className="sp-head-title">Preview for {label}</span>
                <div className="grow" />
                {preview && (
                  <span className="sp-meta">
                    {preview.delivery === "native" ? "Each CLI's own prompt" : preview.delivery === "own" ? "The agent's own prompt" : preview.delivery === "replace" ? "Replaces the CLI's prompt" : "Added to the CLI's prompt"} · {preview.text.length.toLocaleString()} characters
                  </span>
                )}
              </div>
              <textarea className="harness-text" readOnly value={preview?.text ?? ""} aria-label="Preview" spellCheck={false} />
            </div>
          ) : cur ? (
            <fieldset className="sp-editor" disabled={busy}>
              <div className="sp-head">
                <input className="sp-title" value={cur.title} aria-label="Title" title={cur.id} spellCheck={false} onChange={(e) => set(cur.id, { title: e.target.value })} />
                <button ref={whenRef} type="button" className="sp-applies" title="Where this section loads" onClick={() => setWhenOpen(!whenOpen)}>
                  {whenText(cur.when, agents) || "Every session"}
                </button>
                <button type="button" className={`toggle ${cur.off ? "" : "on"}`} role="switch" aria-checked={!cur.off} aria-label="On" title={cur.off ? "Off: not loaded" : "On"} onClick={() => set(cur.id, { off: !cur.off || undefined })} />
                {base ? (
                  <button type="button" className="btn ghost sm" disabled={key([cur]) === key([base])} onClick={() => setDraft((d) => d.map((s) => (s.id === cur.id ? plain(base) : s)))}>
                    Reset
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn ghost sm danger"
                    onClick={() => {
                      setDraft((d) => d.filter((s) => s.id !== cur.id));
                      setSel(null);
                    }}
                  >
                    Delete
                  </button>
                )}
              </div>
              <textarea className="harness-text sp-body" value={cur.body} aria-label="Text" spellCheck={false} onChange={(e) => set(cur.id, { body: e.target.value })} />
              <Popover anchor={whenRef.current} open={whenOpen} onClose={() => setWhenOpen(false)} placement="bottom" width={420}>
                <div className="sp-when">
                  <label className="sp-order">
                    <span>Position</span>
                    <input className="mono" type="number" value={cur.order} aria-label="Position" onChange={(e) => set(cur.id, { order: Number(e.target.value) || 0 })} />
                  </label>
                  <JsonForm value={(cur.when ?? {}) as Record<string, never>} shape={WHEN} onChange={(v) => set(cur.id, { when: Object.keys(v).length ? (v as PromptCondition) : undefined })} />
                </div>
              </Popover>
            </fieldset>
          ) : (
            <div className="empty" />
          )}
        </div>

        {sectionMode && (
          <div className="sp-agent">
            {(turns.length > 0 || busy) && (
              <div className="sp-turns" ref={turnsRef}>
                {turns.map((t, i) => (
                  <div key={i} className={`sp-turn ${t.role} ${t.error ? "error" : ""}`}>
                    <span>{t.text}</span>
                    {t.undo && (
                      <button
                        type="button"
                        className="sp-link"
                        onClick={() => {
                          setDraft(t.undo!);
                          setTurns((all) => all.map((x, j) => (j === i ? { ...x, undo: undefined, text: `${x.text} (undone)` } : x)));
                        }}
                      >
                        Undo
                      </button>
                    )}
                  </div>
                ))}
                {busy && <div className="sp-turn agent busy">Editing…</div>}
              </div>
            )}
            {!turns.length && !busy && (
              <div className="sp-hints">
                {hints(area, cur, label).map((h) => (
                  <button key={h} type="button" className="sp-hint" onClick={() => (setAsk(h), askRef.current?.focus())}>
                    {h}
                  </button>
                ))}
              </div>
            )}
            <div className="sp-ask">
              <textarea
                ref={askRef}
                rows={1}
                value={ask}
                disabled={busy}
                aria-label="Ask the system prompt agent"
                placeholder={`Tell the system prompt agent what to change for ${label}${cur ? ` (or in "${cur.title}")` : ""}`}
                onChange={(e) => setAsk(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <IconButton icon={ArrowUp} label="Send" className="sp-send" disabled={busy || !ask.trim()} onClick={() => void send()} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
