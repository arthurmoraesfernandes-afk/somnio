import { useEffect, useRef, useState } from "react";

import { TEAM_PROMPT_IDS, TEAM_PROMPT_VARS, type TeamPromptId, type TeamPromptView } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act } from "../store";

const NAME: Record<TeamPromptId, string> = { lead: "Lead", thread: "Thread", shared: "Lead and threads", relay: "Cloud relay" };
const TOOLS = ["start_session", "send_message", "list_sessions", "read_session", "ready", "team_info", "team_memory_read", "team_memory_write", "team_output_write", "team_resolve_thread", "archive_session", "delete_session", "memory_search"];
const INSERTS = [...TEAM_PROMPT_VARS.map((v) => `{{${v}}}`), "{{if:cloud}}", "{{if:local}}", "{{if:passiveMemory}}", "[[]]", ...TOOLS.map((t) => `{{tool:${t}}}`)];

/** Unsaved edits outlive the view. */
let keptDrafts: Partial<Record<TeamPromptId, string>> = {};
let keptId: TeamPromptId = "lead";

/**
 * The texts a Team's lead and threads start with. Each shows the text in effect; Reset goes back
 * to Somnio's default, and an edit made against an older default is flagged so the person can
 * compare, keep it (Save) or reset.
 */
export function TeamPrompts() {
  const [views, setViews] = useState<TeamPromptView[]>([]);
  const [id, setIdState] = useState<TeamPromptId>(keptId);
  const [drafts, setDraftsState] = useState(keptDrafts);
  const [showDefault, setShowDefault] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const setId = (v: TeamPromptId) => {
    keptId = v;
    setIdState(v);
    setShowDefault(false);
  };
  const setDrafts = (fn: (d: typeof drafts) => typeof drafts) => setDraftsState((d) => (keptDrafts = fn(d)));

  useEffect(() => {
    void act(rpc.call("teamPrompts.get")).then((l) => l && setViews(l));
  }, []);

  const view = views.find((v) => v.id === id);
  const text = drafts[id] ?? view?.text ?? "";
  const dirty = !!view && drafts[id] !== undefined && drafts[id] !== view.text;
  const canSave = !!view && (dirty || view.stale);

  const save = async (value: string | null) => {
    const list = await act(rpc.call("teamPrompts.save", { id, text: value }));
    if (!list) return;
    setViews(list);
    setDrafts(({ [id]: _drop, ...rest }) => rest);
    setShowDefault(false);
  };

  const insert = (token: string) => {
    const t = ref.current;
    const at = t ? [t.selectionStart, t.selectionEnd] : [text.length, text.length];
    const next = text.slice(0, at[0]) + token + text.slice(at[1]);
    setDrafts((d) => ({ ...d, [id]: next }));
    requestAnimationFrame(() => {
      if (!t) return;
      t.focus();
      const pos = at[0]! + (token === "[[]]" ? 2 : token.length);
      t.setSelectionRange(pos, pos);
    });
  };

  return (
    <div
      className="sp-main"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          e.stopPropagation();
          if (canSave) void save(text);
        }
      }}
    >
      <div className="sp-top">
        <select className="sp-select" value={id} aria-label="Team prompt" onChange={(e) => setId(e.target.value as TeamPromptId)}>
          {TEAM_PROMPT_IDS.map((p) => {
            const v = views.find((x) => x.id === p);
            return (
              <option key={p} value={p}>
                {NAME[p]}
                {drafts[p] !== undefined && drafts[p] !== v?.text ? " *" : v?.edited ? " (edited)" : ""}
              </option>
            );
          })}
        </select>
        <select className="sp-select" value="" aria-label="Insert" disabled={showDefault} onChange={(e) => e.target.value && insert(e.target.value)}>
          <option value="">Insert</option>
          {INSERTS.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        {view?.stale && (
          <button type="button" className={`chip warn ${showDefault ? "on" : ""}`} aria-pressed={showDefault} title="Somnio's default changed since this edit" onClick={() => setShowDefault(!showDefault)}>
            <span>Default changed</span>
          </button>
        )}
        <div className="grow" />
        {view?.edited && !view.stale && (
          <button type="button" className={`btn sm ${showDefault ? "" : "ghost"}`} aria-pressed={showDefault} onClick={() => setShowDefault(!showDefault)}>
            Default
          </button>
        )}
        <button type="button" className="btn sm ghost" disabled={!view || (!view.edited && !dirty)} onClick={() => (view?.edited ? void save(null) : setDrafts(({ [id]: _drop, ...rest }) => rest))}>
          Reset
        </button>
        <button type="button" className={`btn sm ${canSave ? "primary" : "ghost"}`} disabled={!canSave} title="Ctrl+S" onClick={() => void save(text)}>
          {canSave ? (dirty ? "Save" : "Keep mine") : "Saved"}
        </button>
      </div>
      <div className="sp-content">
        {showDefault ? (
          <textarea className="harness-text" readOnly value={view?.default ?? ""} aria-label="Default" spellCheck={false} />
        ) : (
          <textarea ref={ref} className="harness-text" value={text} aria-label={NAME[id]} spellCheck={false} disabled={!view} onChange={(e) => setDrafts((d) => ({ ...d, [id]: e.target.value }))} />
        )}
      </div>
    </div>
  );
}
