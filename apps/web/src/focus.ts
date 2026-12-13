import type { AppSettings, SessionSummary, TranscriptItem, TranscriptView } from "@somnio/protocol";

/**
 * The Focus view: each finished turn is its Final Message, with every call the turn made folded
 * under it. A running turn shows its calls live and none of the agent's interim messages. The
 * originals stay in the transcript and the other views; the Final Message can show them.
 */

type Assistant = Extract<TranscriptItem, { type: "assistant" }>;
type Final = Extract<TranscriptItem, { type: "final" }>;

/** A session's view: the person's pick, else Focus for nested sessions and subagents, else the app setting. */
export function sessionView(s: Pick<SessionSummary, "view" | "kind" | "nestedUnder" | "side" | "role"> | undefined, settings?: Pick<AppSettings, "transcriptView"> | null): TranscriptView {
  if (s?.view) return s.view;
  if (s && (s.kind === "subagent" || (s.nestedUnder && !s.side && !s.role))) return "focus";
  return settings?.transcriptView ?? "normal";
}

/** One finished turn as Focus shows it. */
export interface FocusTurn {
  /** The id of the prompt that opened the turn ("" for rows before the first prompt). */
  id: string;
  /** The Final Message: the stored one, or the turn's last message when there is none (or it is out of date). */
  text: string;
  final?: Final;
  /** The messages it was made from, oldest first. */
  sources: Assistant[];
  /** Everything else the turn did, folded under it. */
  folded: TranscriptItem[];
}

/**
 * The index where Focus starts (items.length when it starts later): rows before it are from before
 * Focus was turned on. Once a turn is in Focus, every later one is (a prompt without a time, say).
 */
export function focusStart(items: TranscriptItem[], since?: number): number {
  if (since === undefined) return 0;
  const i = items.findIndex((it) => it.type === "user" && it.at !== undefined && it.at >= since);
  return i < 0 ? items.length : i;
}

/** A row of the Focus view: an item shown as is (with its index), or a finished turn. */
export type FocusRow = { it: TranscriptItem; i: number; turn?: undefined } | { turn: FocusTurn; key: string; it?: undefined; i?: undefined };

/** Rows that stay in view in a finished turn: what the person must answer or see, never folded away. */
function staysInView(it: TranscriptItem, lastPlan: number, i: number): boolean {
  switch (it.type) {
    case "question":
      return true;
    case "permission":
      return !it.resolution;
    case "signin":
      return it.state === "active";
    case "notice":
      return it.level === "error";
    case "plan":
      return i === lastPlan;
    case "result":
      return true;
    default:
      return false;
  }
}

/**
 * The rows of a transcript in Focus. `liveFrom` is the index of the prompt that opened the running
 * turn (-1 when no turn runs): that turn and anything after it show as they come, minus messages.
 * `since` is when the person turned Focus on: turns opened before it keep every row, as they were.
 */
export function focusRows(items: TranscriptItem[], liveFrom: number, since?: number): FocusRow[] {
  const finals = new Map<string, Final>();
  for (const it of items) if (it.type === "final") finals.set(it.turn, it);
  const lastPlan = items.reduce((acc, it, i) => (it.type === "plan" ? i : acc), -1);
  const out: FocusRow[] = [];
  const from = focusStart(items, since);
  let i = 0;
  while (i < items.length) {
    const head = items[i]!;
    const start = i;
    if (head.type === "user") {
      out.push({ it: head, i });
      i++;
    }
    let end = i;
    while (end < items.length && items[end]!.type !== "user") end++;
    if (start < from) {
      for (let k = i; k < end; k++) out.push({ it: items[k]!, i: k });
      i = end;
      continue;
    }
    const live = liveFrom >= 0 && (start >= liveFrom || end > liveFrom);
    if (live) {
      for (let k = i; k < end; k++) {
        const it = items[k]!;
        // A running turn: calls as they come, no interim messages; questions and requests in view.
        if ((it.type === "assistant" && !it.parentToolId) || it.type === "final") continue;
        out.push({ it, i: k });
      }
    } else {
      const sources: Assistant[] = [];
      const folded: TranscriptItem[] = [];
      const shown: { it: TranscriptItem; i: number }[] = [];
      for (let k = i; k < end; k++) {
        const it = items[k]!;
        if (it.type === "final") continue;
        if (it.type === "assistant" && !it.parentToolId) {
          if (it.text.trim()) sources.push(it);
        } else if (staysInView(it, lastPlan, k)) shown.push({ it, i: k });
        else if (it.type !== "plan") folded.push(it);
      }
      const turnId = head.type === "user" ? head.id : "";
      const stored = turnId ? finals.get(turnId) : undefined;
      // A Final Message the turn outgrew (more than a closing line since) gives way to the last message.
      const usable = stored && sources.filter((m) => !stored.sources.includes(m.id)).length <= 1 ? stored : undefined;
      const text = usable?.text ?? sources[sources.length - 1]?.text ?? "";
      const results = shown.filter((r) => r.it.type === "result");
      for (const r of shown) if (r.it.type !== "result") out.push(r);
      if (text || folded.length) out.push({ key: `t_${turnId || items[i]?.id || start}`, turn: { id: turnId, text, final: usable, sources, folded } });
      out.push(...results);
    }
    i = end;
  }
  return out;
}
