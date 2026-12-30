import { ArrowUp, PanelLeftOpen } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  PROMPT_FAMILIES,
  harnessFamily,
  promptArea,
  type AgentProfile,
  type ChoiceOption,
  type PromptAgentChange,
  type PromptAgentTeamChange,
  type PromptAgentTurn,
  type PromptCondition,
  type PromptPreview,
  type PromptSection,
  type PromptSectionView,
  type SeatRole,
  type TeamPromptId,
  type TeamPromptView,
} from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, toggleSidebar, useStore } from "../store";
import { TeamPrompts, type TeamDrafts } from "./TeamPrompts";
import { IconButton } from "./ui";

type Family = (typeof PROMPT_FAMILIES)[number];
type Role = Exclude<SeatRole, "none">;
const FAMILY_NAME: Record<Family, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", other: "Other CLIs" };
const ROLE_NAME: Record<Role, string> = { reviewer: "Reviewers", judge: "Judges", worker: "Swarm workers", synthesizer: "Synthesizers", planner: "Planners" };
const ROLES = Object.keys(ROLE_NAME) as Role[];

/** The editor's parts: the base prompt (roles and side chats included), the CLI's own tools, Somnio's tools. */
type Area = "base" | "native" | "somnio";
/** Harness's pages: the system prompt's parts, and the briefs Team members start with. */
type Page = Area | "team";
const AREAS: { id: Page; label: string }[] = [
  { id: "base", label: "Base prompt" },
  { id: "native", label: "Native tools" },
  { id: "somnio", label: "Somnio tools" },
  { id: "team", label: "Team" },
];
const areaOf = (id: string): Area => {
  const a = promptArea(id);
  return a === "misc" ? "base" : a;
};
/** Native tools differ per CLI, so that part always shows one vendor's (or one model's) prompt. */
const pinsFamily = (s: Scope) => s.kind === "vendor" || s.kind === "model";

/** Which sessions the editor shows the prompt of; new sections and agent edits default to it. */
type Scope =
  | { kind: "all" }
  | { kind: "top" }
  | { kind: "nested" }
  | { kind: "side" }
  | { kind: "role"; role: Role }
  | { kind: "vendor"; family: Family }
  | { kind: "model"; agentId: string; model: string };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const famOf = (a: AgentProfile | undefined): Family => (a ? harnessFamily(a) : "other");
const re = (src: string) => {
  try {
    return new RegExp(src, "i");
  } catch {
    return null;
  }
};

function scopeWhen(s: Scope, agents: AgentProfile[]): PromptCondition | undefined {
  switch (s.kind) {
    case "all":
      return undefined;
    case "top":
    case "nested":
    case "side":
      return { kind: [s.kind] };
    case "role":
      return { role: [s.role] };
    case "vendor":
      return { family: [s.family] };
    case "model": {
      const family: Family = famOf(agents.find((a) => a.id === s.agentId));
      return s.model ? { family: [family], model: `^${esc(s.model)}$` } : { family: [family] };
    }
  }
}

function scopeLabel(s: Scope): string {
  switch (s.kind) {
    case "all":
      return "every session";
    case "top":
      return "top sessions";
    case "nested":
      return "sub-sessions";
    case "side":
      return "side chats";
    case "role":
      return ROLE_NAME[s.role].toLowerCase();
    case "vendor":
      return FAMILY_NAME[s.family];
    case "model":
      return s.model || "this model";
  }
}

/**
 * Whether a section is part of the prompt the scope shows. A section shows only when every part of
 * its condition is pinned by the scope: "every session" shows what loads everywhere, "Codex" adds
 * Codex's own sections, "Judges" adds the judge's, and so on.
 */
function shows(sec: PromptSection, s: Scope, agents: AgentProfile[]): boolean {
  const w = sec.when ?? {};
  const family = s.kind === "vendor" ? s.family : s.kind === "model" ? famOf(agents.find((a) => a.id === s.agentId)) : null;
  const model = s.kind === "model" ? s.model : "";
  const kind = s.kind === "top" || s.kind === "nested" || s.kind === "side" ? s.kind : null;
  const role = s.kind === "role" ? s.role : null;
  if (w.family && !(family && w.family.includes(family))) return false;
  // Other CLIs keep their own prompt: sections that only replace a CLI's prompt never reach them,
  // and sections only added to a kept prompt never reach the CLIs whose prompt Somnio replaces.
  if (family && w.delivery?.length === 1 && (w.delivery[0] === "replace") !== (family !== "other")) return false;
  if (w.agent && !(family && w.agent.some((id) => famOf(agents.find((a) => a.id === id)) === family))) return false;
  if (w.model && !(model && re(w.model)?.test(model))) return false;
  if (w.notModel && model && re(w.notModel)?.test(model)) return false;
  if (w.kind && !(kind && w.kind.includes(kind))) return false;
  // "none" is a session that is not a seat: every scope but a role one.
  if (w.role && !(role ? w.role.includes(role) : w.role.includes("none"))) return false;
  return true;
}

