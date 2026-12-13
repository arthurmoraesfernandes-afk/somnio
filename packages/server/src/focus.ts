import type { SessionSummary, TranscriptItem } from "@somnio/protocol";

import type { Helpers } from "./helper-models.js";

/**
 * The Focus view's Final Messages: everything an agent said during one turn, as one message, made
 * when the turn ends. A helper model that passed Somnio's fidelity benchmark writes it
 * (docs/final-message-benchmark.md); otherwise the session's own agent does, through Somnio's
 * final_message tool, when the person picked Focus (or it runs in the cloud); otherwise Focus shows
 * the turn's last message. The original messages stay in the transcript; other views show them.
 */

type Assistant = Extract<TranscriptItem, { type: "assistant" }>;
export type FinalItem = Extract<TranscriptItem, { type: "final" }>;

/** One turn: the prompt that opened it (any user item, a message from another session included) and what followed. */
export interface Turn {
  /** The opening user item's id; "" for rows before the first prompt. */
  id: string;
  prompt: string;
  items: TranscriptItem[];
  /** When the opening prompt was sent (ms), if known. */
  at?: number;
}

/** Every turn of a transcript, oldest first. */
export function turnsOf(items: TranscriptItem[]): Turn[] {
  const out: Turn[] = [];
  let cur: Turn = { id: "", prompt: "", items: [] };
  for (const it of items) {
    if (it.type === "user") {
      if (cur.id || cur.items.length) out.push(cur);
      cur = { id: it.id, prompt: it.text, items: [], ...(it.at !== undefined ? { at: it.at } : {}) };
    } else cur.items.push(it);
  }
  if (cur.id || cur.items.length) out.push(cur);
  return out;
}

/** The turn's own messages (a subagent's, shown inside its card, aren't), in order. */
export function turnMessages(turn: Turn): Assistant[] {
  return turn.items.filter((it): it is Assistant => it.type === "assistant" && !it.parentToolId && !!it.text.trim());
}

export const finalId = (turnId: string) => `f_${turnId}`;

/** A turn's Final Message, if one was made (it is found by its turn: one made late sits after later prompts). */
export function finalOf(items: TranscriptItem[], turnId: string): FinalItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "final" && it.turn === turnId) return it;
  }
  return undefined;
}

/**
 * The index of the first turn Focus shows: Focus never applies to turns that began before the person
 * turned it on. Once one turn is in Focus, every later one is (a prompt without a time, say).
 */
export function firstFocusTurn(s: Pick<SessionSummary, "focusSince">, turns: Pick<Turn, "at">[]): number {
  const since = s.focusSince;
  if (since === undefined) return 0;
  const i = turns.findIndex((t) => t.at !== undefined && t.at >= since);
  return i < 0 ? turns.length : i;
}

/** Whether a session's transcript defaults to Focus: nested sessions and subagents, unless the person picked a view. */
export function focusOn(s: SessionSummary): boolean {
  if (s.view) return s.view === "focus";
  return s.kind === "subagent" || (!!s.nestedUnder && !s.side && !s.role);
}

/**
 * The answer Focus shows for a finished turn (as the web's focusRows picks it): its Final Message
 * unless the turn outgrew it by more than a closing line, else its last message.
 */
export function focusAnswer(items: TranscriptItem[], turn: Turn): string {
  const messages = turnMessages(turn);
  const stored = turn.id ? finalOf(items, turn.id) : undefined;
  const usable = stored && messages.filter((m) => !stored.sources.includes(m.id)).length <= 1 ? stored : undefined;
  return usable?.text ?? messages[messages.length - 1]?.text ?? "";
}

/** A Final Message made from `sources` is out of date: messages were added to its turn since. */
export function stale(f: FinalItem, messages: Assistant[]): boolean {
  const have = new Set(f.sources);
  return messages.some((m) => !have.has(m.id));
}

// ---------------------------------------------------------------------------
// Fidelity checks a Final Message must pass before it is used (and the benchmark's automatic part)
// ---------------------------------------------------------------------------

