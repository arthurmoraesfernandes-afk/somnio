import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";

import { type ChoiceOption, cloudKind, type ImageAttachment, type MediaSupport, mediaKind, type PlanEntry, type SessionCloud, type TranscriptItem } from "@somnio/protocol";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { byteSize } from "../media.js";
import { cloudImagesNote, IMAGES_FOLLOW_NOTE, IMAGES_REF, imageFiles, type ImagesRemote, PUBLIC_IMAGES_OPT_IN, type PushedImages, pushCloudImages, removeCloudImages, verifiedRemote } from "../cloud-images.js";
import { killTree, resolveCommand, spawnAgent } from "../proc.js";
import { applyRelayResult, relayPrompt, relayRequest, relayResults } from "../cloud-relay.js";
import { claudeAccount, CloudEventsError, CloudEventsFeed, eventRecords, eventsTurnEnded, fetchCloudSession, postCloudControl, postCloudMessage } from "../cloud-events.js";
import { claudeExtraArgs } from "./claude.js";
import { promptTitle } from "../toolinfo.js";
import { parseClaudeTranscript } from "../history/claude.js";
import { isCopyPlaceholder } from "../toolinfo.js";
import { cloudReply, cloudResults, head, withoutCloudNote } from "../inbox.js";
import { trustClaudeFolder } from "../project-context.js";
import { claudeCloudUsage, codexCloudUsage, sameTokens } from "../cloud-usage.js";
import { type Driver, type DriverContext, type DriverSession, type TerminalHandle } from "./types.js";

/**
 * Cloud sessions: the conversation runs on the vendor's own cloud, started and steered through the
 * vendor's CLI, signed in with the user's own account. Somnio adds nothing the CLI doesn't do.
 *
 * - Claude Code: `claude --cloud "<task>"` creates the session (it needs a terminal, so it runs in a
 *   hidden one, where Somnio reads the session id off the screen, then exits); later messages go
 *   through `claude -p --cloud <id> --output-format json`. Neither returns the reply: Somnio reads the
 *   conversation back from the session's events (cloud-events.ts) with the account the CLI signed in,
 *   or, without a readable sign-in, with `claude -p --teleport <id>` and a hook that blocks the prompt
 *   (see sync()).
 * - Codex: `codex exec --cloud --json` (and `codex exec resume --cloud <id>`) streams the cloud
 *   run's events, which become the transcript.
 * - Any other CLI with a cloud mode that is interactive only (Antigravity's --remote-agent, which
 *   refuses --print and has no ACP or other scriptable remote route): its profile's `cloud`
 *   arguments (instead of its usual ones) run in the session's terminal and messages are typed into
 *   it. The conversation id its screen shows is kept, so a message after the screen closed reopens
 *   the same conversation (`{id}`), also after Somnio restarts.
 * - Any other ACP agent (relay): it runs inside a Claude Code cloud session. Each message goes to that
 *   session as above with a <somnio-relay> request line; a hook in the container runs the agent and
 *   blocks the prompt, so Claude's model never runs, and the agent's turn comes back in the transcript
 *   (see cloud-relay.ts).
 * Claude Code and Codex keep the profile's own arguments in front of the cloud ones.
 *
 * Images sent with a message: Codex takes them itself (`-i`, on `exec` and `exec resume`). Claude
 * Code's cloud commands take text only; its session takes words and image blocks together through the
 * events endpoint those commands use, called with the CLI's own account sign-in (cloud-events.ts). Where
 * that can't be done, and for a relayed agent or a typed-into screen, the images go to the session's own
 * repository when it is private (a public one only when nothing else can carry them and the person
 * opted in), and the message names that repository (cloud-images.ts); they are taken off it when the
 * turn ends, fails or is left, or the session closes. When no way works the send fails; images are
 * never left out quietly.
 */

/** How long after a cloud screen first shows something a message too long for its command line is typed in (ms). */
const TYPE_DELAY_MS = 500;
/** How long a cloud screen that shows nothing is waited for before the message is typed in anyway (ms). */
const TYPE_WAIT_MS = 10_000;

/** The largest image a Claude image block holds (Messages API). */
const CLAUDE_IMAGE_MAX = 5 * 1024 * 1024;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][0-9A-Za-z]|\u001b[=>78]/g;

/** Plain text of a terminal screen's output (escape sequences out). */
export function screenText(data: string): string {
  return data.replace(ANSI, "");
}

/** A Claude Code cloud session id and page on the CLI's screen, if it printed one. */
export function claudeCloudSession(text: string): { id: string; url?: string } | undefined {
  // Output arrives in chunks: an id counts only once something that can't be part of it follows.
  const url = /https:\/\/claude\.ai\/code\/((?:session|cse)_[A-Za-z0-9]{8,})(?=[^A-Za-z0-9])[^\s"'<>]*(?=[\s"'<>])/.exec(text);
  if (url) return { id: url[1]!, url: url[0] };
  const id = /\b((?:session|cse)_[A-Za-z0-9]{8,})(?=[^A-Za-z0-9])/.exec(text);
  return id ? { id: id[1]! } : undefined;
}

/**
 * The most a message may weigh to go on a CLI's command line. Windows caps a command line at 32,767
 * characters (CreateProcess, exit 206) and cmd.exe, which runs an npm .cmd shim, at 8,191; a shim's
 * quoting writes each % as 10 characters and each quote as 2. A message over it never goes on the
 * command line, on any system: each CLI takes it another way (stdin, or typed into its screen).
 */
export const COMMAND_LINE_TEXT_MAX = 4000;

/** Whether a message is short enough for a CLI's command line (COMMAND_LINE_TEXT_MAX). */
export function fitsCommandLine(text: string): boolean {
  let n = 0;
  for (const ch of text) {
    n += ch === "%" ? 10 : ch === '"' ? 2 : 1;
    if (n > COMMAND_LINE_TEXT_MAX) return false;
  }
  return true;
}

/**
 * What `claude --cloud=<task>` creates a session with when the first message is too long for the
 * command line: the message itself follows at once through `claude -p --cloud <id>`, which reads it
 * from stdin. The cloud's answer to this note alone isn't shown (claudeCloudItems).
 */
export const MESSAGE_FOLLOWS_NOTE = "<somnio-note>This session's first message arrives as the next message. Reply only with the word Waiting and end your turn.</somnio-note>";

/**
 * A profile's cloud arguments with the message, environment and conversation id filled in; a flag
 * whose value is empty goes too. Reopening a conversation (id) leaves the environment out: the
 * conversation already has one.
 */
export function cloudArgs(template: string[], prompt: string, env: string | undefined, id?: string): string[] {
  const out: string[] = [];
  if (id) env = undefined;
  for (const a of template) {
    const empty = (a.includes("{prompt}") && !prompt) || (a.includes("{env}") && !env) || (a.includes("{id}") && !id);
    if (empty) {
      if (out.length && out[out.length - 1]!.startsWith("-")) out.pop();
      continue;
    }
    out.push(a.replaceAll("{prompt}", prompt).replaceAll("{env}", env ?? "").replaceAll("{id}", id ?? ""));
  }
  return out;
}

/**
 * The conversation id a CLI's cloud screen shows, from its own resume hint: Antigravity prints
 * `agy --remote-agent --conversation=<id>` (the last one shown wins). Only that whole command counts,
 * so a `--resume` or `--conversation` in the agent's output or an echoed prompt names nothing.
 */
export function screenConversationId(text: string): string | undefined {
  let id: string | undefined;
  for (const m of text.matchAll(/(?<![\w.-])agy(?:\.exe)?[ \t]+--remote-agent[ \t]+--conversation[= ]([A-Za-z0-9][A-Za-z0-9_-]{7,})/g)) id = m[1];
  return id;
}

/** A Codex `exec --json` item as a transcript item (undefined for kinds the transcript doesn't show). */
export function codexExecItem(raw: Record<string, any>, id: string, done: boolean): TranscriptItem | undefined {
  const at = Date.now();
  switch (raw.type) {
    case "agent_message":
      return { type: "assistant", id, text: String(raw.text ?? ""), at };
    case "reasoning":
      return { type: "thinking", id, text: String(raw.text ?? ""), at };
    case "command_execution": {
      const failed = raw.status === "failed" || (done && typeof raw.exit_code === "number" && raw.exit_code !== 0);
      return { type: "tool", id, name: "shell", title: String(raw.command ?? ""), kind: "execute", input: { command: raw.command }, output: raw.aggregated_output || undefined, status: failed ? "error" : done ? "done" : "running", at };
    }
    case "file_change": {
      const changes: { path?: string; kind?: string }[] = Array.isArray(raw.changes) ? raw.changes : [];
      const paths = changes.map((c) => String(c.path ?? "")).filter(Boolean);
      return { type: "tool", id, name: "edit", title: paths.join(", "), kind: "edit", input: { changes }, locations: paths, status: raw.status === "failed" ? "error" : done ? "done" : "running", at };
    }
    case "mcp_tool_call":
      return { type: "tool", id, name: `${raw.server ?? "mcp"}.${raw.tool ?? ""}`, title: String(raw.tool ?? ""), kind: "other", input: raw.arguments, output: raw.result ? JSON.stringify(raw.result) : raw.error?.message, status: raw.status === "failed" ? "error" : done ? "done" : "running", at };
    case "web_search":
      return { type: "tool", id, name: "web_search", title: String(raw.query ?? ""), kind: "search", input: { query: raw.query }, status: done ? "done" : "running", at };
    case "todo_list": {
      const entries: PlanEntry[] = (Array.isArray(raw.items) ? raw.items : []).map((t: any) => ({ content: String(t.text ?? ""), status: t.completed ? "completed" : "pending" }));
      return { type: "plan", id, entries, at };
    }
    case "error":
      return { type: "notice", id, level: "warning", text: String(raw.message ?? ""), at };
    default:
      return undefined;
  }
}

/** The first https link to the vendor's page for this run, anywhere in an event. */
/** The last pull request of `repo` a cloud output links, and a branch it names in a branch field. */
export function pushedIn(text: string, repo: string): { pr?: number; branch?: string } {
  const esc = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const link = `https://github\\.com/${esc}/pull/(\\d+)`;
  let pr: number | undefined;
  let prAt = -1;
  const notePr = (n: number, at: number) => {
    if (n > 0 && at >= prAt) [pr, prAt] = [n, at];
  };
  // Only a pull request the session made: a creation command's output or a PR field, never a link cited as context.
  // "Created"/"opened" (not "open the existing PR"), gh pr create's output, or a field naming the PR made.
  for (const m of text.matchAll(new RegExp(`(?:\\b(?:created|opened)\\b[^\\n]{0,120}?|gh pr create[^\\n]{0,400}?|"(?:pr_url|pull_request_url)"\\s*:\\s*")${link}`, "gi"))) notePr(Number(m[1]), m.index!);
  // A pull request opened through the REST API (cloud sessions can't run gh pr create): a gh api POST to
  // repos/<repo>/pulls, then the number or link it printed.
  for (const m of text.matchAll(/\bgh api\b[^\n]{0,800}/g)) {
    const cmd = m[0];
    const target = new RegExp(`(?:^|[\\s'"/])repos/${esc}/pulls(?![/\\w?])`).exec(cmd);
    if (!target || !/(?:\s-[fF]\s+\\?["']?(?:head|title)=|\s(?:-X|--method)\s+POST\b|\s--input\s)/i.test(cmd)) continue;
    // A listing or an edit is not an opening, whatever its fields.
    if (/\s(?:-X|--method)\s+(?:GET|PATCH|PUT|DELETE)\b/i.test(cmd)) continue;
    // Its output: in a vendor's records, the next tool_result (records list metadata after the message,
    // so it may sit a while after the command); in plain output, what follows the command. Read only that
    // command's own result: the next command or tool call ends it.
    let from = m.index! + target.index + target[0].length;
    // The tool call's own id (just before its input), so a parallel call's result is not taken for this one.
    const id = [...text.slice(Math.max(0, m.index! - 600), m.index!).matchAll(/\\?"id\\?"\s*:\s*\\?"([\w-]{6,})\\?"/g)].at(-1)?.[1];
    const rest = text.slice(from, from + 20_000);
    const own = id ? rest.search(new RegExp(`\\\\?"tool_use_id\\\\?"\\s*:\\s*\\\\?"${id}`)) : -1;
    const result = own >= 0 ? own : rest.search(/\btool_result\b/);
    let records = false;
    if (result >= 0) {
      from += result;
      records = true;
    }
    let after = text.slice(from, from + 2500);
    // The result ends at the next command or tool call, and in records at the next assistant turn.
    const end = after.search(records ? /\bgh api\b|\\?"type\\?"\s*:\s*\\?"(?:tool_use|assistant)\\?"/ : /\bgh api\b|\\?"type\\?"\s*:\s*\\?"tool_use\\?"/);
    if (end >= 0) after = after.slice(0, end);
    // A refused creation (the pull request exists already, no access, any HTTP error) opened nothing.
    if (/Validation Failed|HTTP [45]\d\d|\\?"status\\?"\s*:\s*\\?"?[45]\d\d|\\?"is_error\\?"\s*:\s*true|Resource not accessible/.test(after)) continue;
    const got = new RegExp(`${link}|\\\\?"number\\\\?"\\s*:\\s*(\\d+)`).exec(after);
    if (got) notePr(Number(got[1] ?? got[2]), m.index!);
  }
  // Somnio's own github_pr_create tool, whose result names the pull request it opened.
  // Only its result section in Somnio's relay results ("[N] github_pr_create", not "(failed)"), up to the next result.
  for (const m of text.matchAll(/\[\d+\] github_pr_create(?! \(failed\))/g)) {
    let section = text.slice(m.index! + m[0].length, m.index! + m[0].length + 3000);
    const end = section.search(/(?:\\n|\n)\[\d+\] |<\/somnio-result>/);
    if (end >= 0) section = section.slice(0, end);
    const got = new RegExp(`\\\\?"url\\\\?"\\s*:\\s*\\\\?"${link}`).exec(section);
    if (got) notePr(Number(got[1]), m.index!);
  }
  let branch: string | undefined;
  const name = "([A-Za-z0-9._][A-Za-z0-9._/-]*[A-Za-z0-9_-])";
  const pats = [
    // A branch field in the event stream (JSON, possibly escaped inside another string).
    new RegExp(`\\\\?"(?:branch|branch_name|head_branch|git_branch|head_ref)\\\\?"\\s*:\\s*\\\\?"${name}\\\\?"`, "g"),
    // A push command: git push [-u] origin [src:]name (the destination of a refspec).
    new RegExp(`\\bgit push\\b(?:\\s+-[-\\w]+)*\\s+origin\\s+(?:[^\\s:]+:)?(?:refs/heads/)?${name}`, "g"),
    // git's own report of a pushed branch: " * [new branch]      a -> a".
    new RegExp(`\\[new branch\\]\\s+\\S+\\s+->\\s+${name}`, "g"),
    // Prose: "pushed to branch `name`", "on branch name".
    new RegExp(`\\bpushed\\b[^\\n]{0,40}?\\bbranch\\s+[\\x60'"*]*${name}`, "gi"),
  ];
  let at = -1;
  for (const re of pats) for (const m of text.matchAll(re)) if (m.index! >= at && m[1] !== "HEAD" && !m[1]!.includes("..")) {
    at = m.index!;
    branch = m[1];
  }
  return { pr, branch };
}

function findUrl(v: unknown, depth = 0): string | undefined {
  if (depth > 4 || v === null || v === undefined) return undefined;
  if (typeof v === "string") return /^https:\/\/\S+$/.test(v) ? v : undefined;
  if (typeof v !== "object") return undefined;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (typeof x === "string" && /url$/i.test(k) && /^https:\/\//.test(x)) return x;
    const deeper = typeof x === "object" ? findUrl(x, depth + 1) : undefined;
    if (deeper) return deeper;
  }
  return undefined;
}

/** The permission modes a Claude Code cloud session offers (bypass and don't-ask aren't available there). */
export const CLAUDE_CLOUD_MODES: ChoiceOption[] = [
  { id: "acceptEdits", label: "Accept edits", description: "Auto-approve file edits" },
  { id: "plan", label: "Plan", description: "Read-only until a plan is approved" },
  { id: "auto", label: "Auto", description: "A classifier approves or asks" },
];

/** Where Claude Code keeps the transcripts of a folder: <config>/projects/<cwd with every non-alphanumeric as "-">. */
export function claudeProjectDir(env: Record<string, string>, cwd: string): string {
  return claudeProjectDirs(env, cwd)[0]!;
}

/** The folder as given and with links resolved (macOS's /var is /private/var): the CLI may key either. */
function claudeProjectDirs(env: Record<string, string>, cwd: string): string[] {
  const root = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const forms = [path.resolve(cwd)];
  try {
    forms.push(fs.realpathSync(cwd));
  } catch {
    /* gone */
  }
  return [...new Set(forms.map((f) => path.join(root, "projects", f.replace(/[^a-zA-Z0-9]/g, "-"))))];
}

function listJsonl(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
}

function statTime(file: string): number {
  try {
    const st = fs.statSync(file);
    return Math.max(st.mtimeMs, st.birthtimeMs || 0);
  } catch {
    return 0;
  }
}

function parseLine(line: string): any {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

let syncDir: string | undefined;

/**
 * A settings file whose UserPromptSubmit hook blocks every prompt, so `claude -p --teleport` copies the
 * conversation and stops before a model turn. The hook runs Somnio's own Node (or Electron as Node).
 * Written once per process into a private folder (mkdtemp makes it 0700).
 */
function syncSettingsFile(): string {
  if (!syncDir || !fs.existsSync(path.join(syncDir, "settings.json"))) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cloud-sync-"));
    const hook = path.join(dir, "block-prompt.cjs");
    fs.writeFileSync(hook, 'process.stdout.write(JSON.stringify({ decision: "block", reason: "Somnio: read-only sync of a cloud session" }));\n', { mode: 0o600 });
    const command = `"${process.execPath}" "${hook}"`;
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] } }), { mode: 0o600 });
    syncDir = dir;
  }
  return path.join(syncDir, "settings.json");
}