/** The narrowest scope a section shows in, so an agent edit can be seen where it lands. */
function scopeFor(sec: PromptSection, agents: AgentProfile[], cur: Scope): Scope {
  if (shows(sec, cur, agents)) return cur;
  const w = sec.when ?? {};
  if (w.role?.length === 1 && w.role[0] !== "none") return { kind: "role", role: w.role[0] as Role };
  if (w.kind?.length === 1) return { kind: w.kind[0]! };
  if (w.family?.length === 1) return { kind: "vendor", family: w.family[0]! };
  return { kind: "all" };
}

/** Where a section loads, in a few words, for the tooltip on its text. */
function whenText(w: PromptCondition | undefined, agents: AgentProfile[]): string {
  if (!w) return "Every session";
  const parts: string[] = [];
  if (w.family) parts.push(w.family.map((f) => FAMILY_NAME[f]).join(", "));
  if (w.agent) parts.push(w.agent.map((id) => agents.find((a) => a.id === id)?.name ?? id).join(", "));
  if (w.model) parts.push(`models matching ${w.model}`);
  if (w.notModel) parts.push(`models not matching ${w.notModel}`);
  if (w.kind) parts.push(w.kind.map((k) => (k === "top" ? "Top sessions" : k === "nested" ? "Sub-sessions" : "Side chats")).join(", "));
  if (w.role) parts.push(w.role.map((r) => (r === "none" ? "Not a seat" : ROLE_NAME[r as Role])).join(", "));
  if (w.features) parts.push(`when ${w.features.join(", ")} ${w.features.length > 1 ? "are" : "is"} on`);
  if (w.without) parts.push(`when ${w.without.join(", ")} ${w.without.length > 1 ? "are" : "is"} off`);
  if (w.delivery?.length === 1) parts.push(w.delivery[0] === "replace" ? "CLIs whose prompt Somnio replaces" : "CLIs that keep their own prompt");
  if (w.os) parts.push(w.os.join(", "));
  return parts.join(" · ") || "Every session";
}

const HINTS: Record<Page, string[]> = {
  base: ["Make the whole prompt more concise", "Tell sub-sessions to never push to git", "Make judges flag only real bugs", "Add a rule: keep answers short"],
  native: ["Make the tool guidance more concise", "Tell it to run long builds in the background", "Tell it to never commit unless asked"],
  somnio: ["Use sub-sessions only for big tasks", "Tell agents to draw charts more often", "Make the Somnio tools text shorter"],
  team: ["Make the lead's brief more concise", "Tell threads to run the tests before pushing", "Make thread reports shorter"],
};

const plain = (s: PromptSection): PromptSection => {
  const out: PromptSection = { id: s.id, title: s.title, body: s.body, order: s.order };
  if (s.when && Object.keys(s.when).length) out.when = s.when;
  if (s.off) out.off = true;
  return out;
};
const key = (list: PromptSection[]) => JSON.stringify(list.map(plain));
const sorted = <T extends PromptSection>(list: T[]) => [...list].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

interface Turn extends PromptAgentTurn {
  /** What was on screen before this answer's edits, while they can still be undone: the sections when it changed any, the text of each Team prompt it changed. */
  undo?: { sections?: PromptSection[]; team: TeamDrafts };
  error?: boolean;
}

/** Unsaved edits and the agent conversation outlive the view. */
let keptDraft: PromptSection[] | null = null;
let keptTeamDrafts: TeamDrafts = {};
let keptTeamId: TeamPromptId = "lead";
let keptTurns: Turn[] = [];
let keptArea: Page = "base";
/**
 * The agent request in flight lives outside the page: leaving and coming back while it runs keeps
 * it busy, and its answer lands in whichever page is open (or waits for the next one).
 */
let agentBusy = false;
let agentResult: { turn: Turn; changes: PromptAgentChange[]; team: PromptAgentTeamChange[] } | null = null;
let agentWake: (() => void) | null = null;

