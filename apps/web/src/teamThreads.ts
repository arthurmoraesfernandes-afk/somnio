import { idLikeTitle, TEAM_THREAD_STATES, teamThreadState, type GitPullRequest, type SessionSummary, type TeamThreadState } from "@somnio/protocol";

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
  if (s.status === "running" || s.status === "starting") return s.batches?.phrases.at(-1) || "";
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

/** A Team's thread: a member session other than the lead and subagents. */
export const isThread = (s: SessionSummary): boolean => !!s.team && s.team !== s.id && s.kind !== "subagent";

/**
 * The session list without resolved threads (marked, merged or gone quiet): they stay in the Team
 * pane's Threads tab. One that still has a listed session under it stays, to hold that session.
 */
export function withoutResolvedThreads(rows: SessionSummary[], prs: Record<string, GitPullRequest>, now = Date.now()): SessionSummary[] {
  const drop = new Set(rows.filter((s) => isThread(s) && teamThreadState(s, prs[s.id], now) === "resolved").map((s) => s.id));
  if (!drop.size) return rows;
  const byId = new Map(rows.map((s) => [s.id, s]));
  for (const s of rows) {
    if (drop.has(s.id)) continue;
    for (let up = s.parentId ?? s.nestedUnder, d = 0; up && d < 32; up = byId.get(up)?.parentId ?? byId.get(up)?.nestedUnder, d++) drop.delete(up);
  }
  return rows.filter((s) => !drop.has(s.id));
}

/** The name a thread goes by in the Threads tab and the session list: its title, never an id. */
export const threadName = (s: Pick<SessionSummary, "title">): string => (idLikeTitle(s.title) ? "" : s.title);