/** The conversation records of a teleported copy: everything before Claude Code's "continued from another machine" note. */
function cloudRecords(records: any[]): any[] {
  const out: any[] = [];
  // Queued sends taken as user turns below, by text: should the cloud also record one as a user turn
  // once it takes it up, within the same turn, that record is the same message, not another. A turn
  // that ended forgets them: the same words sent after it are a send of their own.
  const queued = new Map<string, number>();
  for (const r of records) {
    if (r?.type === "user" && r.isMeta && /continued from another machine/i.test(contentText(r.message?.content))) break;
    // Claude Code's own fillers (model "<synthetic>", e.g. "No response requested." when a copy ends on a
    // user turn) aren't the cloud's answers: one would read as a finished turn.
    // (A real API error from the cloud stays: it ends that turn and says why.)
    if (r?.type === "assistant" && !r.isApiErrorMessage && /^No response requested\.?$/.test(contentText(r.message?.content).trim())) continue;
    if (r?.type === "user" && !r.isMeta && queued.get(contentText(r.message?.content))) {
      const text = contentText(r.message?.content);
      queued.set(text, queued.get(text)! - 1);
      continue;
    }
    // A turn ends with a stop reason in a copy, with a result record in the events.
    if (r?.type === "result" || (r?.type === "assistant" && r.message?.stop_reason && r.message.stop_reason !== "tool_use")) queued.clear();
    if (r?.type === "user" || r?.type === "assistant" || r?.type === "system") out.push(r);
    // A message that reached the cloud mid-turn is recorded as a queued command, not a user turn: one of
    // the person's sends counts as a user turn where it arrived (results are matched to their rounds
    // apart, see relayResult). Somnio queues a long first message right behind MESSAGE_FOLLOWS_NOTE.
    else if (r?.type === "attachment" && r.attachment?.type === "queued_command") {
      const prompt = r.attachment.prompt;
      const text = contentText(prompt);
      if (!text.trim() || text.startsWith("<somnio-result>")) continue;
      queued.set(text, (queued.get(text) ?? 0) + 1);
      out.push({ type: "user", uuid: r.uuid, sessionId: r.sessionId, timestamp: r.timestamp, message: { role: "user", content: prompt } });
    }
  }
  return out;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
  return "";
}

/**
 * True when the cloud conversation's last turn has ended: it ends with an assistant message that isn't
 * waiting on a tool, and either that message has a stop reason or the copy came back unchanged twice in
 * a row (same: how many times). While some of Somnio's sends aren't in it yet (unseen), a cloud that is
 * still starting up (minutes, sometimes) is waited for: it takes six unchanged copies and ten minutes
 * (waited, in ms), so a send that never arrived (or arrived rewritten) doesn't keep the wait going forever.
 * A call whose result the copy doesn't have yet (Claude Code fills it with a placeholder) keeps the turn
 * open too, until the copy has stopped changing: that call never ran, or its result was never recorded.
 */
export function claudeTurnEnded(records: any[], unseen: number, same = 0, waited = Infinity): boolean {
  const conv = cloudRecords(records).filter((r) => r.type !== "system");
  const last = conv[conv.length - 1];
  if (!last || last.type !== "assistant") return false;
  const content: any[] = Array.isArray(last.message?.content) ? last.message.content : [];
  if (content.some((c) => c?.type === "tool_use")) return false;
  const stop = last.message?.stop_reason;
  if (stop === "tool_use") return false;
  if (unseen > 0) return same >= 6 && waited >= CLOUD_STARTUP_MS;
  if (awaitingResults(conv)) return same >= 2;
  return stop === "end_turn" || stop === "stop_sequence" || stop === "max_tokens" || same >= 2;
}

/** True when a tool call in the copy has only Claude Code's "result not in this copy" placeholder for a result. */
function awaitingResults(conv: any[]): boolean {
  const open = new Set<string>();
  for (const r of conv) {
    if (r.type !== "user" || !Array.isArray(r.message?.content)) continue;
    for (const b of r.message.content) {
      if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
      if (!isCopyPlaceholder(b)) open.delete(b.tool_use_id);
      else open.add(b.tool_use_id);
    }
  }
  return open.size > 0;
}

/**
 * Transcript items for a cloud conversation, with ids stable across copies (each copy is a new local
 * session, so record ids can't be relied on). User turns Somnio already shows (it records what it
 * sent) are left out: the cloud got them wrapped (a nested session's framing, a message from another
 * session) or merged with the next send, so a cloud turn that contains the next sends in order is one
 * of ours. unseen: how many of Somnio's sends the cloud conversation doesn't show yet. A tool call the
 * copy has no result for stays running, and one Somnio already has a result for keeps it. A send of
 * images alone is matched by its images (imagesKey): the cloud's message has the same images, or
 * Somnio's note naming a ref whose images notes says (ref tag → imagesKey), so an image-only message
 * typed elsewhere can't stand in for one of Somnio's. lost: first messages' images (imagesKey) that
 * couldn't follow them, so not waited for.
 */