/** One section's text, sized to its content so the sections read as one document. */
function Block({ sec, tip, flash, disabled, onChange, onFocus }: { sec: PromptSection; tip: string; flash: boolean; disabled: boolean; onChange: (body: string) => void; onFocus: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const t = ref.current;
    if (!t) return;
    t.style.height = "0px";
    t.style.height = `${t.scrollHeight}px`;
  };
  useLayoutEffect(fit, [sec.body]);
  // Wrapping changes with the width: refit when the page is resized.
  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    let w = t.clientWidth;
    const ro = new ResizeObserver(() => {
      if (t.clientWidth !== w) (w = t.clientWidth), fit();
    });
    ro.observe(t);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (flash) ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [flash]);
  return <textarea ref={ref} className={`sp-block ${flash ? "flash" : ""}`} data-sec={sec.id} value={sec.body} title={tip} aria-label={sec.title} spellCheck={false} readOnly={disabled} rows={1} onFocus={onFocus} onChange={(e) => onChange(e.target.value)} />;
}

/**
 * The system prompt editor. Somnio's prompt is built from sections that load per session by
 * condition, but the page shows it as one text: the prompt the scope picked at the top gets (every
 * session, top or sub-sessions, side chats, an agent role, a vendor or a model), with its variables.
 * Edits go to the section under the cursor; the system prompt agent edits or adds sections.
 */
