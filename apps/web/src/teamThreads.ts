import { TEAM_THREAD_STATES, teamThreadState, type GitPullRequest, type SessionSummary, type TeamThreadState } from "@somnio/protocol";

/** A Team's thread as the Threads tab lists it. */
export interface ThreadRow {
  s: SessionSummary;
  state: TeamThreadState;
  pr?: GitPullRequest;
  /** The branch the thread works on: its cloud branch or its worktree's. */
  branch?: string;
  /** The latest thing worth reading: what it needs, what it is doing, or how its last turn ended. */
  latest: string;
}

/** The line under a thread's title. */
export function threadLatest(s: SessionSummary): string {
  if (s.status === "error") return s.error || s.turnState?.detail || "";
  if (s.status === "running" || s.status === "starting") return s.progress || "";
  const t = s.turnState;
  if (t?.state === "blocked") return t.needs || t.detail;
  return t?.detail || s.recap?.text || "";
}

/** The threads by state, in the order the tab shows them (empty groups left out), newest first inside each. */
export function groupThreads(threads: SessionSummary[], prs: Record<string, GitPullRequest>, now = Date.now()): [TeamThreadState, ThreadRow[]][] {
  const rows = [...threads]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((s): ThreadRow => ({ s, pr: prs[s.id], state: teamThreadState(s, prs[s.id], now), branch: s.cloud?.branch ?? s.worktree?.branch, latest: threadLatest(s) }));
  return TEAM_THREAD_STATES.map((g) => [g, rows.filter((r) => r.state === g)] as [TeamThreadState, ThreadRow[]]).filter(([, l]) => l.length);
}