export async function claudeCloudItems(records: any[], local: readonly TranscriptItem[], opts: { notes?: ReadonlyMap<string, string>; lost?: ReadonlySet<string>; relayed?: readonly string[]; handled?: number } = {}): Promise<{ items: TranscriptItem[]; unseen: number; rounds: string[][] }> {
  const parsed = await parseClaudeTranscript(cloudRecords(records), undefined, true);
  const settled = new Set(local.filter((it) => it.type === "tool" && (it.status === "done" || it.status === "error")).map((it) => it.id));
  // What the cloud should show of each send: its words (text), and which images it had (key); a send
  // of images only shows as a message without words with those images.
  const sent: { text: string; key?: string }[] = [];
  for (const it of local) {
    // (A result Somnio once recorded as a message is no send to look for: results are read off the cloud copy.)
    if (it.type !== "user" || it.id.startsWith("cl-") || it.text.startsWith("<somnio-result>")) continue;
    const text = norm(it.text);
    const key = it.images?.length ? imagesKey(it.images) : undefined;
    if (text || key) sent.push({ text, key });
  }
  const known = new Map(local.map((it) => [it.id, it]));
  // Relay call ids are positions ("cl-4-q0"), and a read can place items differently from an earlier
  // one (a restart, another source of the conversation): Somnio's own record of a call is found by the
  // call's relayKey, so a new request at an old one's position (even an identical one) never passes
  // for answered. (A record from before relay keys counts at the call's position when it is the same
  // request in the same words.)
  const byKey = new Map<string, ToolItem>();
  for (const it of local) if (it.type === "tool" && it.relayKey && (it.status !== "pending" || !byKey.has(it.relayKey))) byKey.set(it.relayKey, it);
  const record = (call: ToolItem, reply?: string): ToolItem | undefined => {
    const keyed = call.relayKey ? byKey.get(call.relayKey) : undefined;
    if (keyed) return keyed;
    const mine = known.get(call.id);
    if (mine?.type !== "tool" || mine.relayKey || mine.name !== call.name || JSON.stringify(mine.input ?? null) !== JSON.stringify(call.input ?? null)) return undefined;
    if (reply === undefined) return mine;
    const at = known.get(call.id.replace(/-q\d+$/, ""));
    return (at?.type === "assistant" ? at.text : "") === reply ? mine : undefined;
  };
  // How many identical calls came before, by what they ask (see relayKey).
  const seen = new Map<string, number>();
  // The images a message without words has: its own, or those of the ref Somnio's note in it names.
  const keyOf = (it: Extract<TranscriptItem, { type: "user" }>): string | undefined => {
    if (it.images?.length) return imagesKey(it.images);
    const tag = /refs\/somnio\/attachments\/([A-Za-z0-9]+)/.exec(it.text)?.[1];
    return tag ? opts.notes?.get(tag) : undefined;
  };
  let k = 0;
  // A first message whose images follow it as a message of their own: the images still to come.
  const follow: string[] = [];
  const out: TranscriptItem[] = [];
  let n = 0;
  let t = 0;
  // Somnio's relay (see inbox.ts): the request blocks of the replies since the last user turn become
  // tool calls, and the result message that answers them becomes their results.
  let replies: number[] = [];
  // Rounds no result has come back for yet, oldest first: a round's result can come after a later
  // round started (it was running when the person sent more), so each result goes to its own round.
  let open: ToolItem[][] = [];
  // Result messages sent (relayed: the transcript has no message for them) that the copy shows, by
  // how many times each text shows: two results with the same text are two messages.
  const shown = new Map<string, number>();
  // Calls of a round a later turn came after: Somnio runs only the newest turn's requests, so unless it
  // has them already (ran them, or runs them now) they never run.
  const passed = new Set<string>();
  // Every round's calls, in order: Somnio answers them round by round, so each answer matches its round.
  const rounds: string[][] = [];
  const requests = () => {
    const calls = relayCalls(out, replies);
    replies = [];
    if (!calls.length) return;
    for (const call of calls) {
      const replyId = call.id.replace(/-q\d+$/, "");
      let r = out.length - 1;
      while (r >= 0 && out[r]!.id !== replyId) r--;
      const reply = out[r];
      const what = relayWhat(call, reply?.type === "assistant" ? reply.text : "");
      const n = seen.get(what) ?? 0;
      seen.set(what, n + 1);
      call.relayKey = `${what}#${n}`;
    }
    for (const round of open) for (const call of round) passed.add(call.id);
    open.push(calls);
    rounds.push(calls.map((call) => call.id));
  };
  // The cloud's answer to MESSAGE_FOLLOWS_NOTE alone: not shown. Only its thinking and first reply go;
  // anything after (a tool call, a second reply, the next user turn) shows.
  let quiet = false;
  for (const it of parsed) {
    if (quiet && it.type === "thinking") continue;
    if (quiet && it.type === "assistant" && !it.parentToolId) {
      quiet = false;
      continue;
    }
    quiet = false;
    // Thinking is numbered on its own: a read that has it (the events) and one that may not (a copy)
    // give the rest the same positions.
    const id = it.type === "tool" ? it.id : it.type === "thinking" ? `cl-th-${t++}` : `cl-${n++}`;
    if (it.type === "tool" && it.status === "running" && settled.has(it.id)) continue;
    if (it.type === "user") {
      requests();
      // The result message, alone or merged with a send that was waiting behind it.
      const result = relayResult(it.text);
      if (result) {
        open = answerRound(open, result.message, (call) => record(call));
        const key = norm(result.message);
        shown.set(key, (shown.get(key) ?? 0) + 1);
        if (!norm(result.rest)) continue;
        it.text = result.rest;
      }
      // (The round's result can still come after this turn, when Somnio ran it: it stays open.)
      for (const round of open) for (const call of round) passed.add(call.id);
      const t = norm(it.text);
      const more = it.text.includes(IMAGES_FOLLOW_NOTE);
      if (!t) {
        // A message without words: the images of one of Somnio's sends, or a note of Somnio's alone.
        const key = keyOf(it);
        if (key && follow[0] === key) {
          follow.shift();
          continue;
        }
        let j = k;
        while (j < sent.length && !(key && !sent[j]!.text && sent[j]!.key === key)) j++;
        if (j < sent.length) {
          k = j + 1;
          continue;
        }
        if (it.text.includes(MESSAGE_FOLLOWS_NOTE)) quiet = true;
        if (it.text.includes("<somnio-note>")) continue;
      }
      // The first of the remaining sends this turn holds (a send that never arrived is skipped),
      // then any that follow it in the same turn.
      let start = -1;
      for (let j = k; t && j < sent.length; j++) {
        // A short send ("ok") counts only as the whole turn or inside Somnio's own framing, so it can't
        // hide a turn typed elsewhere that happens to contain it.
        const s0 = sent[j]!.text;
        if (!s0) continue;
        if (t === s0 || t.startsWith(`${s0} `) || ((s0.length >= 16 || t.startsWith("<")) && t.includes(s0))) {
          start = j;
          break;
        }
      }
      if (start >= 0) {
        let pos = t.indexOf(sent[start]!.text) + sent[start]!.text.length;
        let j = start + 1;
        while (j < sent.length) {
          const s1 = sent[j]!.text;
          if (!s1) break;
          const at = t.indexOf(s1, pos);
          if (at < 0) break;
          pos = at + s1.length;
          j++;
        }
        k = j;
        const key = sent[start]!.key;
        if (more && key && !opts.lost?.has(key)) follow.push(key);
        continue;
      }
    }
    if (it.type === "assistant" && !it.parentToolId) replies.push(out.length);
    out.push((it.type === "user" ? { ...it, id, text: withoutCloudNote(it.text) } : { ...it, id }) as TranscriptItem);
  }
  requests();
  // What Somnio answered (or is running) here stands until the cloud copy shows the result message
  // itself. A passed round's call it never took up didn't run once Somnio has handled its reply (it
  // runs every reply since the last one handled), or when it handles none of this session's replies.
  const handled = opts.handled ?? -1;
  const replyText = new Map<string, string>();
  for (const it of out) if (it.type === "assistant" && /^cl-\d+$/.test(it.id)) replyText.set(it.id, it.text);
  for (const it of out) {
    if (it.type !== "tool" || it.status !== "pending" || !RELAY_ID.test(it.id)) continue;
    const mine = record(it, replyText.get(it.id.replace(/-q\d+$/, "")) ?? "");
    if (mine && mine.status !== "pending") Object.assign(it, { status: mine.status, output: mine.output });
    else if (passed.has(it.id) && (handled < 0 || Number(RELAY_ID.exec(it.id)![1]) <= handled)) notRun(it, RELAY_NOT_RUN);
  }
  let missing = 0;
  for (const r of opts.relayed ?? []) {
    const key = norm(r);
    const left = shown.get(key) ?? 0;
    if (left > 0) shown.set(key, left - 1);
    else missing++;
  }
  return { items: out, unseen: sent.length - k + follow.length + missing, rounds };
}

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;

/**
 * Turns the request blocks of the replies at `at` (positions in `out`, one round) into tool items
 * placed after their reply, and takes the blocks out of the replies' text. Returns the calls Somnio
 * makes for the round, every one (past the first RELAY_MAX they are errors that say they didn't run,
 * and the result answers them too); none when
 * the replies only quote the syntax, which stay as they were written.
 */
function relayCalls(out: TranscriptItem[], at: number[]): ToolItem[] {
  type Reply = Extract<TranscriptItem, { type: "assistant" }>;
  const taken = at.map((i) => cloudReply((out[i] as Reply).text));
  if (!taken.some((r) => r.requests.some((q) => q.tool))) return [];
  const calls: ToolItem[] = [];
  const add: [number, ToolItem[]][] = [];
  for (const [j, i] of at.entries()) {
    const reply = out[i] as Reply;
    const mine = taken[j]!.requests.map((q, x): ToolItem => {
      const name = q.tool || "somnio-request";
      return { type: "tool", id: `${reply.id}-q${x}`, name: `mcp__somnio__${name}`, title: `somnio · ${name}`, kind: "other", input: q.arguments, status: "pending", at: reply.at };
    });
    out[i] = { ...reply, text: taken[j]!.text };
    calls.push(...mine);
    add.push([i, mine]);
  }
  // Last first, so the positions before it hold.
  for (const [i, mine] of add.reverse()) {
    // A reply that was only requests leaves no text behind.
    const kept = (out[i] as Reply).text ? 1 : 0;
    out.splice(i + kept, 1 - kept, ...mine);
  }
  for (const call of calls.slice(RELAY_MAX)) notRun(call, `Not run: at most ${RELAY_MAX} requests are run per reply. Send it again in your next reply.`);
  return calls;
}

/** Settles a relay call that Somnio didn't run, and won't. */
export function notRun<T extends ToolItem>(call: T, why: string): T {
  return Object.assign(call, { status: "error" as const, output: why });
}

/** Why the calls of a round no result came back for didn't run. */
export const RELAY_NOT_RUN = "Not run: no result came back for this request.";

/** Why the requests of an imported conversation didn't run here. */
export const RELAY_IMPORTED = "Not run: this conversation was imported; its requests were for whoever ran it then.";

/** The result message inside a user turn's text, and what else the turn holds (a send merged with it, without Somnio's own framing). */
function relayResult(text: string): { message: string; rest: string } | undefined {
  const m = /<somnio-result>\n[\s\S]*\n<\/somnio-result>/.exec(text);
  if (!m) return undefined;
  const rest = text.slice(0, m.index) + text.slice(m.index + m[0].length);
  return { message: m[0], rest: withoutCloudNote(rest).replace(/\s*<somnio-team>[\s\S]*?<\/somnio-team>\s*/g, "\n").trim() };
}

/**
 * A saved cloud transcript as it loads: one recorded before the relay showed as tool calls (replies
 * with raw request blocks, the result messages Somnio recorded as messages from the session itself)
 * gives the same items the cloud conversation reads as now. Then every relay call no result came
 * back for is settled once it can't run any more: Somnio has handled its reply (`handled`: it ran its
 * round, or chose not to), it was running when Somnio stopped, or a later turn came after it in a
 * session Somnio handles no replies of (`handled` < 0: only the last turn's would run). One Somnio
 * hasn't handled yet runs, wherever a later turn put it. The same array when there is nothing to change.
 */
export function relayRecorded(items: TranscriptItem[], handled = Infinity): TranscriptItem[] {
  const result = (it: TranscriptItem) => it.type === "user" && !!it.from && it.text.startsWith("<somnio-result>");
  let out = items;
  if (items.some(result)) {
    out = [];
    let replies: number[] = [];
    let open: ToolItem[][] = [];
    const requests = () => {
      const calls = relayCalls(out, replies);
      replies = [];
      if (calls.length) open.push(calls);
    };
    for (const it of items) {
      if (it.type === "user") {
        requests();
        if (result(it)) {
          open = answerRound(open, it.text, () => undefined);
          continue;
        }
      }
      if (it.type === "assistant" && /^cl-\d+$/.test(it.id) && !it.parentToolId) replies.push(out.length);
      out.push(it);
    }
    requests();
  }
  let later = false;
  let settled: TranscriptItem[] | undefined;
  for (let i = out.length - 1; i >= 0; i--) {
    const it = out[i]!;
    if (it.type === "user") later = true;
    if (it.type !== "tool" || !RELAY_ID.test(it.id) || (it.status !== "pending" && it.status !== "running")) continue;
    if (it.status === "pending" && !(later && handled < 0) && Number(RELAY_ID.exec(it.id)![1]) > handled) continue;
    settled ??= out === items ? [...items] : out;
    settled[i] = notRun({ ...it }, RELAY_NOT_RUN);
  }
  return settled ?? out;
}

/**
 * Gives a result message to the open round it answers and returns the rounds still open. The result's
 * sections name the round's calls ("[1] list_agents"), so it goes to a round whose calls it lists
 * exactly, preferring the oldest one Somnio is running or ran (`mine`: a call it settled as not run
 * doesn't count; it answers rounds in order), else the newest of them; with none, the newest round (a result whose headers can't be read).
 * Other rounds stay open: their result can still come.
 */
