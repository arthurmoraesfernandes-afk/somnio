import type { ReactNode } from "react";
import { useEffect, useState } from "react";

import { TEAM_PROMPT_IDS, type TeamPromptId, type TeamPromptView } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act } from "../store";

export const TEAM_PROMPT_NAME: Record<TeamPromptId, string> = { lead: "Lead", thread: "Thread", shared: "Lead and threads", relay: "Cloud relay" };

export type TeamDrafts = Partial<Record<TeamPromptId, string>>;

/**
 * The texts a Team's lead and threads start with. Each shows the text in effect; Reset goes back
 * to Somnio's default, and an edit made against an older default is flagged so the person can
 * compare, keep it (Save) or reset. Harness owns the state, so the system prompt agent's edits land
 * here as unsaved drafts; its panel comes in as children.
 */
export function TeamPrompts({
  views,
  setViews,
  drafts,
  setDrafts,
  id,
  setId,
  busy,
  children,
}: {
  views: TeamPromptView[];
  setViews: (l: TeamPromptView[]) => void;
  drafts: TeamDrafts;
  setDrafts: (fn: (d: TeamDrafts) => TeamDrafts) => void;
  id: TeamPromptId;
  setId: (id: TeamPromptId) => void;
  busy: boolean;
  children?: ReactNode;
}) {
  const [showDefault, setShowDefaultState] = useState<TeamPromptId | null>(null);
  const showing = showDefault === id;
  const setShowDefault = (on: boolean) => setShowDefaultState(on ? id : null);

  // An edit landing on this prompt (the agent's, an undo) shows the text, not the default.
  useEffect(() => setShowDefaultState(null), [drafts[id]]);

  const view = views.find((v) => v.id === id);
  const text = drafts[id] ?? view?.text ?? "";
  const dirty = !!view && drafts[id] !== undefined && drafts[id] !== view.text;
  const canSave = !!view && !busy && (dirty || view.stale);

  const save = async (value: string | null) => {
    const list = await act(rpc.call("teamPrompts.save", { id, text: value }));
    if (!list) return;
    setViews(list);
    setDrafts(({ [id]: _drop, ...rest }) => rest);
    setShowDefault(false);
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
                {TEAM_PROMPT_NAME[p]}
                {drafts[p] !== undefined && drafts[p] !== v?.text ? " *" : v?.edited ? " (edited)" : ""}
              </option>
            );
          })}
        </select>
        {view?.stale && (
          <button type="button" className={`chip warn ${showing ? "on" : ""}`} aria-pressed={showing} title="Somnio's default changed since this edit" onClick={() => setShowDefault(!showing)}>
            <span>Default changed</span>
          </button>
        )}
        <div className="grow" />
        {view?.edited && !view.stale && (
          <button type="button" className={`btn sm ${showing ? "" : "ghost"}`} aria-pressed={showing} onClick={() => setShowDefault(!showing)}>
            Default
          </button>
        )}
        <button type="button" className="btn sm ghost" disabled={busy || !view || (!view.edited && !dirty)} onClick={() => (view?.edited ? void save(null) : setDrafts(({ [id]: _drop, ...rest }) => rest))}>
          Reset
        </button>
        <button type="button" className={`btn sm ${canSave ? "primary" : "ghost"}`} disabled={!canSave} title="Ctrl+S" onClick={() => void save(text)}>
          {canSave ? (dirty ? "Save" : "Keep mine") : dirty ? "Save" : "Saved"}
        </button>
      </div>
      <div className="sp-content">
        {showing ? (
          <textarea className="harness-text" readOnly value={view?.default ?? ""} aria-label="Default" spellCheck={false} />
        ) : (
          <textarea className="harness-text" value={text} aria-label={TEAM_PROMPT_NAME[id]} spellCheck={false} disabled={!view} readOnly={busy} onChange={(e) => setDrafts((d) => ({ ...d, [id]: e.target.value }))} />
        )}
      </div>
      {children}
    </div>
  );
}
