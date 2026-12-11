import { CheckCheck, CircleAlert, CircleCheck, CircleDot, GitMerge, GitPullRequest as PrIcon, GitPullRequestClosed, GitPullRequestDraft, Loader2, type LucideIcon } from "lucide-react";

import type { GitPullRequest, SessionSummary, TeamThreadState } from "@somnio/protocol";

/** Each state's mark and name: the name is only ever a tooltip. */
export const THREAD_STATE: Record<TeamThreadState, { icon: LucideIcon; label: string; tone: string }> = {
  review: { icon: PrIcon, label: "Ready for review", tone: "s-ok" },
  waiting: { icon: CircleDot, label: "Waiting on you", tone: "s-awaiting" },
  working: { icon: Loader2, label: "Working", tone: "s-running" },
  landing: { icon: GitMerge, label: "Landing", tone: "s-running" },
  idle: { icon: CircleCheck, label: "Idle", tone: "s-done" },
  resolved: { icon: CheckCheck, label: "Resolved", tone: "s-done" },
};

/** Where a Team's thread stands, as one mark (the Team pane and the session list share it): its state, or its pull request once it has one. */
export function ThreadMark({ s, state, pr, size = 14 }: { s: SessionSummary; state: TeamThreadState; pr?: GitPullRequest; size?: number }) {
  const label = pr ? `${THREAD_STATE[state].label} · #${pr.number}` : THREAD_STATE[state].label;
  const mark = (Icon: LucideIcon, tone: string, spin = false) => (
    <span className="team-st" title={label} aria-label={label} data-thread-state={state}>
      <Icon size={size} className={`sa-st ${tone}${spin ? " spin" : ""}`} />
    </span>
  );
  if (state === "waiting") return s.status === "error" || s.turnState?.state === "failed" ? mark(CircleAlert, "s-error") : mark(CircleDot, "s-awaiting");
  if (state === "working") return mark(Loader2, "s-running", true);
  if (state === "review") return mark(pr?.draft ? GitPullRequestDraft : PrIcon, pr?.draft ? "s-done" : "s-ok");
  if (state === "landing") return mark(GitMerge, "s-running");
  if (state === "resolved") return mark(pr?.state === "merged" ? GitMerge : pr?.state === "closed" ? GitPullRequestClosed : CheckCheck, pr?.state === "merged" ? "s-merged" : "s-done");
  return mark(CircleCheck, "s-done");
}