function answerRound(open: ToolItem[][], message: string, mine: (call: ToolItem) => TranscriptItem | undefined): ToolItem[][] {
  if (!open.length) return open;
  // Several answers carried in one message (held back, then sent together): each named part answers
  // its own round. Only when every part names an open round it fits (a tool's output that quotes a
  // mark doesn't split the message).
  const parts = cloudBody(message).split(/\n\n(?=\[answers cl-\d+-q\d+\]\n)/);
  if (parts.length > 1) {
    const wrapped = parts.map((part) => `<somnio-result>\n${part}\n</somnio-result>`);
    const claimed = new Set<ToolItem[]>();
    const fitsAll = wrapped.every((part, i) => {
      const id = relayMarked(part);
      const r = id ? open.find((x) => x.some((c) => c.id === id)) : undefined;
      if (!r) return i === 0 && !relayMarked(part) && !/(^|\n\n)\[1\] /.test(cloudBody(part));
      if (claimed.has(r)) return false;
      claimed.add(r);
      return listsExactly(part, r.map(relayTool)) || !/(^|\n\n)\[1\] /.test(cloudBody(part));
    });
    if (fitsAll) return wrapped.reduce((left, part) => answerRound(left, part, mine), open);
  }
  const fits = open.filter((round) => listsExactly(message, round.map(relayTool)));
  // Ran: Somnio has the call running or answered, not settled as never run.
  const ran = (call: ToolItem) => {
    const it = mine(call);
    return it?.type === "tool" && (it.status === "running" || it.status === "done" || (it.status === "error" && it.output !== RELAY_NOT_RUN && it.output !== RELAY_IMPORTED));
  };
  const marked = relayMarked(message);
  const named = marked ? open.find((r) => r.some((c) => c.id === marked)) : undefined;
  // A note of Somnio's standing in for a round's results (they couldn't be posted) settles that round with it.
  if (named && !fits.includes(named) && !/(^|\n\n)\[1\] /.test(cloudBody(message))) {
    const note = cloudBody(message).replace(/^\[answers [^\]]+\]\n\n/, "");
    for (const call of named) Object.assign(call, { status: "error", output: note });
    return open.filter((r) => r !== named);
  }
  // A message without sections (only a note of Somnio's) answers no round.
  if (!fits.length && !/(^|\n\n)\[1\] /.test(cloudBody(message))) return open;
  // An answer that may go out of order (one sent again after a failed post, or one sent while that
  // waits) names a request of its round; otherwise answers go out round by round, in order: the oldest
  // round Somnio ran is the one answered first.
  const round = (named && fits.includes(named) ? named : undefined) || (fits.find((r) => r.some(ran)) ?? fits[fits.length - 1] ?? open[open.length - 1]!);
  const results = cloudResults(message, round.map(relayTool)) ?? [];
  for (const [x, call] of round.entries()) Object.assign(call, { status: results[x]?.ok ? "done" : "error", output: results[x]?.text ?? "" });
  return open.filter((r) => r !== round);
}

/** The line an answer that may go out of order carries, naming a request of its round. */
export function relayMarker(callId: string): string {
  return `[answers ${callId}]`;
}

/** The request an answer's marker names, if it has one. */
function relayMarked(message: string): string | undefined {
  // Only before the answer's first section: a tool's output can quote a mark.
  const body = cloudBody(message);
  const first = /(^|\n\n)\[1\] /.exec(body);
  return /(?:^|\n)\[answers (cl-\d+-q\d+)\](?:\n|$)/.exec(first ? body.slice(0, first.index) : body)?.[1];
}

/** The sections of a result message (its text between the tags), or "". */
function cloudBody(message: string): string {
  return /^<somnio-result>\n([\s\S]*)\n<\/somnio-result>/.exec(message.trim())?.[1] ?? "";
}

/** Whether a result message has one section per tool, in order, and no more (after a note of Somnio's, if any). */
function listsExactly(message: string, tools: string[]): boolean {
  const body = cloudBody(message);
  if (!body) return false;
  const line = (at: number, h: string) => body.startsWith(h, at) && /^( \(failed\))?(\n|$)/.test(body.slice(at + h.length));
  let from = -2;
  for (let i = 0; i < tools.length; i++) {
    if (i === 0 && line(0, head(0, tools[0] ?? ""))) {
      from = 0;
      continue;
    }
    let at = body.indexOf(`\n\n${head(i, tools[i]!)}`, from);
    while (at >= 0 && !line(at + 2, head(i, tools[i]!))) at = body.indexOf(`\n\n${head(i, tools[i]!)}`, at + 1);
    if (at < 0) return false;
    from = at + 2;
  }
  return !new RegExp(`\\n\\n\\[${tools.length + 1}\\] \\S+( \\(failed\\))?(\\n|$)`).test(body.slice(Math.max(from, 0)));
}

/** Requests Somnio runs for one round of replies. */
export const RELAY_MAX = 50;

/** A relay call's item id: its reply's id and the block's position in it ("cl-4-q0"). */
export const RELAY_ID = /^cl-(\d+)-q\d+$/;

/** What a relay call asks, in the words of the reply it came in: its relayKey without the count. */
export function relayWhat(call: Pick<ToolItem, "name" | "input">, reply: string): string {
  return createHash("sha256").update(`${call.name}\n${JSON.stringify(call.input ?? null)}\n${reply}`).digest("hex").slice(0, 16);
}

/** The Somnio tool a relay call asked for ("" for a block that couldn't be read). */
export function relayTool(item: Pick<ToolItem, "name">): string {
  const name = item.name.replace(/^mcp__somnio__/, "");
  return name === "somnio-request" ? "" : name;
}

/** Which images a message has, to tell one send's from another's (their bytes, in order). */
export function imagesKey(images: readonly { data: string }[]): string {
  const h = createHash("sha256");
  for (const img of images) h.update(img.data).update("\n");
  return h.digest("hex");
}

function norm(text: string): string {
  return withoutCloudNote(text).replace(/\s+/g, " ").trim();
}

const TAIL = 64 * 1024;

/** How long one `claude -p --cloud <id>` send may take before it is cut off (tests shorten it). */
export const cloudSend = { ms: 120_000 };

/** Scales the cloud transcript polling delays (tests shrink them). */
export const cloudPolling = { scale: 1 };

/** How long a cloud session may take to start up (and show a send) before Somnio counts misses against it. */
const CLOUD_STARTUP_MS = 10 * 60_000;
/** How long a relay turn may stay silent: the hook's hour (its timeout) plus the cloud's start-up. */
const RELAY_WAIT_MS = 60 * 60_000 + CLOUD_STARTUP_MS;

/** The longest one turn is followed (a turn that never seems to end stops being polled). */
const FOLLOW_MS = 12 * 3600_000;

/** How often an idle cloud session is read again for turns started elsewhere. */
const WATCH_MS = 45_000;

/** The name an attached cloud session has until its own is read. */
const IMPORT_TITLE = /^cloud session$/i;

/** Thrown by a read while the events endpoint asked to wait: not counted as a miss. */
const WAITING = new Error("waiting for the events endpoint");

/** How long an idle session is watched without anything new. */
const WATCH_IDLE_MS = 6 * 3600_000;

/** How long the events endpoint is left alone after it refused a session. */
const EVENTS_RETRY_MS = 10 * 60_000;

class CloudSession implements DriverSession {
  private cloud: SessionCloud;
  private nativeId: string | undefined;
  private term: TerminalHandle | undefined;
  private child: ChildProcess | undefined;
  private copying: ChildProcess | undefined;
  private screen = "";
  private runs = 0;
  private closed = false;
  private readonly kind: ReturnType<typeof cloudKind>;

  /**
   * The model, mode and effort picked for this session. Relay sessions send them with each message;
   * a Claude session starts with them and gets /model and /effort for later picks; a Codex thread
   * starts with them.
   */
  private model: string | undefined;
  private mode: string | undefined;
  private effort: string | undefined;

  constructor(private readonly ctx: DriverContext) {
    this.cloud = { ...(ctx.cloud ?? {}) };
    delete this.cloud.terminal;
    // Images left on the repository when Somnio last stopped (or crashed): taken off once their turn has ended.
    for (const ref of this.cloud.imageRefs ?? []) {
      if (!IMAGES_REF.test(ref)) continue;
      this.outstanding.add(ref);
      this.imageRefs.push({ ref });
    }
    this.nativeId = ctx.resumeNativeId;
    this.kind = cloudKind(ctx.profile);
    this.model = ctx.model;
    this.mode = ctx.mode;
    this.effort = ctx.effort;
  }

  /** Claude Code's cloud (claude and relay sessions) is reached through the claude CLI. */
  private get claudeLike(): boolean {
    return this.kind === "claude" || this.kind === "relay";
  }

  /** The CLI that talks to the cloud: the profile's own, or for a relay session Claude Code. */
  private get cli(): { command: string; args: string[]; env: Record<string, string> } {
    if (this.kind === "relay" && this.ctx.relay) return this.ctx.relay;
    return { command: this.ctx.profile.command, args: this.ctx.profile.args, env: this.ctx.env };
  }

  async start(): Promise<void> {
    if (!this.kind) throw Object.assign(new Error(`${this.ctx.profile.name} has no cloud mode`), { bare: true });
    if (this.kind === "relay" && !this.ctx.relay) throw Object.assign(new Error(`${this.ctx.profile.name} cloud sessions run on Claude Code: add a Claude Code agent`), { bare: true });
    const cli = this.cli;
    if (!resolveCommand(cli.command, cli.env)) throw Object.assign(new Error(`${cli.command || this.ctx.profile.name} is not installed or not on PATH`), { bare: true });
    // Somnio cloned this folder for the session: answer Claude Code's folder-trust dialog up front in
    // Somnio's own Claude home (the user's usual home is never written).
    if (this.claudeLike && cli.env.CLAUDE_CONFIG_DIR) {
      const conf = path.join(cli.env.CLAUDE_CONFIG_DIR, ".claude.json");
      trustClaudeFolder(conf, this.ctx.cwd);
      // The CLI may key the folder with links resolved (macOS's /var is /private/var).
      try {
        const real = fs.realpathSync(this.ctx.cwd);
        if (real !== path.resolve(this.ctx.cwd)) trustClaudeFolder(conf, real);
      } catch {
        /* gone */
      }
    }
    this.ctx.patchSummary({ cloud: { ...this.cloud }, status: "idle" });
    this.publishFixed();
    // Codex's cloud runs a thread on its own effort and permissions: a pick for them can't apply.
    if (this.kind === "codex" && (this.effort || this.mode)) {
      this.ctx.log(`Codex cloud sets effort and permissions itself; left out: ${[this.effort && `effort ${this.effort}`, this.mode && `mode ${this.mode}`].filter(Boolean).join(", ")}`);
      this.effort = this.mode = undefined;
      this.ctx.patchSummary({ effort: undefined, mode: undefined });
    }
    // A session attached by its link (or started before Somnio recorded what it gave it) runs what it
    // runs: only later picks are sent to it.
    if (this.kind === "claude" && this.nativeId && this.cloud.model === undefined) this.setCloud({ model: this.model ?? "", effort: this.effort ?? "" });
    if (this.kind === "claude") {
      this.ctx.setOptions({ modes: CLAUDE_CLOUD_MODES });
      if (this.ctx.mode !== this.claudeMode()) this.ctx.patchSummary({ mode: this.claudeMode() });
      // Reopened: catch up with whatever the cloud session did meanwhile.
      if (this.nativeId) this.follow();
    }
    if (this.kind === "relay" && this.nativeId) {
      // Reopened: turns already in the transcript are read again, and don't undo the model and mode
      // the session has now (picked while it was closed, or read before).
      const n = this.sentCount();
      this.picked = { model: this.model ? n : 0, mode: this.mode ? n : 0 };
      this.follow();
    }
    // Left images with no turn to wait for go now.
    if (this.imageRefs.length && !this.following) void this.dropImages();
  }

  /**
   * The pickers this session can't apply (any more): a Claude cloud session keeps its permission mode
   * once created; a Codex cloud thread never takes an effort or permission mode (`exec --cloud` refuses
   * a model_reasoning_effort override and local permission options: the cloud manages them) and keeps
   * its model once created (`exec resume --cloud` refuses -m); a terminal cloud screen takes its own
   * (typed there).
   */
  private fixedNow(): ("model" | "mode" | "effort")[] {
    if (this.kind === "terminal") return ["model", "mode", "effort"];
    if (this.kind === "codex") return this.nativeId ? ["model", "mode", "effort"] : ["mode", "effort"];
    if (this.kind === "claude" && this.nativeId) return ["mode"];
    return [];
  }

  private publishFixed(): void {
    const fixed = this.fixedNow();
    if (fixed.length || this.kind === "codex" || this.kind === "claude") this.ctx.setOptions({ fixed });
  }

