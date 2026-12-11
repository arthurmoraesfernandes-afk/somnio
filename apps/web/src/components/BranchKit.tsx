/** Text pieces shared by the subagents, council and swarm popover and panes. */

import type { ReactNode } from "react";

/** A state as a word, coloured like the icons were: running, waiting, done, failed, stopped. */
export function StateWord({ state }: { state: string }) {
  const [word, tone] = WORDS[state] ?? [state, ""];
  return <span className={`sa-word ${tone}`}>{word}</span>;
}

const WORDS: Record<string, [string, string]> = {
  starting: ["starting", "s-running"],
  running: ["running", "s-running"],
  planning: ["planning", "s-running"],
  synthesizing: ["synthesizing", "s-running"],
  awaiting: ["waiting", "s-awaiting"],
  idle: ["done", "s-done"],
  done: ["done", "s-done"],
  closed: ["done", "s-done"],
  history: ["done", "s-done"],
  error: ["failed", "s-error"],
  stopped: ["stopped", ""],
};

/** The popover's head: a count in words and a text button for the side pane. */
export function PopHead({ text, paneOpen, onPane, children }: { text: string; paneOpen: boolean; onPane: () => void; children?: ReactNode }) {
  return (
    <div className="sa-pop-head">
      <span className="sa-count">{text}</span>
      {children}
      <span className="grow" />
      <button className={`txt-btn ${paneOpen ? "on" : ""}`} aria-pressed={paneOpen} onClick={onPane}>
        {paneOpen ? "Hide details" : "Details"}
      </button>
    </div>
  );
}

/** "2 of 5 running", or "5 subagents". */
export function countText(busy: number, total: number, noun: [string, string]): string {
  if (!total) return "";
  if (busy) return `${busy} of ${total} running`;
  return `${total} ${total === 1 ? noun[0] : noun[1]}`;
}

