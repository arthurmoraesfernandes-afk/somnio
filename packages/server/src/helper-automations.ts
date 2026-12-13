import { TOOL_BATCH, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { parseJson, type Helpers } from "./helper-models.js";

/**
 * The vendors' own helper automations (see HELPER_AUTOMATIONS), run on Somnio's helper models.
 * Each takes the transcript Somnio already holds, so it works the same for every vendor's session.
 */

type Prefer = string | undefined;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The items of the latest turn: everything after the last prompt the user typed. */
export function lastTurn(items: TranscriptItem[]): TranscriptItem[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "user" && !it.from) return items.slice(i);
  }
  return items;
}

/** A plain-text tail of a conversation: prompts, replies and the tools called, newest last, at most `max` characters. */
export function conversationText(items: TranscriptItem[], max = 8000): string {
  const lines: string[] = [];
  let size = 0;
  for (let i = items.length - 1; i >= 0 && size < max; i--) {
    const it = items[i]!;
    const line =
      it.type === "user" ? `User: ${clip(it.text, 2000)}` : it.type === "assistant" ? `Assistant: ${clip(it.text, 3000)}` : it.type === "tool" && !it.parentToolId ? `[called ${it.name}: ${clip(oneLine(it.title), 160)}${it.status === "error" ? " (failed)" : ""}]` : "";
    if (!line) continue;
    lines.push(line);
    size += line.length;
  }
  const text = lines.reverse().join("\n\n");
  return text.length > max ? text.slice(text.length - max) : text;
}

/** The text of the last reply in `items`. */
function lastReply(items: TranscriptItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "assistant" && it.text.trim()) return it.text;
  }
  return "";
}

/** Away recap (Claude Code's away_summary): goal, where it stands, the next action. */
export async function recap(h: Helpers, items: TranscriptItem[], prefer?: Prefer): Promise<string> {
  const { text } = await h.ask(h.prompt("recap"), conversationText(items, 10_000), 160, prefer, "recap");
  return clip(oneLine(text), 400);
}