  private refuseFixed(key: "model" | "mode" | "effort"): void {
    if (!this.fixedNow().includes(key)) return;
    const what = key === "mode" ? "permission mode" : key;
    if (this.kind === "codex" && key !== "model") throw Object.assign(new Error(`Codex cloud sets the ${what} of its threads itself`), { bare: true });
    throw Object.assign(new Error(this.kind === "terminal" ? `Set the ${what} in the cloud session's terminal` : `This cloud session keeps the ${what} it started with`), { bare: true });
  }

  refuseSend(): string | undefined {
    if (this.claudeLike && this.term && !this.nativeId) return "The cloud session is still starting";
    if ((this.kind === "codex" || this.claudeLike) && this.child) return "A turn is already running";
    // A relay turn runs inside one prompt of the Claude session: the next waits until it has come back.
    if (this.kind === "relay" && this.following) return "A turn is already running";
    return undefined;
  }

  /** True while Somnio follows or watches this cloud session (it is followed again after a restart). */
  followingCloud(): boolean {
    return !this.closed && (!!this.following || !!this.watchTimer || this.watching);
  }

  reattach(): void {
    if (!this.claudeLike || !this.nativeId || this.closed) return;
    this.paused = false;
    this.eventsOffUntil = 0;
    this.follow();
  }

  private setCloud(patch: Partial<SessionCloud>): void {
    this.cloud = { ...this.cloud, ...patch };
    for (const k of Object.keys(this.cloud) as (keyof SessionCloud)[]) if (this.cloud[k] === undefined) delete this.cloud[k];
    this.ctx.patchSummary({ cloud: { ...this.cloud } });
  }

  private notice(level: "info" | "warning" | "error", text: string): void {
    this.ctx.upsert({ type: "notice", id: `cloud-${Date.now().toString(36)}-${++this.runs}`, level, text, at: Date.now() });
  }

  /** Run the CLI in a terminal. show: open it in the session's terminal panel now. */
  private async openTerminal(args: string[], onData?: (text: string) => void, onExit?: (code: number) => void, show = true): Promise<TerminalHandle | undefined> {
    if (!this.ctx.terminal) throw new Error("Terminals are unavailable here");
    this.screen = "";
    let mine: TerminalHandle | undefined;
    let exited = false;
    const cli = this.cli;
    const term = await this.ctx.terminal(
      { command: cli.command, args, ...(this.kind === "relay" ? { env: cli.env } : {}) },
      {
        onData: (d) => {
          this.screen = (this.screen + screenText(d)).slice(-TAIL);
          onData?.(this.screen);
        },
        onExit: (code) => {
          exited = true;
          // A terminal this session has since replaced says nothing.
          if (mine && this.term !== mine) return;
          this.term = undefined;
          if (!this.closed && this.cloud.terminal) this.setCloud({ terminal: undefined });
          onExit?.(code);
        },
      },
    );
    mine = term;
    if (exited) return undefined;
    this.term = term;
    if (show) this.setCloud({ terminal: term.id });
    return term;
  }

  /** Result messages sent to a Claude cloud session this run (see inbox.ts): sends the transcript has no message for. */
  private relayed: string[] = [];

  /** The relay rounds of the last read (each round's call ids, in order). */
  private rounds: string[][] = [];

  relayRounds(): string[][] {
    return this.rounds;
  }

  /**
   * Codex takes images with -i and Claude as image blocks (or through the repository); every cloud
   * driver places other files itself, in the session's repository, where the cloud can fetch them
   * (a relayed agent too: it runs in a container with the repository checked out).
   */
  media(): MediaSupport {
    return { image: this.kind === "codex" || this.kind === "claude", file: true };
  }

  async send(text: string, attachments?: ImageAttachment[]): Promise<void> {
    this.paused = false;
    // A results message counts as sent (and waited for in the transcript) only while its send hasn't failed.
    const relayedText = this.kind === "claude" && text.startsWith("<somnio-result>\n") ? (relayResult(text)?.message ?? text) : undefined;
    if (relayedText === undefined) return this.sendNow(text, attachments);
    this.relayed.push(relayedText);
    try {
      await this.sendNow(text, attachments);
    } catch (e) {
      const at = this.relayed.lastIndexOf(relayedText);
      if (at >= 0) this.relayed.splice(at, 1);
      throw e;
    }
  }

  private async sendNow(text: string, attachments?: ImageAttachment[]): Promise<void> {
    // Images take each cloud's own route; every other file goes through the repository first, and so
    // do the images of a relayed agent (the relay hook in the container fetches them, cloud-relay-script.ts),
    // of a typed-into screen (it takes words only) and one too large for a Claude image block.
    const own = this.kind === "codex" || this.kind === "claude";
    const files = attachments?.filter((a) => mediaKind(a.mediaType) !== "image" || !own || (this.kind === "claude" && byteSize(a) > CLAUDE_IMAGE_MAX)) ?? [];
    const images = attachments?.filter((a) => !files.includes(a)) ?? [];
    const deliver = async (t: string): Promise<void> => {
      if (this.kind === "codex") return this.codexTurn(t, images);
      if (this.kind === "claude") {
        // A model or effort picked since the last message goes first, so this message runs on it.
        if (this.nativeId) {
          await this.applyThinkingDisplay();
          await this.applyClaudeSettings();
        }
        if (images.length) return this.claudeWithImages(t, images);
        return this.nativeId ? this.claudeMessage(t) : this.claudeCreate(t);
      }
      if (this.kind === "relay") {
        const wire = relayPrompt(relayRequest(this.ctx.profile, { model: this.model, mode: this.mode, effort: this.effort, resume: this.cloud.agentSession }), t);
        // Sessions from before the count started: every earlier message but this one counts as delivered.
        const before = this.cloud.relaySent ?? Math.max(0, (this.ctx.transcript?.() ?? []).filter((it) => it.type === "user").length - 1);
        this.sending++;
        try {
          await (this.nativeId ? this.claudeMessage(wire) : this.claudeCreate(wire));
          // Only a message the cloud took waits for a turn back: a failed send doesn't.
          this.setCloud({ relaySent: before + 1 });
        } finally {
          this.sending--;
        }
        return;
      }
      return this.terminalSend(t);
    };
    return files.length ? this.viaRepo(text, files, true, deliver) : deliver(text);
  }

  /**
   * A Claude message with images: words and image blocks together through the session's events, else
   * through the repository. The CLI creates a session from words only, so a first message goes as its
   * words, saying the images follow, and its images straight after, before the cloud agent starts.
   */
  private async claudeWithImages(text: string, images: ImageAttachment[]): Promise<void> {
    const account = claudeAccount(this.cli.env);
    if (!account) return this.viaRepo(text, images, true, (t) => (this.nativeId ? this.claudeMessage(t) : this.claudeCreate(t)));
    const first = !this.nativeId;
    if (first) {
      await this.claudeCreate(text.trim() ? `${text}\n\n${IMAGES_FOLLOW_NOTE}` : IMAGES_FOLLOW_NOTE);
      text = "";
    }
    try {
      if (await this.postImages(account, text, images)) return this.follow();
      // Refused outright, so nothing arrived: the repository may carry them, unless anyone can read it.
      return await this.viaRepo(text, images, false, (t) => this.claudeMessage(t));
    } catch (e) {
      // The first message's images didn't follow it: its turn isn't kept waiting for them.
      if (first) this.lostImages.add(imagesKey(images));
      throw e;
    }
  }

  /** First messages whose images couldn't follow them (imagesKey): no longer waited for. */
  private lostImages = new Set<string>();

  /**
   * Queue the message with its images into the cloud session. False when the cloud refused it (nothing
   * arrived). When no answer came, or a failing one, the message may have arrived: it isn't sent again
   * another way, and the send fails.
   */
  private async postImages(account: NonNullable<ReturnType<typeof claudeAccount>>, text: string, images: ImageAttachment[]): Promise<boolean> {
    if (this.closed) throw new Error("The session was closed");
    try {
      await postCloudMessage(account, this.nativeId!, text, images);
      return true;
    } catch (e) {
      const status = e instanceof CloudEventsError ? e.status : 0;
      // The error holds the status and error type only, never the answer's text.
      this.ctx.log(`cloud images: ${status ? `refused (${(e as Error).message})` : "no answer"}`);
      if (status >= 400 && status < 500) return false;
      // Whatever arrived shows up as the idle session is read.
      this.watch();
      throw new Error(`Couldn't send the images: ${status ? `the cloud answered ${status}` : "the cloud didn't answer"}, so they may or may not have arrived`);
    }
  }

  /** Each ref this session pushed images to (its tag) and which images (imagesKey): its note in the cloud is matched to its send by them. */
  private notes = new Map<string, string>();

  /** Images on the repository for the turn in flight (deleted when it ends, fails, is left, or the session closes). */
  private imageRefs: { ref: string; to?: ImagesRemote }[] = [];

  /**
   * Every ref this session put images on and hasn't seen taken off, kept in its cloud state: a restart
   * or a crash doesn't leave them on the repository (they go once their turn has ended).
   */
  private outstanding = new Set<string>();

  private saveRefs(): void {
    const list = [...this.outstanding];
    if (list.join() !== (this.cloud.imageRefs ?? []).join()) this.setCloud({ imageRefs: list.length ? list : undefined });
  }

  /**
   * Deliver the message with its images put where the cloud session can fetch them: its repository.
   * onlyRoute: nothing else can carry them, so a public repository may, when the person opted in.
   */
  private async viaRepo(text: string, images: ImageAttachment[], onlyRoute: boolean, deliver: (text: string) => Promise<void>): Promise<void> {
    // Somnio follows a Claude session's turn to delete the images after it: it can only with a repository.
    if (this.claudeLike && !this.cloud.repo) throw new Error("Couldn't send the images: the session has no repository");
    if (this.closed) throw new Error("The session was closed");
    // The ref is known before git runs: a push that fails or never answers may still have made it, so
    // it is removed then (and close waits for this whole step).
    let named: PushedImages | undefined;
    const push = (async () => {
      try {
        return await pushCloudImages(this.ctx.cwd, this.ctx.env, images, { repo: this.cloud.repo, publicOk: onlyRoute && this.ctx.env[PUBLIC_IMAGES_OPT_IN] === "1", onRef: (p) => {
            named = p;
            this.outstanding.add(p.ref);
            this.saveRefs();
          } });
      } catch (e) {
        if (named) await this.removeImages([named]);
        throw new Error(`Couldn't send the images: ${(e as Error).message}`);
      }
    })();
    this.pushing.add(push);
    let pushed: PushedImages;
    try {
      pushed = await push;
    } finally {
      this.pushing.delete(push);
    }
    this.notes.set(pushed.tag, imagesKey(images));
    if (this.closed) {
      await this.removeImages([pushed]);
      throw new Error("The session was closed");
    }
    this.imageRefs.push(pushed);
    const note = cloudImagesNote(pushed);
    this.delivering++;
    try {
      await deliver(text.trim() ? `${text}\n\n${note}` : note);
    } catch (e) {
      // Cut off by Somnio stopping, the message may have gone: its images stay (in the session's cloud state).
      if (!this.closed || !this.keepImages) {
        this.imageRefs = this.imageRefs.filter((p) => p !== pushed);
        await this.removeImages([pushed]);
      }
      throw e;
    } finally {
      this.delivering--;
    }
  }

  /** Closed with the turn's images left for a later run of the session to take off. */
  private keepImages = false;

  /** Messages naming images on the repository that are being handed to the cloud. */
  private delivering = 0;

  /** Pushes and removals under way (close waits for them). */
  private pushing = new Set<Promise<unknown>>();
  private removing = new Set<Promise<void>>();

  private removeImages(list: readonly { ref: string; to?: ImagesRemote }[], timeout?: number): Promise<void> {
    const job = (async () => {
      const known = list.filter((p): p is { ref: string; to: ImagesRemote } => !!p.to);
      const left = list.filter((p) => !p.to);
      try {
        if (known.length) await removeCloudImages(this.ctx.cwd, this.ctx.env, known, timeout);
        // Refs from before a restart: to the session's remote, checked again.
        if (left.length) {
          const to = await verifiedRemote(this.ctx.cwd, this.ctx.env, this.cloud.repo);
          await removeCloudImages(this.ctx.cwd, this.ctx.env, left.map((p) => ({ ref: p.ref, to })), timeout);
        }
        for (const p of list) this.outstanding.delete(p.ref);
        // A closed session's state is still saved with it.
        this.saveRefs();
      } catch (e) {
        // They stay in the session's cloud state: tried again when it next starts.
        this.ctx.log(`cloud images: ${(e as Error).message}`);
      }
    })();
    this.removing.add(job);
    void job.finally(() => this.removing.delete(job));
    return job;
  }

