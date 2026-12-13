import { Circle, CircleCheck, CircleDot, History, X } from "lucide-react";
import { useState } from "react";

import type { Recap, TaskEntry } from "@somnio/protocol";

/** Rows shown while folded. */
export const FOLDED_ROWS = 4;

/**
 * The rows a folded list shows: from the last finished step before the first unfinished one, so
 * where the work stands is in view however long the list is.
 */
export function foldedWindow(entries: readonly TaskEntry[], rows = FOLDED_ROWS): [number, number] {
  if (entries.length <= rows) return [0, entries.length];
  const next = entries.findIndex((e) => e.status !== "completed");
  const from = next < 0 ? entries.length - rows : Math.min(Math.max(0, next - 1), entries.length - rows);
  return [from, from + rows];
}

/** A recap's steps as task rows: done, then the current one, then what comes next. */
export function recapEntries(r: Recap | undefined): TaskEntry[] {
  if (!r) return [];
  return [
    ...(r.done ?? []).map((content): TaskEntry => ({ content, status: "completed" })),
    ...(r.current ? [{ content: r.current, status: "in_progress" } as TaskEntry] : []),
    ...(r.next ?? []).map((content): TaskEntry => ({ content, status: "pending" })),
  ];
}

function Mark({ status }: { status: TaskEntry["status"] }) {
  if (status === "completed") return <CircleCheck size={15} className="tl-mark" fill="currentColor" stroke="var(--bg)" aria-label="Done" />;
  if (status === "in_progress") return <CircleDot size={15} className="tl-mark" aria-label="In progress" />;
  return <Circle size={15} className="tl-mark" aria-label="To do" />;
}

/**
 * The goal banner above the composer: the goal as its header, then the steps (the agent's own plan, or
 * the helper's recap of the turn), folded to a few rows. Without steps it is the recap's sentences.
 */
export function TaskList({ goal, entries, text, onDismiss }: { goal?: string; entries: TaskEntry[]; text?: string; onDismiss: () => void }) {
  const [open, setOpen] = useState(false);
  const head = goal || (!entries.length ? text : undefined);
  if (!head && !entries.length) return null;
  const done = entries.filter((e) => e.status === "completed").length;
  const [from, to] = open ? [0, entries.length] : foldedWindow(entries);
  const folds = entries.length > FOLDED_ROWS;
  return (
    <section className="recap task-list" role="note" aria-label="Goal">
      <div className="tl-head">
        <History size={14} className="recap-icon" />
        <span className="tl-goal" title={head}>
          {head}
        </span>
        <button className="recap-x" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
          <X size={12} />
        </button>
      </div>
      {entries.length > 0 && (
        <>
          <ol className="tl-rows">
            {entries.slice(from, to).map((e, i) => (
              <li key={e.id ?? `${from + i}:${e.content}`} className={`tl-row ${e.status}`}>
                <Mark status={e.status} />
                <span className="tl-text">{e.content}</span>
              </li>
            ))}
          </ol>
          <div className="tl-foot">
            <span className="tl-count" title={`${done}/${entries.length}`}>
              {done}/{entries.length}
            </span>
            {folds && (
              <button className="tl-more" aria-expanded={open} onClick={() => setOpen(!open)}>
                {open ? "Show less" : "Show more"}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