export function Harness() {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const defaultAgent = settings?.defaultAgentId ?? agents[0]?.id ?? "claude";
  const [views, setViews] = useState<PromptSectionView[]>([]);
  const [draft, setDraft] = useState<PromptSection[]>([]);
  const [page, setAreaState] = useState<Page>(keptArea);
  /** The system prompt part on screen; the Team page has its own editor. */
  const area: Area = page === "team" ? "base" : page;
  const [scope, setScope] = useState<Scope>(() => (keptArea === "native" ? { kind: "vendor", family: famOf(agents.find((a) => a.id === defaultAgent) ?? agents[0]) } : { kind: "all" }));
  const [models, setModels] = useState<ChoiceOption[]>([]);
  const [previewOn, setPreviewOn] = useState(false);
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  /** The section the cursor is in: an emptied one stays on screen while it has the focus. */
  const [focus, setFocus] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [ask, setAsk] = useState("");
  const [busy, setBusy] = useState(agentBusy || !!agentResult);
  const [wake, setWake] = useState(0);
  const [turns, setTurnsState] = useState<Turn[]>(keptTurns);
  const setTurns = (fn: (t: Turn[]) => Turn[]) => setTurnsState((t) => (keptTurns = fn(t)));
  const turnsRef = useRef<HTMLDivElement>(null);
  const askRef = useRef<HTMLTextAreaElement>(null);
  const [teamViews, setTeamViews] = useState<TeamPromptView[]>([]);
  const [teamDrafts, setTeamDraftsState] = useState<TeamDrafts>(keptTeamDrafts);
  const setTeamDrafts = (fn: (d: TeamDrafts) => TeamDrafts) => setTeamDraftsState((d) => (keptTeamDrafts = fn(d)));
  const [teamId, setTeamIdState] = useState<TeamPromptId>(keptTeamId);
  const setTeamId = (id: TeamPromptId) => {
    keptTeamId = id;
    setTeamIdState(id);
  };

  const load = (list: PromptSectionView[], keep = false) => {
    setViews(list);
    setDraft(keep && keptDraft ? keptDraft : list.map(plain));
  };
  useEffect(() => {
    void act(rpc.call("prompt.get")).then((l) => l && load(l, true));
    void act(rpc.call("teamPrompts.get")).then((l) => l && setTeamViews(l));
  }, []);
  useEffect(() => {
    // Not before the saved list arrived: the first render's empty list would drop what was kept.
    if (!views.length) return;
    keptDraft = key(draft) !== key(views) ? draft : null;
  }, [draft, views]);
  useEffect(() => {
    const fn = () => setWake((n) => n + 1);
    agentWake = fn;
    return () => {
      if (agentWake === fn) agentWake = null;
    };
  }, []);

  const dirty = key(draft) !== key(views);
  const byId = useMemo(() => new Map(views.map((v) => [v.id, v])), [views]);
  const label = page === "team" ? "the Team prompts" : scopeLabel(scope);
  const when = scopeWhen(scope, agents);
  useEffect(() => setFocus(null), [scope, area]);
  const setArea = (a: Page) => {
    keptArea = a;
    setAreaState(a);
    if (a === "native") setScope((s) => (pinsFamily(s) ? s : { kind: "vendor", family: famOf(agents.find((x) => x.id === defaultAgent) ?? agents[0]) }));
  };
  const blocks = useMemo(() => sorted(draft.filter((s) => !s.off && areaOf(s.id) === area && (s.body.trim() || s.id === focus) && shows(s, scope, agents))), [draft, area, scope, agents, focus]);
  const scopeAgent = scope.kind === "model" ? scope.agentId : scope.kind === "vendor" ? agents.find((a) => famOf(a) === scope.family)?.id ?? defaultAgent : defaultAgent;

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
    if (!previewOn) return;
    const t = setTimeout(() => {
      const kind = scope.kind === "nested" || scope.kind === "side" ? scope.kind : scope.kind === "role" ? "nested" : "top";
      void rpc
        .call("prompt.preview", { agentId: scopeAgent, model: scope.kind === "model" ? scope.model || undefined : undefined, kind, role: scope.kind === "role" ? scope.role : undefined, sections: draft })
        .then(setPreview)
        .catch(() => setPreview(null));
    }, 250);
    return () => clearTimeout(t);
  }, [previewOn, scope, scopeAgent, draft]);

  useEffect(() => {
    turnsRef.current?.scrollTo({ top: turnsRef.current.scrollHeight });
  }, [turns, busy]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(t);
  }, [flash]);

  const save = async () => {
    const list = await act(rpc.call("prompt.save", { sections: draft }));
    if (list) load(list);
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
    // The Team prompts may not have arrived yet when the page has just opened.
    let tv = teamViews;
    if (!tv.length) {
      tv = await rpc.call("teamPrompts.get").catch(() => []);
      if (tv.length) setTeamViews(tv);
    }
    const teamPrompts = tv.map((v) => ({ id: v.id, text: teamDrafts[v.id] ?? v.text, ...(v.stale ? { newDefault: v.default } : {}) }));
    const onTeam = page === "team";
    try {
      const r = await rpc.call("prompt.agent", {
        request,
        sections: draft,
        scope: onTeam ? undefined : when,
        scopeLabel: onTeam ? undefined : label,
        area,
        focus: onTeam ? undefined : focus ?? undefined,
        history,
        teamPrompts,
        teamFocus: onTeam ? teamId : undefined,
      });
      const team = r.teamChanges ?? [];
      const undo = { ...(r.changes.length ? { sections: before } : {}), team: Object.fromEntries(team.map((c) => [c.id, teamPrompts.find((t) => t.id === c.id)!.text])) };
      agentResult = { changes: r.changes, team, turn: { role: "agent", text: r.reply, ...(r.changes.length || team.length ? { undo } : {}) } };
    } catch (e) {
      agentResult = { changes: [], team: [], turn: { role: "agent", text: e instanceof Error ? e.message : String(e), error: true } };
    } finally {
      agentBusy = false;
      agentWake?.();
    }
  };

  // The agent's answer lands once the saved sections are loaded (the page may have been reopened).
  useEffect(() => {
    if (!views.length || !agentResult || agentBusy) return;
    const { turn, changes, team } = agentResult;
    agentResult = null;
    setBusy(false);
    if (team.length) setTeamDrafts((d) => ({ ...d, ...Object.fromEntries(team.map((c) => [c.id, c.text])) }));
    const first = changes.find((c) => c.section)?.section;
    // Show where the first edit landed: the Team page when it is open or only Team prompts changed.
    if (team.length && (keptArea === "team" || !first)) {
      keptArea = "team";
      setAreaState("team");
      if (!team.some((c) => c.id === keptTeamId)) setTeamId(team[0]!.id);
    }
    if (changes.length) {
      setDraft((d) => apply(d, changes));
      if (first && !(team.length && keptArea === "team")) {
        const a = areaOf(first.id);
        keptArea = a;
        setAreaState(a);
        setScope((s) => {
          const next = scopeFor(first, agents, s);
          return a === "native" && !pinsFamily(next) ? { kind: "vendor", family: first.when?.family?.[0] ?? famOf(agents.find((x) => x.id === defaultAgent) ?? agents[0]) } : next;
        });
        setFlash(first.id);
      }
    }
    setTurns((t) => [...t, turn]);
    askRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wake, views.length]);

  const pickScope = (v: string) => {
    const first = agents.find((a) => a.id === defaultAgent) ?? agents[0];
    if (v.startsWith("role:")) setScope({ kind: "role", role: v.slice(5) as Role });
    else if (v === "vendor") setScope({ kind: "vendor", family: famOf(first) });
    else if (v === "model") setScope({ kind: "model", agentId: first?.id ?? defaultAgent, model: first?.defaultModel ?? "" });
    else setScope({ kind: v as "all" | "top" | "nested" | "side" });
  };
  const scopeValue = scope.kind === "role" ? `role:${scope.role}` : scope.kind;
  const modelList = scope.kind === "model" ? (models.some((m) => m.id === scope.model) || !scope.model ? models : [{ id: scope.model, label: scope.model }, ...models]) : [];

  const agentPanel = (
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
                    const u = t.undo!;
                    if (u.sections) setDraft(u.sections);
                    setTeamDrafts((d) => ({ ...d, ...u.team }));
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
          {HINTS[page].map((h) => (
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
          placeholder={`Tell the system prompt agent what to change for ${label}`}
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
  );

  return (
    <div
      className="harness"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (dirty && !busy) void save();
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
          <button key={a.id} type="button" className={`sp-area ${page === a.id ? "on" : ""}`} aria-current={page === a.id ? "page" : undefined} onClick={() => setArea(a.id)}>
            {a.label}
          </button>
        ))}
      </nav>

      {page === "team" ? (
        <TeamPrompts views={teamViews} setViews={setTeamViews} drafts={teamDrafts} setDrafts={setTeamDrafts} id={teamId} setId={setTeamId} busy={busy}>
          {agentPanel}
        </TeamPrompts>
      ) : (
        <div className="sp-main">
          <div className="sp-top">
            <select className="sp-select" value={scopeValue} aria-label="Applies to" title="Whose prompt to show; edits by the system prompt agent apply to them" onChange={(e) => pickScope(e.target.value)}>
              {area !== "native" && (
                <>
                  <option value="all">Every session</option>
                  <option value="top">Top sessions</option>
                  <option value="nested">Sub-sessions</option>
                  <option value="side">Side chats</option>
                  <optgroup label="Agent roles">
                    {ROLES.map((r) => (
                      <option key={r} value={`role:${r}`}>
                        {ROLE_NAME[r]}
                      </option>
                    ))}
                  </optgroup>
                </>
              )}
              <option value="vendor">One vendor</option>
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
            {scope.kind === "model" && (
              <>
                <select
                  className="sp-select"
                  value={scope.agentId}
                  aria-label="Agent"
                  onChange={(e) => {
                    const a = agents.find((x) => x.id === e.target.value);
                    setScope({ kind: "model", agentId: e.target.value, model: a?.defaultModel ?? "" });
                  }}
                >
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <select className="sp-select" value={scope.model} aria-label="Model" onChange={(e) => setScope({ ...scope, model: e.target.value })}>
                  {!scope.model && <option value="">Pick a model</option>}
                  {modelList.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label || m.id}
                    </option>
                  ))}
                </select>
              </>
            )}
            <div className="grow" />
            <button type="button" className={`btn sm ${previewOn ? "" : "ghost"}`} aria-pressed={previewOn} title="The prompt with its variables filled in, as a session gets it" onClick={() => setPreviewOn(!previewOn)}>
              Preview
            </button>
            <button type="button" className={`btn sm ${dirty ? "primary" : "ghost"}`} disabled={!dirty || busy} title="Ctrl+S" onClick={() => void save()}>
              {dirty ? "Save" : "Saved"}
            </button>
          </div>

          <div className="sp-content">
            {previewOn ? (
              <textarea className="harness-text" readOnly value={preview?.text ?? ""} aria-label="Preview" spellCheck={false} />
            ) : (
              <div className="sp-doc" aria-label={AREAS.find((a) => a.id === area)!.label}>
                {blocks.map((s) => (
                  <Block
                    key={s.id}
                    sec={s}
                    tip={`Loads for: ${whenText(s.when, agents)}`}
                    flash={flash === s.id}
                    disabled={busy}
                    onFocus={() => setFocus(s.id)}
                    onChange={(body) => setDraft((d) => d.map((x) => (x.id === s.id ? { ...x, body } : x)))}
                  />
                ))}
              </div>
            )}
          </div>

          {agentPanel}
        </div>
      )}
    </div>
  );
}