  /** The images leave the repository again. */
  private dropImages(timeout?: number): Promise<void> {
    const list = this.imageRefs.splice(0);
    return list.length ? this.removeImages(list, timeout) : Promise.resolve();
  }

  /** The permission mode a Claude cloud session starts in: the chosen one when the cloud offers it, else Auto. */
  private claudeMode(): string {
    return CLAUDE_CLOUD_MODES.some((m) => m.id === this.mode) ? this.mode! : "auto";
  }

  private claudeLaunchArgs(): string[] {
    // A relay session's model, mode and effort are the agent's (they travel in the request); Claude's
    // own model doesn't run there.
    if (this.kind === "relay") return [...this.cli.args];
    const args = [...this.ctx.profile.args, "--permission-mode", this.claudeMode()];
    if (this.model) args.push("--model", this.model);
    if (this.effort) args.push("--effort", this.effort);
    return args;
  }

  private async claudeCreate(text: string): Promise<void> {
    // A message too long for the command line goes through stdin once the session exists (`claude
    // --cloud` reads no stdin; `claude -p --cloud <id>` does).
    const long = !fitsCommandLine(text);
    await this.claudeStart(long ? MESSAGE_FOLLOWS_NOTE : text);
    if (long) await this.claudeQueue(text);
    // Not waited for: the first turn is followed at once.
    void this.applyThinkingDisplay();
    this.follow();
  }

  private async claudeStart(text: string): Promise<void> {
    // --cloud's value may also name an existing session; the = form keeps a task that starts with "-" a task.
    // It prints the new session's id and page, then exits; it needs a terminal, so it runs in a hidden one.
    const args = [...this.claudeLaunchArgs(), `--cloud=${text}`];
    // --environment takes only self-hosted environments (ccpool_...); Anthropic's own run the default one.
    if (this.cloud.env?.startsWith("ccpool_")) args.push("--environment", this.cloud.env);
    if (this.kind === "claude") this.setCloud({ model: this.model ?? "", effort: this.effort ?? "" });
    this.ctx.patchSummary({ status: "running" });
    this.starting = true;
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
        err ? reject(err) : resolve();
      };
      this.openTerminal(
        args,
        (screen) => {
          if (this.nativeId) return;
          const found = claudeCloudSession(screen);
          if (found) {
            this.nativeId = found.id;
            this.ctx.patchSummary({ nativeId: found.id });
            this.setCloud({ url: found.url?.replace(/[?#].*$/, "") ?? `https://claude.ai/code/${found.id}` });
            this.publishFixed();
            // The session exists: follow it now, whether or not the CLI's screen closes on its own.
            done();
            return;
          }
          // A question on the screen (sign-in, a dialog) can't be answered from the composer: show the terminal.
          if (/\b(trust this folder|Enter to confirm|Press Enter|Select|login)\b/i.test(screen.slice(-2000))) this.setCloud({ terminal: this.term?.id });
        },
        (code) => {
          if (this.closed) return done();
          if (!this.nativeId) {
            const tail = this.screen.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-6).join("\n");
            return done(new Error(`Claude Code didn't start a cloud session${tail ? `\n${tail}` : ""}${code ? ` (exit ${code})` : ""}`));
          }
          done();
        },
        false,
      ).catch(done);
      timer = setTimeout(() => {
        if (!this.nativeId) this.setCloud({ terminal: this.term?.id });
      }, 30_000);
    }).catch((e) => {
      this.ctx.patchSummary({ status: "idle" });
      throw e;
    });
  }

  /**
   * Thinking summaries for a Claude cloud session, as a local one gets them (claudeExtraArgs: summarized
   * unless the agent's args pick a display or turn thinking off). The session's Claude Code runs with
   * its own default display, which keeps every thinking block empty in its events, so Somnio has no
   * thinking to show live or on reload. `--cloud` takes no display flag; the display goes to the session
   * as the SDK control request that sets it (`set_max_thinking_tokens` with `thinking_display` alone,
   * which leaves the thinking budget as it is), before each message, since a session that slept and
   * resumed may have dropped it. A new session's first message is queued by `--cloud` itself, before
   * Somnio knows the session, so the start of the first turn keeps the cloud's own display; the display
   * applies from the next model request on. Only the display changes: whether and how much the model
   * thinks stays the session's own. Best effort: without the events endpoint, or when it refuses (then
   * left alone for a while) or doesn't answer, the message still goes.
   */
  private async applyThinkingDisplay(): Promise<void> {
    if (this.kind !== "claude" || !this.nativeId || this.closed || Date.now() < this.displayOffUntil) return;
    const display = claudeExtraArgs(this.ctx.profile.args)["thinking-display"];
    const account = this.account();
    if (!display || !account) return;
    try {
      await postCloudControl(account, this.nativeId, { subtype: "set_max_thinking_tokens", thinking_display: display });
    } catch (e) {
      const status = e instanceof CloudEventsError ? e.status : 0;
      if (status >= 400 && status < 500) this.displayOffUntil = Date.now() + 10 * 60_000;
      // The error holds the status and error type only, never the answer's text.
      this.ctx.log(`cloud thinking display: ${(e as Error).message}`);
    }
  }

  /** Until when the thinking display isn't sent again after the cloud refused it (ms). */
  private displayOffUntil = 0;

  private async claudeMessage(text: string): Promise<void> {
    await this.claudeQueue(text);
    this.follow();
  }

  private applyChain: Promise<void> = Promise.resolve();

