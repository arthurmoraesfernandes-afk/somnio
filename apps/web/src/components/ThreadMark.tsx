import type { GitPullRequest, SessionSummary, TeamThreadState } from "@somnio/protocol";

/** Each state's name (a group's heading in the Threads tab) and colour. */
export const THREAD_STATE: Record<TeamThreadState, { label: string; tone: string }> = {
  review: { label: "Ready for review", tone: "s-ok" },
  waiting: { label: "Waiting on you", tone: "s-awaiting" },
  working: { label: "Working", tone: "s-running" },
  landing: { label: "Landing", tone: "s-running" },
  idle: { label: "Idle", tone: "" },
  resolved: { label: "Resolved", tone: "" },
};

/** Where a thread stands, as one word and its colour: the state, sharpened by what the session or its pull request says. */
export function threadWord(s: Pick<SessionSummary, "status" | "turnState">, state: TeamThreadState, pr?: GitPullRequest): [string, string] {
  if (state === "waiting") return s.status === "error" || s.turnState?.state === "failed" ? ["failed", "s-error"] : ["waiting", "s-awaiting"];
  if (state === "working") return ["working", "s-running"];
  if (state === "review") return pr?.draft ? ["draft", ""] : ["review", "s-ok"];
  if (state === "landing") return ["landing", "s-running"];
  if (state === "resolved") return pr?.state === "merged" ? ["merged", "s-merged"] : pr?.state === "closed" ? ["closed", ""] : ["resolved", ""];
  return ["idle", ""];
}

/** A thread's state word: the Team pane's Threads tab and the session list draw the same one. */
export function ThreadWord({ s, state, pr }: { s: SessionSummary; state: TeamThreadState; pr?: GitPullRequest }) {
  const [word, tone] = threadWord(s, state, pr);
  const label = pr ? `${THREAD_STATE[state].label} · #${pr.number}` : THREAD_STATE[state].label;
  return (
    <span className={`sa-word team-word ${tone}`} title={label} data-thread-state={state}>
      {word}
    </span>
  );
}