/** Claude Code drops suggestions that are evaluative, in the agent's voice, questions or several sentences. */
export function usableSuggestion(raw: string): string | null {
  const s = raw
    .trim()
    .replace(/^<(suggestion|response|output|answer|result)>([\s\S]*)<\/\1>$/i, "$2")
    .replace(/^\s*(suggested\s+(response|reply|input|prompt)|suggestion|response|reply|answer|output|result)\s*[:：]\s*/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
  if (!s || /\n/.test(s)) return null;
  const words = s.split(/\s+/).length;
  if (words > 12) return null;
  if (/^(let me|i'll|i will|here's|here is|sure|okay|ok,)/i.test(s)) return null;
  if (/^(looks good|thanks|thank you|great|nice|perfect)\b/i.test(s)) return null;
  if (/\?\s*$/.test(s)) return null;
  if (/^(nothing|none|silence|\(silence\)|n\/a)\.?$/i.test(s)) return null;
  if ((s.match(/[.!?](\s|$)/g) ?? []).length > 1) return null;
  return s;
}

/** Next prompt suggestion (Claude Code's prompt_suggestion): what the user would type next, or null. */
export async function suggestion(h: Helpers, items: TranscriptItem[], prefer?: Prefer): Promise<string | null> {
  const { text } = await h.ask(h.prompt("suggestion"), conversationText(items, 8000), 40, prefer, "suggestion").catch((e: unknown) => {
    // "Or nothing": an empty reply is a valid answer.
    if (e instanceof Error && /returned nothing/.test(e.message)) return { text: "" };
    throw e;
  });
  return usableSuggestion(text);
}

export type TurnState = NonNullable<SessionSummary["turnState"]>;

/** Turn state (Claude Code's agent_classifier): done, working, blocked or failed, with a one-line detail. */
export async function turnState(h: Helpers, items: TranscriptItem[], prev: TurnState | undefined, prefer?: Prefer): Promise<TurnState | null> {
  const turn = lastTurn(items);
  const ask = turn[0]?.type === "user" ? clip(turn[0].text, 1500) : "";
  const input = [
    `Previous state: ${prev?.state ?? "none"}`,
    ask && `Latest ask from the user:\n${ask}`,
    `Tail of what the agent just said:\n${clip(lastReply(turn) || conversationText(turn, 3000), 3000)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const { text } = await h.ask(h.prompt("status"), input, 300, prefer, "status");
  const j = parseJson(text);
  const state = j?.state;
  if (state !== "done" && state !== "working" && state !== "blocked" && state !== "failed") return null;
  const detail = clip(oneLine(String(j.detail ?? "")), 120);
  const needs = state === "blocked" && typeof j.needs === "string" && j.needs.trim() ? clip(oneLine(j.needs), 200) : undefined;
  return { state, detail, ...(needs ? { needs } : {}), at: Date.now() };
}

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;

/** A subsession's own tool calls, in order (not the calls its own subagents made inside a tool). */
export function topTools(items: TranscriptItem[]): ToolItem[] {
  return items.filter((it): it is ToolItem => it.type === "tool" && !it.parentToolId);
}

/**
 * How many of `tools` the phrases already cover: the calls up to the last one covered, when it is
 * still there; else the count, unless the transcript holds fewer calls than that (it is still being
 * read, or was cut): then all of them, so nothing is summed up twice.
 */
export function coveredCalls(tools: ToolItem[], b: { calls: number; last?: string } | undefined): number {
  if (!b) return 0;
  if (b.last) {
    const at = tools.findIndex((t) => t.id === b.last);
    if (at >= 0) return at + 1;
  }
  return Math.min(b.calls, tools.length);
}

/**
 * The next batch of tool calls to sum up after the first `covered`: TOOL_BATCH finished calls, or,
 * once the turn has ended, whatever is left (a shorter last batch). Null while it is not due.
 */
export function nextBatch(tools: ToolItem[], covered: number, ended: boolean): ToolItem[] | null {
  const take = tools.slice(covered, covered + TOOL_BATCH);
  if (!take.length) return null;
  if (take.length < TOOL_BATCH && !ended) return null;
  // A call still running finishes in this batch: wait for it, unless the turn is over.
  if (!ended && take.some((t) => t.status === "running" || t.status === "pending")) return null;
  return take;
}

/** Subagent summaries (Claude Code's agent_summary, per batch): one short past-tense phrase for a batch of tool calls. */
export async function batchPhrase(h: Helpers, calls: ToolItem[], task: string, previous: string[], prefer?: Prefer): Promise<string> {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = calls.map((t) => {
    const input = t.input === undefined ? "" : JSON.stringify(t.input);
    return `${t.name} - ${clip(oneLine(t.title), 160)}${t.status === "error" ? " (failed)" : ""}${input ? `: ${clip(input, 200)}` : ""}`;
  });
  const notes = [
    task && `<task>\n${esc(clip(task, 800))}\n</task>`,
    previous.length && `<earlier_phrases>\n${esc(previous.slice(-6).join(", "))}\n</earlier_phrases>`,
    `<tool_calls>\n${lines.map(esc).join("\n")}\n</tool_calls>`,
  ]
    .filter(Boolean)
    .join("\n");
  const { text } = await h.ask(h.prompt("progress"), notes, 30, prefer, "progress");
  return clip(oneLine(text.split(/\r?\n/)[0]!).replace(/^["'`*\s]+|["'`*.\s]+$/g, "").replace(/,/g, ";"), 60);
}

/** Retitle on a new topic (Claude Code's terminal_update_title): a new 2-3 word title, or null when the topic is the same. */
export async function retitle(h: Helpers, prompt: string, prefer?: Prefer): Promise<string | null> {
  const { text } = await h.ask(h.prompt("retitle"), prompt.slice(0, 4000), 60, prefer, "retitle");
  const j = parseJson(text);
  if (j?.isNewTopic !== true || typeof j.title !== "string") return null;
  return clip(j.title.replace(/^["'`*#\s]+|["'`*.\s]+$/g, ""), 80) || null;
}

/** Pull request / commit texts (Claude Code's ship_pr_texts): a title under 70 characters and a Summary + Test plan body. */
export async function prTexts(h: Helpers, files: string[], conversation: string, kind: "commit" | "prTexts" = "prTexts", prefer?: Prefer): Promise<{ title: string; body: string }> {
  const input = `<files>\n${files.slice(0, 200).join("\n")}\n</files>\n\n<conversation>\n${conversation || "(none)"}\n</conversation>`;
  const { text } = await h.ask(h.prompt(kind), input, 700, prefer, kind);
  const j = parseJson(text);
  const title = typeof j?.title === "string" ? oneLine(j.title).replace(/\.$/, "").slice(0, 100) : "";
  const body = typeof j?.body === "string" ? j.body.trim() : "";
  if (!title) throw new Error("The helper model wrote no title");
  return { title, body };
}

/** A git branch name for a worktree (Claude Code's teleport_generate_title), always under somnio/. */
export async function branchName(h: Helpers, description: string, prefer?: Prefer): Promise<string | null> {
  const { text } = await h.ask(h.prompt("branch"), `<description>${description.slice(0, 2000)}</description>`, 80, prefer, "branch");
  const raw = parseJson(text)?.branch;
  return typeof raw === "string" ? safeBranch(raw) : null;
}

/** somnio/<lowercase-dashed words>, or null when nothing usable is left. */
export function safeBranch(raw: string): string | null {
  const words = raw
    .toLowerCase()
    .replace(/^(somnio|claude)\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return words ? `somnio/${words}` : null;
}