  /**
   * Give a Claude cloud session the model and effort picked since it last got them: cloud sessions
   * take `/model <id>` and `/effort <level>` as messages (queued after a running turn). Serialized,
   * so a pick and a send don't both send the same command.
   */
  private applyClaudeSettings(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.kind !== "claude" || !this.nativeId || this.closed) return;
      for (const key of ["model", "effort"] as const) {
        const want = this[key] ?? "";
        if (want === (this.cloud[key] ?? "")) continue;
        await this.claudeQueue(`/${key} ${want || (key === "model" ? "default" : "auto")}`);
        this.setCloud({ [key]: want });
      }
    };
    const p = this.applyChain.then(run, run);
    this.applyChain = p.catch(() => undefined);
    return p;
  }

  /** Queue one message into the Claude cloud session (`claude -p --cloud <id>`). */
  private async claudeQueue(text: string): Promise<void> {
    // A send that never returns would hold every later message (results, reports) behind it: it is
    // cut off, and the failure goes to whoever sent it.
    const out = await this.run([...this.cli.args, "-p", "--cloud", this.nativeId!, "--output-format", "json"], text, undefined, undefined, cloudSend.ms);
    if (out.timedOut) {
      this.ctx.patchSummary({ status: "idle" });
      throw new Error(`The cloud session didn't take the message within ${Math.round(cloudSend.ms / 1000)} seconds; it may or may not have arrived`);
    }
    let res: { ok?: boolean; url?: string; error?: string } | undefined;
    for (const line of out.stdout.split(/\r?\n/).reverse()) {
      try {
        res = JSON.parse(line);
        break;
      } catch {
        // Not the JSON line.
      }
    }
    if (!res?.ok) {
      this.ctx.patchSummary({ status: "idle" });
      throw new Error(res?.error || out.stderr.trim().split(/\r?\n/).pop() || `claude exited with code ${out.code}`);
    }
    if (res.url && !this.cloud.url) this.setCloud({ url: res.url.replace(/[?#].*$/, "") });
  }

  // --- Reading a Claude cloud transcript back --------------------------------------------------
  // Claude Code has no live feed of a cloud session in the CLI. Somnio reads the session's events
  // (cloud-events.ts) with the account the CLI signed in: the whole conversation in order, thinking
  // included, and after the first read only what is new. Without a readable sign-in (macOS keeps it
  // in the Keychain; an expired one waits for the CLI to refresh it) or when the endpoint refuses,
  // `claude -p --teleport <id>` copies the conversation into a new local transcript; a UserPromptSubmit
  // hook that blocks the prompt stops it before any model turn, so a copy costs nothing. Somnio reads
  // the copy and deletes it. A copy is the CLI's own read of the same events, which it caps at 100
  // pages, so a long session's copy can miss part of it.
  // Somnio polls while a turn runs, through long turns and errors; with the events endpoint it also
  // keeps watching an idle session, so turns started elsewhere (its page, the Claude app) show up.

  private following: { timer?: NodeJS.Timeout; tries: number; since: number; read: boolean } | undefined;
  private syncing: Promise<void> | undefined;
  private feed: CloudEventsFeed | undefined;
  /** Until when the events endpoint is left alone after it refused this session (ms): copies meanwhile. */
  private eventsOffUntil = 0;
  /** Until when it is left alone after a busy or failed answer (ms): reads wait, no copy is taken. */
  private eventsWaitUntil = 0;
  /** When the idle watch last saw something new (ms). */
  private watchSince = 0;
  /** Where the last read came from. */
  private via: "events" | "copy" | undefined;
  private watchTimer: NodeJS.Timeout | undefined;
  /** What each item last upserted held: an unchanged item isn't sent again. */
  private shown = new Map<string, string>();

  /** The account sign-in for the events endpoint, unless it refused this session a moment ago. */
  private account() {
    return Date.now() >= this.eventsOffUntil ? claudeAccount(this.cli.env) : undefined;
  }

  /** Poll the cloud transcript until its last turn has ended. */
  private follow(): void {
    if (this.following?.timer) clearTimeout(this.following.timer);
    this.stopWatch();
    // Without the events endpoint only Somnio's own checkout of the repository can take a --teleport copy (it checks out branches).
    if (!this.cloud.repo && !this.account()) {
      if (!this.warnedNoRepo) this.notice("info", "Replies to this cloud session show on its page");
      this.warnedNoRepo = true;
      this.ctx.patchSummary({ status: "idle" });
      return;
    }
    this.following = { tries: 0, since: Date.now(), read: !this.starting };
    this.failures = 0;
    this.sameCopies = 0;
    this.lastCopy = "";
    this.ctx.patchSummary({ status: "running" });
    this.schedule(this.via === "events" ? 1_500 : 6_000);
  }

  private schedule(ms: number): void {
    const f = this.following;
    if (!f || this.closed) return;
    f.timer = setTimeout(() => void this.poll(), ms * cloudPolling.scale);
  }

  /** The wait before the next read: short while a turn is young, longer as it goes, long after misses. */
  private delay(tries: number): number {
    if (this.failures >= 5) return 120_000;
    if (this.via === "events") return tries < 20 ? 3_000 : tries < 100 ? 6_000 : 15_000;
    return tries < 6 ? 8_000 : tries < 20 ? 15_000 : tries < 60 ? 30_000 : 60_000;
  }

  private async poll(): Promise<void> {
    const f = this.following;
    if (!f || this.closed) return;
    f.tries++;
    let finished = false;
    try {
      finished = await this.sync();
    } catch (e) {
      this.ctx.log(`cloud sync: ${(e as Error).message}`);
    }
    if (this.following !== f || this.closed) return;
    // A turn can run for hours: following stops when it ends, or after half a day.
    if (finished || Date.now() - f.since > FOLLOW_MS * cloudPolling.scale) {
      this.following = undefined;
      // Ended or given up on: the turn's images leave the repository.
      void this.dropImages();
      this.ctx.patchSummary({ status: "idle" });
      this.watch();
      return;
    }
    this.schedule(this.delay(f.tries));
  }

  /**
   * Keep reading an idle session, slowly, while the events endpoint answers (a copy costs a CLI run,
   * so it isn't taken without a turn of Somnio's to follow): a turn started elsewhere is followed.
   */
  private watch(fresh = true): void {
    this.stopWatch();
    if (this.closed || this.paused || this.via !== "events" || !this.nativeId) return;
    if (fresh) this.watchSince = Date.now();
    // A session quiet for hours, or one that keeps failing, stops being watched (a send or a pasted link starts again).
    if (Date.now() - this.watchSince > WATCH_IDLE_MS * cloudPolling.scale || this.failures >= 10) return;
    this.watchTimer = setTimeout(async () => {
      this.watchTimer = undefined;
      this.watching = true;
      try {
        await this.watchOnce();
      } finally {
        this.watching = false;
      }
    }, WATCH_MS * cloudPolling.scale);
  }

  private watching = false;

  private async watchOnce(): Promise<void> {
    if (this.closed || this.following || this.paused) return;
    const before = this.feed?.events.length ?? 0;
    let ended = true;
    try {
      ended = await this.sync();
    } catch (e) {
      this.ctx.log(`cloud watch: ${(e as Error).message}`);
    }
    if (this.closed || this.following || this.paused) return;
    const grew = (this.feed?.events.length ?? 0) > before;
    if (!ended && grew) this.follow();
    else {
      // A whole turn started elsewhere and ended between two reads: it still ends a turn here (its
      // replies' Somnio requests run, a parent hears of it). It starts with a prompt of its own: replies
      // alone are a followed turn's events the endpoint returned late, whose end was already reported.
      const fresh = grew ? eventRecords(this.feed!.events.slice(before)) : [];
      const prompted = fresh.some((r) => r.type === "user" && !r.isMeta && !(Array.isArray(r.message?.content) && r.message.content.some((c: any) => c?.type === "tool_result")));
      if (prompted && fresh.some((r) => r.type === "assistant")) {
        this.ctx.patchSummary({ status: "running" });
        this.ctx.patchSummary({ status: "idle" });
      }
      this.watch(grew);
    }
  }

  private stopWatch(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = undefined;
  }

  private lastCopy = "";
  private sameCopies = 0;
  private warnedNoRepo = false;
  /** A session this driver just created, not read back yet: the cloud may take minutes to start. */
  private starting = false;
  private failures = 0;
  /** Stopped by the person (interrupt): no watching until the next send. */
  private paused = false;

  /** Refresh the transcript from the cloud once. True when the cloud's last turn has ended. */
  async sync(): Promise<boolean> {
    if (!this.nativeId || !this.claudeLike) return false;
    if (this.syncing) {
      await this.syncing;
      return false;
    }
    let finished = false;
    const job = (async () => {
      let read: { records: any[]; ended?: boolean } | undefined;
      const f = this.following;
      const waited = f ? Date.now() - f.since : Infinity;
      try {
        read = await this.readCloud();
        if (this.failures >= 5) this.notice("info", "Reading the cloud session again");
        this.failures = 0;
        if (f) f.read = true;
        this.starting = false;
      } catch (e) {
        // Waiting for a busy events endpoint isn't a miss.
        if (e === WAITING) return;
        this.ctx.log(`cloud sync: ${(e as Error).message}`);
        // A cloud session that is still starting can't be read yet: keep waiting quietly. Misses count
        // once it has been read before, or after the start-up allowance. After a few in a row Somnio says
        // why and keeps trying, slower; it stops after about an hour of misses.
        if (f && !f.read && waited < CLOUD_STARTUP_MS * cloudPolling.scale) return;
        if (++this.failures === 5) this.notice("warning", `Couldn't read the cloud session back: ${(e as Error).message}`);
        if (this.failures >= 35) finished = true;
        return;
      }
      if (this.closed) return;
      const records = read.records;
      void this.nameImported(records);
      // The branch the cloud session works on (relay sessions too): reviews read it from GitHub.
      // A detached checkout reports HEAD, which names no branch.
      const branch = cloudRecords(records).reverse().find((r) => typeof r.gitBranch === "string" && r.gitBranch && r.gitBranch !== "HEAD")?.gitBranch;
      if (branch && branch !== this.cloud.branch) this.setCloud({ branch });
      this.notePush(JSON.stringify(cloudRecords(records)));
      if (this.kind === "claude") this.noteUsage(records);
      if (this.kind === "relay") {
        finished = this.relaySync(records, waited);
        return;
      }
      const { items, unseen, rounds } = await claudeCloudItems(records, this.ctx.transcript?.() ?? [], { notes: this.notes, lost: this.lostImages, relayed: this.relayed, handled: this.ctx.handled?.() });
      this.rounds = rounds;
      const key = JSON.stringify(items);
      this.sameCopies = key === this.lastCopy ? this.sameCopies + 1 : 0;
      this.lastCopy = key;
      // The events have each turn's result: the turn has ended when the newest message is one, and
      // every send of Somnio's has arrived (a send that never does is given up on as with a copy).
      // Events carry no stop reason while a message streams, so before any result has been seen
      // (a first turn) "unchanged" counts only after many reads, not two.
      const same = read.ended === undefined && this.via === "events" ? Math.floor(this.sameCopies / 20) : this.sameCopies;
      const ended = claudeTurnEnded(records, unseen, same, waited / cloudPolling.scale);
      finished = read.ended !== undefined ? (read.ended && unseen === 0) || (unseen > 0 && ended) : ended;
      for (const it of items) {
        if (this.closed) break;
        const k = JSON.stringify(it);
        if (this.shown.get(it.id) === k) continue;
        this.shown.set(it.id, k);
        this.ctx.upsert(it);
      }
    })();
    this.syncing = job;
    try {
      await job;
    } finally {
      this.syncing = undefined;
    }
    return finished;
  }

  /** The window and lifetime tokens the cloud conversation's own usage fields report: the context meter shows them. */
  private noteUsage(records: any[]): void {
    const { context, usage } = claudeCloudUsage(records);
    if (usage && !sameTokens(usage, this.cloud.usage)) this.setCloud({ usage });
    if (context && (context.used !== this.reported?.used || context.max !== this.reported?.max)) {
      this.reported = context;
      this.ctx.patchSummary({ context });
    }
  }

  private reported: { used: number; max?: number } | undefined;

  private named = false;
  private nameTries = 0;
  private sourced = false;
  private sourceTries = 0;

  /**
   * An attached session still named "Cloud session" takes its own title, or its first message's; one
   * Somnio didn't start with a repository learns the repository its cloud session runs on (sessions it
   * starts default to it).
   */
  private async nameImported(records: any[]): Promise<void> {
    const name = !this.named && IMPORT_TITLE.test(this.ctx.title?.() ?? "");
    const source = !this.sourced && this.kind === "claude" && !this.cloud.repo && !this.cloud.sourceRepo;
    if (!name && !source) return;
    if (name) this.named = true;
    if (source) this.sourced = true;
    const account = this.account();
    const info = account ? await fetchCloudSession(account, this.nativeId!) : undefined;
    if (source) {
      if (info?.repo && !this.closed && !this.cloud.repo) this.setCloud({ sourceRepo: info.repo });
      else if (!info?.repo && ++this.sourceTries < 5) this.sourced = false;
    }
    if (!name) return;
    let title = info?.title;
    if (!title) {
      const first = cloudRecords(records).find((r) => r.type === "user" && !r.isMeta && contentText(r.message?.content).trim() && !(Array.isArray(r.message?.content) && r.message.content.some((c: any) => c?.type === "tool_result")));
      title = first ? promptTitle(withoutCloudNote(contentText(first.message.content))) || undefined : undefined;
    }
    if (!title) {
      // Tried again on a later read, a few times.
      if (++this.nameTries < 5) this.named = false;
      return;
    }
    if (!this.closed && IMPORT_TITLE.test(this.ctx.title?.() ?? "")) this.ctx.patchSummary({ title });
  }

  /**
   * The cloud conversation's records: from the events endpoint when the account can read it, else a
   * teleported copy (only in Somnio's own checkout of the repository). ended: whether the newest
   * message is a turn's result, when the records have results at all.
   */
  private async readCloud(): Promise<{ records: any[]; ended?: boolean }> {
    const account = this.account();
    if (account && Date.now() < this.eventsWaitUntil) throw WAITING;
    if (account) {
      try {
        this.feed ??= new CloudEventsFeed(this.nativeId!);
        await this.feed.read(account);
        this.via = "events";
        const records = eventRecords(this.feed.events);
        return { records, ended: records.some((r) => r.type === "result") ? eventsTurnEnded(records) : undefined };
      } catch (e) {
        const status = e instanceof CloudEventsError ? e.status : 0;
        this.ctx.log(`cloud events: ${(e as Error).message}`);
        // Refused (a sign-in without access to it, a session gone from this account), unreachable, or an
        // answer it can't read: copies for a while (a minute when it may pass).
        if (status !== 429 && status < 500) this.eventsOffUntil = Date.now() + EVENTS_RETRY_MS * (status === 0 || status === 200 ? 0.1 : 1);
        else {
          // Busy, failing or unreachable: wait as asked (or a minute) and try it again, without a copy meanwhile.
          const after = e instanceof CloudEventsError && e.retryAfter ? e.retryAfter * 1000 : 60_000;
          this.eventsWaitUntil = Date.now() + Math.min(after, 10 * 60_000) * cloudPolling.scale;
          throw e;
        }
        if (!this.cloud.repo) throw e;
      }
    }
    if (!this.cloud.repo) throw new Error("no sign-in to read it with");
    this.via = "copy";
    return { records: (await this.teleportCopy()) ?? [] };
  }

  /** Records of a fresh local copy of the cloud conversation (the copy itself is deleted). */
  private async teleportCopy(): Promise<any[] | undefined> {
    const dirs = claudeProjectDirs(this.cli.env, this.ctx.cwd);
    const before = new Set(dirs.flatMap((d) => listJsonl(d).map((f) => path.join(d, f))));
    const settings = syncSettingsFile();
    // --strict-mcp-config: a copy needs no MCP servers, and the user's (plugins' uvx/python servers) open
    // terminal windows on Windows on every poll.
    const out = await this.run([...this.cli.args, "-p", "--teleport", this.nativeId!, "--settings", settings, "--strict-mcp-config", "--output-format", "json", "x"], "", undefined, { ELECTRON_RUN_AS_NODE: "1" });
    // Only a copy of this cloud session counts: another session in the folder may write meanwhile.
    const fresh: { file: string; text: string; t: number }[] = [];
    for (const file of dirs.flatMap((d) => listJsonl(d).map((f) => path.join(d, f))).filter((x) => !before.has(x))) {
      const text = await fs.promises.readFile(file, "utf8").catch(() => "");
      if (text.includes(this.nativeId!) || /continued from another machine/i.test(text)) fresh.push({ file, text, t: statTime(file) });
    }
    try {
      if (!fresh.length) {
        throw new Error(out.stderr.trim().split(/\r?\n/).pop() || out.stdout.trim().split(/\r?\n/).pop() || `claude exited with code ${out.code}`);
      }
      const newest = fresh.sort((a, b) => b.t - a.t)[0]!;
      return newest.text.split(/\r?\n/).map(parseLine).filter(Boolean);
    } finally {
      for (const { file } of fresh) {
        await fs.promises.rm(file, { force: true }).catch(() => undefined);
        // Teleport may also leave a sibling folder of the copy's id (subagent transcripts, tool results).
        await fs.promises.rm(file.replace(/\.jsonl$/, ""), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private relayTurns = new Set<string>();
  private relayWarned = false;

  /**
   * A relay session's copy: the agent's turns (each the reason of a blocked prompt) become its
   * transcript. True when every message Somnio sent has its turn back (or, while the cloud starts, the
   * same allowance as a Claude session).
   */
  private relaySync(records: any[], waited: number): boolean {
    const { results, missing } = relayResults(cloudRecords(records));
    for (const [i, r] of results.entries()) {
      if (this.closed) return true;
      applyRelayResult(this.ctx, r);
      if (this.relayTurns.has(r.turn)) continue;
      this.relayTurns.add(r.turn);
      // A turn read for the first time also brings the agent's state: its session, mode and model.
      if (r.nativeId && r.nativeId !== this.cloud.agentSession) this.setCloud({ agentSession: r.nativeId });
      // A turn sent before the person's latest pick doesn't undo it (the pick goes with the next message).
      const patch: { mode?: string; model?: string } = {};
      if (r.mode && i >= this.picked.mode) patch.mode = this.mode = r.mode;
      if (r.model && i >= this.picked.model) patch.model = this.model = r.model;
      if (patch.mode || patch.model) this.ctx.patchSummary(patch);
    }
    if (missing) {
      if (!this.relayWarned) this.notice("error", "This cloud environment has no Somnio relay: add the setup script to it");
      this.relayWarned = true;
      return true;
    }
    if (results.length >= this.sentCount()) return true;
    // Nothing changes in the cloud while the hook runs: a turn may take the hook's whole hour, plus the
    // container's start-up and setup script, before its result is given up on.
    this.sameCopies = results.length === this.relaySeen ? this.sameCopies + 1 : 0;
    this.relaySeen = results.length;
    return this.sameCopies >= 6 && waited / cloudPolling.scale >= RELAY_WAIT_MS;
  }

  private relaySeen = -1;

  /** Relay sessions: the index of the first message sent with the latest model and mode picks. */
  private picked = { model: 0, mode: 0 };

  /** Relay messages being sent now. */
  private sending = 0;

  /**
   * Messages the cloud session took so far, and any being sent (each relay message has one turn back;
   * a failed send has none). A pick made while a message is on its way goes with the next one.
   */
  private sentCount(): number {
    return this.cloud.relaySent === undefined ? (this.ctx.transcript?.() ?? []).filter((it) => it.type === "user").length : this.cloud.relaySent + this.sending;
  }

  /** Run the CLI to completion with text on stdin. */
  private run(args: string[], input: string, onLine?: (line: string) => void, extraEnv?: Record<string, string>, timeoutMs?: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }> {
    return new Promise((resolve, reject) => {
      const cli = this.cli;
      const child = spawnAgent(cli.command, args, { cwd: this.ctx.cwd, env: extraEnv ? { ...cli.env, ...extraEnv } : cli.env });
      // A background copy of the transcript is not a turn: it neither blocks a send nor is interrupted.
      const track = !extraEnv;
      if (track) this.child = child;
      else this.copying = child;
      let stdout = "";
      let stderr = "";
      let pending = "";
      let timedOut = false;
      let settled = false;
      let grace: NodeJS.Timeout | undefined;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        if (this.child === child) this.child = undefined;
        if (this.copying === child) this.copying = undefined;
        if (onLine && pending.trim()) onLine(pending);
        // Cut off: pipes a descendant may still hold are let go, and their output no longer read.
        if (timedOut) for (const st of [child.stdin, child.stdout, child.stderr]) st?.removeAllListeners("data").destroy();
        resolve({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
      };
      // Cut off when it takes too long; settled even if its pipes stay open (a descendant holding them).
      const timer = timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            killTree(child);
            grace = setTimeout(() => finish(null), 2_000);
          }, timeoutMs)
        : undefined;
      child.stdout!.setEncoding("utf8");
      child.stderr!.setEncoding("utf8");
      child.stdout!.on("data", (d: string) => {
        stdout = (stdout + d).slice(-TAIL);
        if (!onLine) return;
        pending += d;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) onLine(l);
      });
      child.stderr!.on("data", (d: string) => {
        stderr = (stderr + d).slice(-TAIL);
        for (const l of d.split(/\r?\n/)) if (l.trim()) this.ctx.log(l);
      });
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        if (this.child === child) this.child = undefined;
        if (this.copying === child) this.copying = undefined;
        reject(e);
      });
      child.on("close", (code) => finish(code));
      child.stdin!.on("error", () => undefined);
      child.stdin!.end(input);
    });
  }


  /** The branch and pull request the cloud session names in its output (Codex reports no branch field): reviews read them from GitHub. */
  private notePush(text: string): void {
    const repo = this.cloud.repo;
    if (!repo || !text) return;
    const found = pushedIn(text, repo);
    const patch: Partial<SessionCloud> = {};
    if (found.pr && found.pr !== this.cloud.pr) patch.pr = found.pr;
    // Claude Code's records name the branch itself (gitBranch); output only fills it in when nothing did.
    if (found.branch && found.branch !== this.cloud.branch && (this.kind === "codex" || !this.cloud.branch)) patch.branch = found.branch;
    if (Object.keys(patch).length) this.setCloud(patch);
  }

  private async codexTurn(text: string, images?: ImageAttachment[]): Promise<void> {
    const run = ++this.runs;
    const args = [...this.ctx.profile.args, "exec"];
    if (this.nativeId) args.push("resume");
    args.push("--cloud");
    // Codex uploads image files itself. -i takes several values, so each file gets its own flag and
    // another flag follows the last: the prompt's "-" can't be read as one more file.
    const files = images?.length ? imageFiles(images) : undefined;
    for (const f of files?.files ?? []) args.push("-i", f);
    args.push("--json");
    // A cloud thread keeps the environment and model it started with: `exec resume --cloud` refuses
    // --env and -m, so they go only with the first turn. Its effort is the cloud's: `--cloud` refuses
    // a model_reasoning_effort override on any turn, so none is passed.
    if (!this.nativeId) {
      if (this.cloud.env) args.push("--env", this.cloud.env);
      if (this.model) args.push("-m", this.model);
    }
    if (this.nativeId) args.push(this.nativeId);
    args.push("-");
    let ended = false;
    let failure: string | undefined;
    // Codex numbers items per process, so each run gets its own prefix. Its replies are numbered across
    // runs instead ("cl-N", as Claude's cloud replies are), so the <somnio-request> blocks in them run
    // as Somnio's tools do for Claude's (sessions.ts runCloudRequests) and get their answers.
    const prefix = `cx${Date.now().toString(36)}${run}`;
    const out = await this.run(args, text, (line) => {
      let ev: Record<string, any>;
      try {
        ev = JSON.parse(line);
      } catch {
        return this.ctx.log(line);
      }
      const url = findUrl(ev);
      if (url && url !== this.cloud.url) this.setCloud({ url });
      this.notePush(line);
      switch (ev.type) {
        case "thread.started":
          if (typeof ev.thread_id === "string" && ev.thread_id !== this.nativeId) {
            this.nativeId = ev.thread_id;
            this.ctx.patchSummary({ nativeId: ev.thread_id });
            this.publishFixed();
          }
          break;
        case "item.started":
        case "item.updated":
        case "item.completed": {
          if (ev.item?.type === "agent_message") {
            // A reply is shown once complete, with its request blocks as Somnio tool calls.
            if (ev.type === "item.completed") for (const it of this.codexReply(codexExecItem(ev.item, `cl-${this.nextReply()}`, true)!)) this.ctx.upsert(it);
            break;
          }
          const item = ev.item && codexExecItem(ev.item, `${prefix}-${ev.item.id}`, ev.type === "item.completed");
          if (item) this.ctx.upsert(item);
          break;
        }
        case "turn.completed": {
          ended = true;
          const usage = codexCloudUsage(this.cloud.usage, ev.usage, this.model);
          if (!sameTokens(usage, this.cloud.usage)) this.setCloud({ usage });
          break;
        }
        case "turn.failed":
          ended = true;
          failure = String(ev.error?.message ?? "The cloud turn failed");
          break;
        case "error":
          this.ctx.log(String(ev.message ?? line));
          break;
      }
    }).finally(() => files?.remove());
    this.ctx.patchSummary({ status: "idle" });
    if (this.closed) return;
    if (failure) throw new Error(failure);
    if (!ended && out.code !== 0) throw new Error(out.stderr.trim().split(/\r?\n/).filter((l) => !/^\s*(WARNING|Reading additional input)/.test(l)).slice(-4).join("\n") || `codex exited with code ${out.code}`);
  }

  /** The number of the next Codex cloud reply: one past the highest in the transcript, then counted up. */
  private replyNo: number | undefined;
  private nextReply(): number {
    if (this.replyNo === undefined) {
      this.replyNo = 0;
      for (const it of this.ctx.transcript?.() ?? []) {
        const m = /^cl-(\d+)(?:-q\d+)?$/.exec(it.id);
        if (m) this.replyNo = Math.max(this.replyNo, Number(m[1]) + 1);
      }
    }
    return this.replyNo++;
  }

  /** A Codex cloud reply as transcript items: its words, then a Somnio tool call per request block in it. */
  private codexReply(reply: TranscriptItem): TranscriptItem[] {
    const out = [reply];
    relayCalls(out, [0]);
    return out;
  }

  /** Messages to a CLI's own cloud screen go one at a time, in order (a first one opens the screen). */
  private terminalChain: Promise<void> = Promise.resolve();

  private terminalSend(text: string): Promise<void> {
    const run = () => this.terminalDeliver(text);
    const p = this.terminalChain.then(run, run);
    this.terminalChain = p.catch(() => undefined);
    return p;
  }

  private async terminalDeliver(text: string): Promise<void> {
    // A message still waiting behind another when the session closed opens no screen.
    if (this.closed) throw new Error("The session was closed");
    if (this.term) {
      // The CLI's own screen takes the message as if typed.
      this.term.write(text.replace(/\r?\n/g, " ") + "\r");
      this.ctx.patchSummary({ status: "idle" });
      return;
    }
    // Once the screen has shown its conversation id, a message after it closed reopens that conversation.
    const template = this.ctx.profile.cloud ?? [];
    const resumable = template.some((a) => a.includes("{id}"));
    // A message too long for the command line opens the screen without it and is typed in, as later
    // messages are, once the screen has shown something; the send ends only once it is typed in, so a
    // later message can't overtake it.
    const long = !fitsCommandLine(text);
    let shown: () => void = () => undefined;
    const firstOutput = new Promise<void>((resolve) => (shown = resolve));
    const opened = await this.openTerminal(
      cloudArgs(template, long ? "" : text, this.cloud.env, resumable ? this.nativeId : undefined),
      (screen) => {
        shown();
        if (!resumable) return;
        const id = screenConversationId(screen);
        if (id && id !== this.nativeId) {
          this.nativeId = id;
          this.ctx.patchSummary({ nativeId: id });
        }
      },
      () => {
        shown();
        // Somnio can't tell when a typed-into screen has fetched its images: they go when the screen does.
        void this.dropImages();
        if (!this.closed) this.ctx.patchSummary({ status: "idle" });
      },
    );
    // Closed while the screen was starting: the screen goes too.
    if (this.closed) {
      opened?.close();
      throw new Error("The session was closed");
    }
    if (long) {
      // Typed only into the screen it opened for: one that closed or was replaced meanwhile gets nothing.
      const term = opened;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([firstOutput, new Promise((r) => (timer = setTimeout(r, TYPE_WAIT_MS)))]);
      clearTimeout(timer);
      await new Promise((r) => setTimeout(r, TYPE_DELAY_MS));
      // (this.term may have changed while waiting: TypeScript still holds it as undefined from above.)
      if (!term || (this.term as TerminalHandle | undefined) !== term) throw new Error("The cloud screen closed before the message could be typed in");
      term.write(text.replace(/\r?\n/g, " ") + "\r");
    }
    this.ctx.patchSummary({ status: "idle" });
  }

  async interrupt(): Promise<void> {
    // A cloud turn can't be stopped from the CLI; Somnio stops waiting for it (its page can stop it).
    if (this.following?.timer) clearTimeout(this.following.timer);
    this.following = undefined;
    this.paused = true;
    this.stopWatch();
    void this.dropImages();
    if (this.child) killTree(this.child);
    else if (this.term) this.term.write("\u0003");
    this.ctx.patchSummary({ status: "idle" });
  }

  // A relay session's choices go with its next message; a Claude session gets /model and /effort now
  // (or before the next message while one is being sent); a Codex thread's go with its first turn.
  async setModel(model: string): Promise<void> {
    this.refuseFixed("model");
    this.picked.model = this.sentCount();
    await this.pick("model", model);
  }
  async setMode(mode: string): Promise<void> {
    this.refuseFixed("mode");
    this.picked.mode = this.sentCount();
    this.mode = mode;
  }
  async setEffort(effort: string): Promise<void> {
    this.refuseFixed("effort");
    await this.pick("effort", effort);
  }

  private async pick(key: "model" | "effort", value: string): Promise<void> {
    const before = this[key];
    this[key] = value || undefined;
    if (this.kind !== "claude" || !this.nativeId || this.child) return;
    try {
      await this.applyClaudeSettings();
    } catch (e) {
      // Not applied: the picker keeps showing what the session runs.
      this[key] = before;
      throw e;
    }
  }
  async setConfig(): Promise<void> {}

  async close(opts?: { keep?: boolean }): Promise<void> {
    // Somnio stopping (or restarting the session) while a Claude turn runs, or its message is being
    // handed over: the cloud may not have fetched the images yet, and the session is followed again.
    // A person's close or delete takes them off whatever the turn is doing.
    const turnOpen = !!opts?.keep && this.claudeLike && (!!this.following || this.delivering > 0);
    this.keepImages = turnOpen;
    this.closed = true;
    if (this.following?.timer) clearTimeout(this.following.timer);
    this.following = undefined;
    this.stopWatch();
    if (this.child) killTree(this.child);
    if (this.copying) killTree(this.copying);
    // A cloud session that is still starting keeps its terminal: closing it would cancel the start.
    if (this.term && (!this.claudeLike || this.nativeId)) this.term.close();
    // A push still under way takes its images off again itself once it sees the session closed.
    await Promise.allSettled(this.pushing);
    // Those of a turn still running stay (in the session's cloud state) until a later follow sees it end.
    if (!turnOpen) await this.dropImages(15_000);
    await Promise.all(this.removing);
  }
}

export const cloudDriver: Driver = {
  create: (ctx) => new CloudSession(ctx),
};
