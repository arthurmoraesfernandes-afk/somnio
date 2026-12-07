import type { SessionSummary, TranscriptItem } from "@somnio/protocol";

import { parseJson, type Helpers } from "./helper-models.js";

/**
 * The vendors' own helper automations (see HELPER_AUTOMATIONS), run on Somnio's helper models.
 * Each takes the transcript Somnio already holds, so it works the same for every vendor's session.
 */

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;
type Prefer = string | undefined;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const asText = (v: unknown) => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));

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
  const { text } = await h.ask(h.prompt("recap"), conversationText(items, 10_000), 160, prefer);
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
  const { text } = await h.ask(h.prompt("suggestion"), conversationText(items, 8000), 40, prefer).catch((e: unknown) => {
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
  const { text } = await h.ask(h.prompt("status"), input, 300, prefer);
  const j = parseJson(text);
  const state = j?.state;
  if (state !== "done" && state !== "working" && state !== "blocked" && state !== "failed") return null;
  const detail = clip(oneLine(String(j.detail ?? "")), 120);
  const needs = state === "blocked" && typeof j.needs === "string" && j.needs.trim() ? clip(oneLine(j.needs), 200) : undefined;
  return { state, detail, ...(needs ? { needs } : {}), at: Date.now() };
}

/** Runs of tool calls in a turn, split by replies and prompts (Claude Code labels each batch). Thinking and notices don't split a run. */
export function toolRuns(turn: TranscriptItem[], min = 2): ToolItem[][] {
  const runs: ToolItem[][] = [];
  let run: ToolItem[] = [];
  const flush = () => {
    if (run.length >= min) runs.push(run);
    run = [];
  };
  for (const it of turn) {
    if (it.type === "tool") {
      if (!it.parentToolId) run.push(it);
    } else if (it.type === "assistant" || it.type === "user") flush();
  }
  flush();
  return runs;
}

/** Tool group label (Claude Code's tool_use_summary_generation): a git-subject-like line for a run of calls. */
export async function toolLabel(h: Helpers, tools: ToolItem[], intent: string, prefer?: Prefer): Promise<string> {
  const calls = tools
    .slice(0, 30)
    .map((t) => `Tool: ${t.name}\nInput: ${clip(oneLine(asText(t.input) || t.title), 300)}\nOutput: ${clip(oneLine(t.output ?? ""), 300)}`)
    .join("\n\n");
  const input = `${intent ? `User's intent (from assistant's last message): ${intent.slice(0, 200)}\n\n` : ""}Tools completed:\n\n${calls}\n\nLabel:`;
  const { text } = await h.ask(h.prompt("toolLabels"), input, 30, prefer);
  return clip(oneLine(text.split(/\r?\n/)[0]!).replace(/^["'`*-\s]+|["'`*.\s]+$/g, ""), 60);
}

/** Subagent progress (Claude Code's agent_summary): what it is doing, 3-5 words, -ing. */
export async function progress(h: Helpers, items: TranscriptItem[], task: string, previous: string | undefined, prefer?: Prefer): Promise<string> {
  const recent: string[] = [];
  const open: string[] = [];
  for (const it of items.slice(-40)) {
    if (it.type === "assistant" && it.text.trim()) recent.push(`said: ${clip(oneLine(it.text), 300)}`);
    else if (it.type === "tool") (it.status === "running" || it.status === "pending" ? open : recent).push(`${it.status === "running" || it.status === "pending" ? "" : "did: "}${it.name} - ${clip(oneLine(it.title), 160)}${it.status === "error" ? " (failed)" : ""}`);
  }
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const notes = [
    task && `<task>\n${esc(clip(task, 800))}\n</task>`,
    recent.length && `<recent_steps>\n${recent.slice(-12).map(esc).join("\n")}\n</recent_steps>`,
    open.length && `<started_not_finished>\n${open.map(esc).join("\n")}\n</started_not_finished>`,
    previous && `Previous: ${previous} — keep it if the agent is still doing that; otherwise say what is new.`,
  ]
    .filter(Boolean)
    .join("\n");
  const { text } = await h.ask(h.prompt("progress"), notes, 30, prefer);
  return clip(oneLine(text.split(/\r?\n/)[0]!).replace(/^["'`*\s]+|["'`*.\s]+$/g, ""), 60);
}

/** Retitle on a new topic (Claude Code's terminal_update_title): a new 2-3 word title, or null when the topic is the same. */
export async function retitle(h: Helpers, prompt: string, prefer?: Prefer): Promise<string | null> {
  const { text } = await h.ask(h.prompt("retitle"), prompt.slice(0, 4000), 60, prefer);
  const j = parseJson(text);
  if (j?.isNewTopic !== true || typeof j.title !== "string") return null;
  return clip(j.title.replace(/^["'`*#\s]+|["'`*.\s]+$/g, ""), 80) || null;
}

/** Pull request / commit texts (Claude Code's ship_pr_texts): a title under 70 characters and a Summary + Test plan body. */
export async function prTexts(h: Helpers, files: string[], conversation: string, kind: "commit" | "prTexts" = "prTexts", prefer?: Prefer): Promise<{ title: string; body: string }> {
  const input = `<files>\n${files.slice(0, 200).join("\n")}\n</files>\n\n<conversation>\n${conversation || "(none)"}\n</conversation>`;
  const { text } = await h.ask(h.prompt(kind), input, 700, prefer);
  const j = parseJson(text);
  const title = typeof j?.title === "string" ? oneLine(j.title).replace(/\.$/, "").slice(0, 100) : "";
  const body = typeof j?.body === "string" ? j.body.trim() : "";
  if (!title) throw new Error("The helper model wrote no title");
  return { title, body };
}

/** A git branch name for a worktree (Claude Code's teleport_generate_title), always under somnio/. */
export async function branchName(h: Helpers, description: string, prefer?: Prefer): Promise<string | null> {
  const { text } = await h.ask(h.prompt("branch"), `<description>${description.slice(0, 2000)}</description>`, 80, prefer);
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