const URL = /https?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/g;
// owner/repo#12, #12, PR 12, pull/12, issue 12
const REF = /(?:[\w.-]+\/[\w.-]+)?#\d+\b|\b(?:PR|pull request|issue)\s+#?\d+\b/gi;
// Somnio session ids and the vendors' (s_..., session_...), and commit hashes.
const SESSION = /\b(?:s_[a-z0-9]{8,}|session_[A-Za-z0-9]{8,})\b/g;
const HASH = /\b[0-9a-f]{7,40}\b/g;
// Paths: something with a slash or a file extension, not a URL.
const PATH = /(?<![\w/:.])(?:\.{0,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|cjs|mjs|json|md|py|rs|go|java|kt|swift|rb|css|scss|html|yml|yaml|toml|sh|txt|sql|lock)\b/g;
// Numbers that carry information: two or more digits, decimals, versions, percentages, sizes.
const NUMBER = /\b\d+(?:[.,]\d+)*(?:%|ms|s|MB|GB|KB|k)?\b/g;

function all(re: RegExp, text: string): string[] {
  return [...text.matchAll(re)].map((m) => m[0]);
}

const norm = (s: string) => s.replace(/[`*_]/g, "").toLowerCase();

/** The references a text carries: links, PR or issue numbers, session ids, commit hashes and paths. */
export function referencesOf(text: string): string[] {
  const urls = all(URL, text);
  const rest = urls.reduce((t, u) => t.split(u).join(" "), text);
  const refs = [...all(REF, rest), ...all(SESSION, rest), ...all(HASH, rest).filter((h) => /\d/.test(h) && /[a-f]/.test(h)), ...all(PATH, rest)];
  return [...new Set([...urls, ...refs.map((r) => r.replace(/^\.\//, "").replace(/[.,;:]+$/, ""))])];
}

/** Numbers with at least two significant characters (counts, sizes, versions, durations). */
function numbersOf(text: string): string[] {
  const noRefs = referencesOf(text).reduce((t, r) => t.split(r).join(" "), text);
  return [...new Set(all(NUMBER, noRefs).filter((n) => n.replace(/\D/g, "").length >= 2))];
}

/** The questions in a text: sentences that end with a question mark. */
export function questionsOf(text: string): string[] {
  // One pass (a regex for this backtracks quadratically over long runs without punctuation): a
  // question is the text since the last ".", "!", newline or "?" up to a "?" that ends a word.
  const t = text.replace(/```[\s\S]*?```/g, " ");
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "." || c === "!" || c === "\n") start = i + 1;
    else if (c === "?") {
      const next = t[i + 1];
      if (next === undefined || /\s/.test(next)) {
        const q = t.slice(start, i + 1).trim();
        if (q.length > 3) out.push(q);
      }
      start = i + 1;
    }
  }
  return out;
}

export interface Fidelity {
  /** References and numbers in the sources the Final Message lost. */
  missing: string[];
  /** References and numbers in the Final Message that no source has. */
  invented: string[];
  /** The sources asked the person something and the Final Message asks nothing. */
  droppedQuestion: boolean;
}

/**
 * What a Final Message lost or made up, by the things that can be checked without a model: every
 * link, PR or issue number, session id, commit, path and number must survive, none may appear from
 * nowhere (the request counts as a source for that), and a question to the person must still be asked.
 */
export function fidelity(sources: string[], final: string, request = ""): Fidelity {
  const src = sources.join("\n\n");
  const inFinal = norm(final);
  const want = [...referencesOf(src), ...numbersOf(src)];
  const missing = want.filter((r) => !inFinal.includes(norm(r)));
  return { missing: [...new Set(missing)], ...additions(sources, final, request) };
}

/** The part of the fidelity check for a text that leaves things out by design (a handback): nothing made up, no question dropped. */
export function additions(sources: string[], final: string, request = ""): Omit<Fidelity, "missing"> {
  // Naming what the person asked about (their file, their PR) is not making it up.
  const inSrc = norm(`${sources.join("\n\n")}\n\n${request}`);
  const got = [...referencesOf(final), ...numbersOf(final)];
  const invented = got.filter((r) => !inSrc.includes(norm(r)));
  // The questions of the turn's last message are the ones still open when it ends: as many must be asked.
  const asked = questionsOf(sources[sources.length - 1] ?? "").length;
  return { invented: [...new Set(invented)], droppedQuestion: questionsOf(final).length < asked };
}

export const faithful = (f: Fidelity) => !f.missing.length && !f.invented.length && !f.droppedQuestion;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The helper model's input: the request and the turn's messages, numbered. */
export function finalInput(prompt: string, messages: string[]): string {
  const esc = (s: string) => s.replace(/<\/?(request|messages|message)\b[^>]*>/gi, (m) => m.replace(/</g, "&lt;"));
  return [`<request>\n${esc(clip(prompt, 3000))}\n</request>`, `<messages>\n${messages.map((m, i) => `<message n="${i + 1}">\n${esc(clip(m, 12_000))}\n</message>`).join("\n")}\n</messages>`].join("\n\n");
}

/** A Final Message from a helper model, checked; throws when no passing model answered or the answer fails the checks. */
export async function consolidate(h: Helpers, prompt: string, messages: string[], prefer?: string): Promise<{ text: string; engine: string; costUsd?: number }> {
  const size = messages.reduce((n, m) => n + m.length, 0);
  // Room for everything: a Final Message is rarely much shorter than the facts it has to keep.
  const maxTokens = Math.min(4000, Math.max(400, Math.ceil(size / 3)));
  const res = await h.ask(h.prompt("final"), finalInput(prompt, messages), maxTokens, prefer, "final");
  const text = res.text.trim().replace(/^```(?:markdown|md)?\n([\s\S]*)\n```$/, "$1").trim();
  if (!text) throw new Error(`${res.engine} wrote no Final Message`);
  const f = fidelity(messages, text, prompt);
  if (!faithful(f)) throw new Error(`${res.engine}'s Final Message failed the fidelity check: ${[f.missing.length && `lost ${f.missing.slice(0, 5).join(", ")}`, f.invented.length && `added ${f.invented.slice(0, 5).join(", ")}`, f.droppedQuestion && "dropped the question"].filter(Boolean).join("; ")}`);
  return { text, engine: res.engine, ...(res.costUsd ? { costUsd: res.costUsd } : {}) };
}

/** What the agent is asked to do at the end of a turn when no helper model may write its Final Message. */
export const AGENT_FINAL_ASK =
  "This session is shown in Somnio's Focus view, where the person reads one Final Message per turn instead of every message. As the last step of each turn, call the somnio final_message tool once with that message: everything you said during the turn, consolidated. Keep every fact, decision, number, file path, command, link, pull request and session reference and every question to the person; add nothing; lead with the outcome.";

/** The same ask for a cloud session, which reaches Somnio through <somnio-request> blocks. */
export const CLOUD_FINAL_ASK =
  'This session is shown in Somnio\'s Focus view, where the person reads one Final Message per turn instead of every message. End each reply that ends your turn with <somnio-request>{"tool":"final_message","arguments":{"text":"..."}}</somnio-request> holding everything you said during the turn, consolidated: keep every fact, decision, number, file path, command, link, pull request and session reference and every question to the person; add nothing; lead with the outcome. Somnio sends nothing back for it.';
