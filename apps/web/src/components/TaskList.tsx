import { Circle, CircleCheck, CircleDot, Target } from "lucide-react";
import { useState } from "react";

import type { SessionTasks, TaskEntry } from "@somnio/protocol";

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

function Mark({ status }: { status: TaskEntry["status"] }) {
  if (status === "completed") return <CircleCheck size={15} className="tl-mark" fill="currentColor" stroke="var(--bg)" aria-label="Done" />;
  if (status === "in_progress") return <CircleDot size={15} className="tl-mark" aria-label="In progress" />;
  return <Circle size={15} className="tl-mark" aria-label="To do" />;
}

/** A top-level session's goal and task list, pinned above its transcript; folded to a few rows. */
export function TaskList({ tasks }: { tasks: SessionTasks }) {
  const [open, setOpen] = useState(false);
  const { entries, goal } = tasks;
  if (!entries.length && !goal) return null;
  const done = entries.filter((e) => e.status === "completed").length;
  const [from, to] = open ? [0, entries.length] : foldedWindow(entries);
  const folds = entries.length > FOLDED_ROWS;
  return (
    <section className="task-list" aria-label="Tasks">
      {goal && (
        <div className="tl-goal" title={goal}>
          <Target size={15} className="tl-mark" aria-hidden />
          <span>{goal}</span>
        </div>
      )}
      {entries.length > 0 && (
        <ol className="tl-rows">
          {entries.slice(from, to).map((e, i) => (
            <li key={e.id ?? `${from + i}:${e.content}`} className={`tl-row ${e.status}`}>
              <Mark status={e.status} />
              <span className="tl-text">{e.content}</span>
            </li>
          ))}
        </ol>
      )}
      {entries.length > 0 && (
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
      )}
    </section>
  );
}
