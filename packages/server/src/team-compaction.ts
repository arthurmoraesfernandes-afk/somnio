import { sessionLink, teamThreadState, type GitPullRequest, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { conversationText } from "./helper-automations.js";
import type { Helpers } from "./helper-models.js";

/**
 * A Team member's compaction (see teams.ts): the vendor's own summary keeps the conversation, but a
 * Team's state lives outside it (the brief, its threads and their pull requests, the lead's state
 * file). Somnio writes a Team-focused summary of it, shows it in the compaction marker and hands it,
 * with the Team's brief and the lead's state file, to the agent with its next prompt.
 */

/** The lead's state file in Team memory: kept up to date by the lead, handed back after compactions and restarts. */
export const STATE_FILE = "state.md";
/** How much of the state file goes back to the lead (characters). */
export const MAX_STATE = 8000;
/** A compaction older than this (a transcript read again, history) gets no summary. */
export const COMPACTION_FRESH_MS = 30 * 60_000;
/** The longest Team summary handed to an agent (characters). */
export const MAX_SUMMARY = 6000;

const clip = (t: string, max: number) => (t.length > max ? `${t.slice(0, max)}\n…` : t);

/** The state file's text as it goes back to the lead: trimmed, bounded, "" when there is none. */
export function boundedState(text: string | undefined): string {
  const t = (text ?? "").trim();
  return t ? clip(t, MAX_STATE) : "";
}

export interface TeamThreadFacts {
  summary: SessionSummary;
  pr?: GitPullRequest;
}

export interface TeamCompactionFacts {
  /** The Team's name. */
  name: string;
  /** The session that compacted. */
  session: SessionSummary;
  /** Whether it is the lead. */
  lead: boolean;
  /** The lead's first prompt: what the Team was started for. */
  goal?: string;
  instructions: string;
  memoryIndex: string;
  state: string;
  threads: TeamThreadFacts[];
  /** The vendor's own compaction summary, when it wrote one. */
  vendorSummary?: string;
  /** The session's transcript up to the compaction. */
  items: TranscriptItem[];
}

function prLine(pr: GitPullRequest): string {
  const state = pr.state === "open" && pr.draft ? "draft" : pr.state;
  const review = pr.review ? `, review ${pr.review.replace(/_/g, " ")}` : "";
  const ci = pr.summary !== "none" ? `, CI ${pr.summary}` : "";
  return `[#${pr.number}](${pr.url}) ${state}${review}${ci}`;
}

function threadLine(t: TeamThreadFacts, you: string): string {
  const s = t.summary;
  const parts = [teamThreadState(s, t.pr), t.pr && prLine(t.pr)].filter(Boolean).join(", ");
  return `- ${sessionLink(s.id, s.title.length > 120 ? `${s.title.slice(0, 120)}…` : s.title)}${s.id === you ? " (you)" : ""}: ${parts}`;
}

/** The helper model's input: each source in its own tag. */
export function teamCompactionInput(f: TeamCompactionFacts): string {
  const tag = (name: string, text: string | undefined, max: number) => (text?.trim() ? `<${name}>\n${clip(text.trim(), max)}\n</${name}>` : "");
  const threads = f.threads.map((t) => threadLine(t, f.session.id)).join("\n");
  return [
    tag("team", `${f.name}\nThis session: ${f.lead ? "the lead" : `a thread (${f.session.title})`}`, 400),
    tag("goal", f.goal, 1500),
    tag("instructions", f.instructions, 3000),
    tag("memory_index", f.memoryIndex, 1500),
    tag("state_file", f.state, 3000),
    tag("threads", threads, 3000),
    tag("vendor_summary", f.vendorSummary, 4000),
    tag("conversation", conversationText(f.items, 5000), 5000),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** A summary from what Somnio knows, for when no helper model answers: the goal and the threads with their pull requests. */
export function plainTeamSummary(f: TeamCompactionFacts): string {
  const open = f.threads.filter((t) => !t.summary.archived && (!t.pr || t.pr.state === "open"));
  const merged = f.threads.filter((t) => t.pr?.state === "merged");
  const out: string[] = [];
  if (f.goal?.trim()) out.push(`**Goal**: ${clip(f.goal.trim().replace(/\s+/g, " "), 400)}`);
  if (open.length) out.push(`**Threads**\n${open.slice(0, 30).map((t) => threadLine(t, f.session.id)).join("\n")}`);
  if (merged.length) out.push(`**Merged**\n${merged.slice(0, 30).map((t) => `- ${clip(t.summary.title, 120)}: ${prLine(t.pr!)}`).join("\n")}`);
  return clip(out.join("\n\n"), MAX_SUMMARY);
}

/** The helper model's Team-focused summary. */
export async function teamCompactionSummary(h: Helpers, f: TeamCompactionFacts, prefer?: string): Promise<string> {
  const { text } = await h.ask(h.prompt("teamCompaction"), teamCompactionInput(f), 900, prefer, "teamCompaction");
  return clip(text.trim(), MAX_SUMMARY);
}

/** A helper's summary that came in after the agent had resumed from the plain one. */
export function teamLateText(summary: string): string {
  return `<somnio-team-compaction>\nA fuller summary of where the Team stood at your last compaction:\n\n${summary.trim()}\n</somnio-team-compaction>`;
}

/** What the agent gets with its first prompt after compacting (after the Team's brief, which goes again). */
export function teamResumeText(summary: string | undefined, state: string, lead: boolean): string {
  const parts: string[] = ["Your context was compacted. The Team's brief above is current; this is where the Team stands."];
  if (summary?.trim()) parts.push(summary.trim());
  if (lead && state) parts.push(`Your state file (${STATE_FILE} in Team memory), as you last saved it:\n${state}`);
  else if (lead) parts.push(`You keep no ${STATE_FILE} in Team memory yet: write one now with where the Team stands.`);
  return `<somnio-team-compaction>\n${parts.join("\n\n")}\n</somnio-team-compaction>`;
}
