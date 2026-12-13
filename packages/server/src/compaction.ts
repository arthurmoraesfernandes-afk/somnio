import type { TranscriptItem } from "@somnio/protocol";

type Notice = Extract<TranscriptItem, { type: "notice" }>;

/** One part of a compaction: its marker (text only) or its continuity summary. `text` is the vendor's marker label. */
export interface CompactionPart {
  id: string;
  text: string;
  at?: number;
  summary?: string;
}

/** Claude Code's marker label. */
export const COMPACTED = "Conversation compacted";
/** The label Codex and ACP agents' markers keep. */
export const CODEX_COMPACTED = "Context compacted";

/** Claude Code's continuity prompt opens with this line (the record that carries it is not always flagged). */
const CLAUDE_SUMMARY = /^\s*This session is being continued from a previous conversation\b/;

/** True for the user message Claude Code writes after compacting: the summary the model continues from. */
export function isClaudeCompactSummary(rec: any, text: string | null | undefined): boolean {
  if (rec?.isCompactSummary || rec?.is_compact_summary) return true;
  return typeof text === "string" && CLAUDE_SUMMARY.test(text);
}

/** The compaction notice a new part belongs to: the newest one, with nothing said since. */
function openCompaction(items: readonly TranscriptItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "notice" && it.compaction) return i;
    if (it.type === "user" || it.type === "assistant" || it.type === "tool" || it.type === "thinking") return -1;
  }
  return -1;
}

/**
 * Adds a compaction's marker or its continuity summary to a transcript as one notice: whichever part
 * comes second (vendors write them in either order) merges into the first. Returns the notice.
 */
export function addCompaction(items: TranscriptItem[], part: CompactionPart): Notice {
  const i = openCompaction(items);
  const notice = liveCompaction(i >= 0 ? items[i] : undefined, part);
  if (i >= 0 && notice.id === items[i]!.id) items[i] = notice;
  else items.push(notice);
  return notice;
}

/**
 * The same merge for a live transcript, where items are kept by id: `cur` is the compaction notice
 * the driver upserted last, if the conversation has not moved on since. A summary joins a marker
 * that has none yet; a marker joins a notice that has a summary (vendors that write the summary
 * first). A second marker or a second summary is a compaction of its own.
 */
export function liveCompaction(cur: TranscriptItem | undefined, part: CompactionPart): Notice {
  const summary = part.summary?.trim() || undefined;
  if (cur?.type === "notice" && cur.compaction && (summary ? !cur.detail : !!cur.detail)) return { ...cur, ...(summary ? { detail: summary } : {}) };
  return { type: "notice", id: part.id, level: "info", text: part.text, compaction: true, at: part.at, ...(summary ? { detail: summary } : {}) };
}
