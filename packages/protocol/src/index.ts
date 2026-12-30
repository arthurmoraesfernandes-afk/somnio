/**
 * Somnio wire protocol: the types shared by the server, the web UI and the desktop shell.
 *
 * Transport: one WebSocket carrying JSON-RPC-like frames.
 *   client -> server  { id, method, params }
 *   server -> client  { id, result } | { id, error }
 *   server -> client  { event, data }   (unsolicited pushes)
 */

export * from "./vendor-settings";
export * from "./helper-automations";
export * from "./session-link";
import type { VendorSettingValue } from "./vendor-settings";
import type { HelperAutomationId } from "./helper-automations";


// ---------------------------------------------------------------------------
// Agents (a configured vendor CLI)
// ---------------------------------------------------------------------------

/** How Somnio talks to an agent CLI. */
export type DriverKind = "claude" | "codex" | "acp";

export interface AgentProfile {
  /** Stable id, e.g. "claude", "codex", "gemini", or a user-chosen slug. */
  id: string;
  name: string;
  driver: DriverKind;
  /** Executable to run. A bare name is looked up on PATH. */
  command: string;
  /** Extra arguments always passed to the executable. */
  args: string[];
  /** Environment variables layered on top of the global ones. */
  env: Record<string, string>;
  enabled: boolean;
  /** Model used for new sessions; empty means the CLI's own default. */
  defaultModel?: string;
  /** Permission/approval mode used for new sessions; empty means the CLI default. */
  defaultMode?: string;
  /** Reasoning effort used for new sessions, where the CLI supports it. */
  defaultEffort?: string;
  /** Accent colour for the agent's sessions in the UI. */
  color?: string;
  /** One or two characters drawn in the agent's mark. */
  glyph?: string;
  /** Extra models to always offer in the picker (merged with the live list). */
  extraModels?: string[];
  /**
   * A live model catalog to merge into the picker: an OpenAI-style `GET /models` URL that answers
   * `{ data: [{ id, name?, description? }] }` (for example https://openrouter.ai/api/v1/models).
   */
  modelsUrl?: string;
  /** Prefix that turns a catalog id into the id the CLI expects (for example "openrouter/"). */
  modelPrefix?: string;
  /** Headers sent with the catalog request; `${VAR}` is filled from the agent's environment, and the catalog is skipped while a variable is unset. */
  modelsHeaders?: Record<string, string>;
  /** Where this agent keeps its on-disk session history (overrides the default). */
  historyDir?: string;
  /** Which on-disk history format to read, when it differs from the driver default. */
  historyFormat?: HistoryFormat;
  /** True for profiles Somnio ships with; they can be edited but are re-created if deleted. */
  builtin?: boolean;
  /** Arguments that sign the CLI in (run in a terminal, in the agent's home); empty uses the vendor's own. */
  login?: string[];
  /** Somnio's own harness layer: system prompt, tool rules and reminders, applied through the CLI's own mechanism where it has one. */
  harness?: AgentHarness;
  /**
   * Arguments that run this CLI's own cloud session in a terminal (for CLIs whose cloud mode is
   * interactive only); `{prompt}` becomes the first message, `{env}` the cloud environment or
   * project, and `{id}` the CLI's own conversation id, read off its screen once it shows one, so a
   * later message reopens the same conversation. A flag whose value is empty is left out. Claude
   * Code and Codex have built-in cloud sessions and ignore it.
   */
  cloud?: string[];
}

/** The Claude Code cloud session a claude.ai/code link (or a bare session id) names. */
export function cloudSessionId(text: string): string | undefined {
  // Pasted forms: with or without the scheme or www, wrapped in <> or quotes, trailing query or slash.
  const m = /^\s*[<"'`]?(?:(?:https?:\/\/)?(?:www\.)?claude\.ai\/code\/)?((?:session|cse)_[A-Za-z0-9]{8,})(?:[/?#][^\s>"'`]*)?[>"'`]?\s*$/.exec(text);
  return m?.[1];
}

/**
 * How an agent runs cloud sessions: Claude Code and Codex natively, a CLI with an interactive cloud
 * mode through its `cloud` arguments (terminal), and every other ACP agent through a relay in a
 * Claude Code cloud container (see CloudRelayRequest).
 */
export function cloudKind(p: Pick<AgentProfile, "driver" | "cloud">): "claude" | "codex" | "terminal" | "relay" | undefined {
  if (p.driver === "claude") return "claude";
  if (p.driver === "codex") return "codex";
  if (p.cloud?.length) return "terminal";
  return p.driver === "acp" ? "relay" : undefined;
}

/**
 * Relay cloud sessions: an agent without a cloud of its own runs inside a Claude Code cloud container.
 * Each message Somnio sends to that Claude cloud session starts with a `<somnio-relay>` line holding a
 * CloudRelayRequest. A UserPromptSubmit hook in the container (the relay script, installed by the
 * environment's setup script) runs the agent over ACP with the rest of the message, then blocks the
 * prompt, so Claude's model never runs. The block reason, which Claude Code records in the transcript,
 * holds a CloudRelayResult between `<somnio-relay-output>` tags; Somnio reads it back like any Claude
 * cloud transcript and shows it as the agent's own conversation.
 */
export const RELAY_TAG = "somnio-relay";
export const RELAY_OUTPUT_TAG = "somnio-relay-output";

export interface CloudRelayRequest {
  v: 1;
  /** Somnio's agent id, and its name for messages. */
  agent: string;
  name: string;
  /** The agent's ACP command (a bare program name) and arguments. */
  command: string;
  args: string[];
  /** The profile's own non-secret variables (credentials come from the cloud environment, never the message). */
  env?: Record<string, string>;
  model?: string;
  mode?: string;
  effort?: string;
  /** The agent's session id to continue. */
  resume?: string;
  /** Unique per message sent, so the same text sent again is a new relay run. */
  nonce?: string;
}

export interface CloudRelayResult {
  v: 1;
  /** A unique id for this turn. */
  turn: string;
  agent: string;
  /** The agent's session id (to resume with). */
  nativeId?: string;
  stopReason?: string;
  /** Why the turn didn't run (CLI not installed, no credentials...). */
  error?: string;
  /** The turn's ACP session/update payloads, coalesced (whole messages, final tool states). */
  updates: Record<string, unknown>[];
  /** The agent's session state, for the pickers. */
  modes?: { id: string; name?: string }[];
  models?: { id: string; name?: string }[];
  mode?: string;
  model?: string;
  /** Some content was cut to fit the transcript. */
  truncated?: boolean;
}

/** What a cloud environment needs for relay sessions of an agent: the setup script, hosts to allow and secrets to add. */
export interface CloudRelaySetup {
  script: string;
  hosts: string[];
  secrets: string[];
}

/**
 * Prompt-level customisation of an agent, on top of the CLI's own files. Each part goes through the
 * CLI's own mechanism where it has one (see harnessSupport); otherwise Somnio adds it to the input.
 */
export interface AgentHarness {
  systemPrompt?: string;
  /** append: added to the CLI's own system prompt (default); replace: used instead of it. */
  systemPromptMode?: "append" | "replace";
  /** Tools the agent may use without asking. */
  allowTools?: string[];
  /** Tools the agent may not use. */
  denyTools?: string[];
  /** Nudges added to the agent's input as system reminders. */
  reminders?: HarnessReminder[];
}

export interface HarnessReminder {
  id: string;
  text: string;
  /** 0: the first prompt only; 1 (default): every prompt; N: every Nth prompt. */
  every?: number;
  /** Off keeps the reminder without sending it. */
  off?: boolean;
}

/** How a CLI takes each harness part. native: its own mechanism; inline: Somnio adds it to the prompt; none: not possible. */
export interface HarnessSupport {
  append: "native" | "inline";
  replace: "native" | "none";
  tools: "native" | "none";
  reminders: "native" | "inline";
}

/** Which harness family a profile belongs to (the CLI it runs). */
export function harnessFamily(p: Pick<AgentProfile, "id" | "driver" | "command" | "historyFormat">): "claude" | "codex" | "gemini" | "other" {
  if (p.driver === "claude") return "claude";
  if (p.driver === "codex") return "codex";
  const bin = (p.command.split(/[\\/]/).pop() ?? "").replace(/\.(cmd|exe|bat|ps1)$/i, "").toLowerCase();
  if (p.id === "gemini" || bin === "gemini") return "gemini";
  return "other";
}

export function harnessSupport(p: Pick<AgentProfile, "id" | "driver" | "command" | "historyFormat">): HarnessSupport {
  switch (harnessFamily(p)) {
    case "claude":
      return { append: "native", replace: "native", tools: "native", reminders: "native" };
    case "codex":
      return { append: "native", replace: "native", tools: "none", reminders: "inline" };
    case "gemini":
      return { append: "inline", replace: "native", tools: "native", reminders: "inline" };
    default:
      return { append: "inline", replace: "none", tools: "none", reminders: "inline" };
  }
}

/** The reminders due on a session's nth prompt (1-based). */
export function dueReminders(h: AgentHarness | undefined, n: number): HarnessReminder[] {
  return (h?.reminders ?? []).filter((r) => {
    if (r.off || !r.text.trim()) return false;
    const every = r.every ?? 1;
    return every <= 0 ? n === 1 : (n - 1) % every === 0;
  });
}

/** The tag Somnio wraps text it adds to a prompt in; the UI hides it from the transcript. */
export const HARNESS_TAG = "somnio-harness";

/** A prompt with Somnio's added harness text taken out (for display). */
export function stripHarness(text: string): string {
  if (!text.includes(HARNESS_TAG)) return text;
  return text.replace(new RegExp(`\\s*<${HARNESS_TAG}>[\\s\\S]*?</${HARNESS_TAG}>\\s*`, "g"), "\n\n").trim();
}

/**
 * A message from another session as the vendor received it (`<somnio-message from_session=… from_agent=…
 * from_title=…>body</somnio-message>` plus Somnio's guard line), read back from vendor or cloud history
 * where the item carries no `from`. `agentName` is the agent's display name; null if the text isn't one.
 */
export function parsePeerMessage(text: string): { sessionId: string; agentName: string; title: string; body: string } | null {
  // Quoted values may hold ">" (escaped since, raw in older histories), so the tag ends at the first one outside quotes.
  const m = /^\s*<somnio-message\b((?:[^>"]|"[^"]*")*)>\n?([\s\S]*?)\n?<\/somnio-message>/.exec(text);
  if (!m) return null;
  const attr = (n: string) => (new RegExp(`\\b${n}="([^"]*)"`).exec(m[1]!)?.[1] ?? "").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const sessionId = attr("from_session");
  if (!sessionId) return null;
  return { sessionId, agentName: attr("from_agent"), title: attr("from_title"), body: m[2]! };
}

/** An attribute value for the `<somnio-message>` tag: one line, and nothing that ends the value or the tag. */
export function peerAttr(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/"/g, "'").replace(/&/g, "&amp;").replace(/>/g, "&gt;");
}

/**
 * Somnio's own system prompt, built per session from sections. Each section loads when its
 * condition matches the session (vendor, model, session kind, seat role, enabled features and how
 * the prompt reaches the CLI). Built-in sections ship with Somnio; any can be edited, turned off
 * or added to in Harness. See packages/server/src/sysprompt.ts.
 */
export interface PromptSection {
  /** Stable id; a stored section with a built-in id replaces that built-in. */
  id: string;
  title: string;
  /** Text, with {{variables}} (see PROMPT_VARS). A line whose variables are all empty is dropped. */
  body: string;
  /** Loads only when every given part matches; absent loads always. */
  when?: PromptCondition;
  /** Sections load in ascending order (ties by id). */
  order: number;
  off?: boolean;
}

/** How Somnio's prompt reaches the CLI: in place of the CLI's own (replace) or added to it (append). */
export type PromptDelivery = "replace" | "append";
/** What a session is: one the person started, one an agent nested under itself, or a side chat. */
export type PromptKind = "top" | "nested" | "side";
/** Somnio features a section can depend on. */
export type PromptFeature = "sessions" | "browser" | "artifacts" | "skills" | "memory" | "review" | "swarm" | "council" | "mcp" | "instructions";
export const PROMPT_FEATURES: readonly PromptFeature[] = ["sessions", "browser", "artifacts", "skills", "memory", "review", "swarm", "council", "mcp", "instructions"];
export const PROMPT_FAMILIES = ["claude", "codex", "gemini", "other"] as const;
export const PROMPT_KINDS: readonly PromptKind[] = ["top", "nested", "side"];
export const PROMPT_ROLES = ["none", "reviewer", "judge", "worker", "synthesizer", "planner"] as const;
export const PROMPT_OS = ["windows", "mac", "linux"] as const;

export interface PromptCondition {
  /** The CLI family (harnessFamily). */
  family?: (typeof PROMPT_FAMILIES)[number][];
  /** Agent profile ids. */
  agent?: string[];
  /** Case-insensitive regular expression tested on the model id ("" or unknown model never matches). */
  model?: string;
  /** Like model, but the section loads when it does NOT match (an unknown model counts as not matching). */
  notModel?: string;
  kind?: PromptKind[];
  /** Seat role; "none" is a session that is not a seat. */
  role?: (typeof PROMPT_ROLES)[number][];
  /** Every listed feature must be on. */
  features?: PromptFeature[];
  /** Loads when none of these features is on. */
  without?: PromptFeature[];
  delivery?: PromptDelivery[];
  os?: (typeof PROMPT_OS)[number][];
}

/** Where the system prompt editor lists a section: base prompt, the CLI's native tools, Somnio's tools, or misc. */
export type PromptArea = "base" | "native" | "somnio" | "misc";
export function promptArea(id: string): PromptArea {
  if (id.startsWith("tools.")) return "native";
  if (id === "somnio" || id.startsWith("somnio.")) return "somnio";
  if (id.startsWith("misc.") || (id.startsWith("role.") && id !== "role.nested")) return "misc";
  return "base";
}

/** Variables a section body can use as {{name}}. */
export const PROMPT_VARS = ["agent", "family", "model", "modelName", "maker", "effort", "mode", "cwd", "git", "os", "shell", "date", "session", "parent", "role", "mcp", "instructions"] as const;

/** A section as Harness shows it. */
export interface PromptSectionView extends PromptSection {
  builtin: boolean;
  /** A built-in whose stored version differs from what Somnio ships. */
  edited: boolean;
  /** The shipped version of a built-in, for reset. */
  base?: PromptSection;
}

export interface PromptPreview {
  text: string;
  /** Sections that loaded, in order. */
  ids: string[];
  /** native: Settings chose each CLI's own prompt; own: the agent's harness replaces it. */
  delivery: PromptDelivery | "native" | "own";
  /** How the text reaches this CLI: its own mechanism, or added to the first prompt. */
  via: "native" | "inline";
}

/** One exchange with the system prompt agent, oldest first, so a follow-up can refer back. */
export interface PromptAgentTurn {
  role: "user" | "agent";
  text: string;
}

export interface PromptAgentRequest {
  /** What the person wants changed, in their words. */
  request: string;
  /** The sections as edited now, unsaved edits included. */
  sections: PromptSection[];
  /** The scope on screen: new sections get this condition unless the request says otherwise. */
  scope?: PromptCondition;
  /** The scope in words ("every session", "Codex", "sub-sessions"). */
  scopeLabel?: string;
  /** The part of the editor on screen: base, native, somnio or misc. */
  area?: string;
  /** The section open in the editor, if any. */
  focus?: string;
  history?: PromptAgentTurn[];
  /** The Team prompts as edited now (unsaved edits included), which the agent can edit too. */
  teamPrompts?: PromptAgentTeamPrompt[];
  /** The Team prompt on screen, when the person is on Harness's Team page. */
  teamFocus?: TeamPromptId;
}

/** A Team prompt as the system prompt agent sees it. */
export interface PromptAgentTeamPrompt {
  id: TeamPromptId;
  text: string;
  /** Somnio's default changed since this edit was saved: the new default, so the agent can merge it. */
  newDefault?: string;
}

/** A Team prompt's new text from the agent; the Team page applies it as an unsaved edit. */
export interface PromptAgentTeamChange {
  id: TeamPromptId;
  text: string;
}

/** A section the agent changed, added or removed; the editor applies these as unsaved edits. */
export interface PromptAgentChange {
  id: string;
  section?: PromptSection;
  remove?: true;
}

export interface PromptAgentResult {
  reply: string;
  changes: PromptAgentChange[];
  teamChanges?: PromptAgentTeamChange[];
}

export type HistoryFormat = "claude" | "codex" | "gemini" | "opencode" | "qwen" | "kimi" | "grok" | "copilot" | "cursor" | "kiro" | "goose" | "none";

export interface AgentProbe {
  agentId: string;
  ok: boolean;
  /** Resolved absolute path of the executable, if found. */
  resolvedPath?: string;
  version?: string;
  error?: string;
  /** true / false when the CLI can tell whether it is signed in; absent when unknown. */
  signedIn?: boolean;
}

/** Whether an agent can run on this machine. */
export interface AgentReadiness {
  /** The agent's command is found (Claude Code runs from the SDK's own copy). */
  installed: boolean;
  /** true / false when the CLI can tell whether it is signed in; absent when unknown or not installed. */
  signedIn?: boolean;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * Where a session was started.
 * - somnio:  started from this app
 * - cli:     the vendor's terminal CLI
 * - desktop: a vendor's desktop app (for example Claude Desktop or Codex Desktop)
 * - ide:     an editor extension (VS Code, JetBrains, Zed...)
 * - sdk:     a script or another tool using the vendor's SDK / headless mode
 * - cloud:   a vendor's hosted/remote session
 */
export type SessionOrigin = "somnio" | "cli" | "desktop" | "ide" | "sdk" | "cloud" | "unknown";

/** Top-level conversation, or a subagent spawned by another session. */
export type SessionKind = "top" | "subagent";

export type SessionStatus =
  | "starting"
  | "idle"
  | "running"
  | "awaiting" // waiting on the user (permission or question)
  | "error"
  | "closed"
  | "history"; // read from disk, not attached to a live process

export interface SessionCloud {
  /** The GitHub repository (owner/name) the session works on. */
  repo?: string;
  /** An attached session Somnio didn't start: the repository its cloud session reports (owner/name). Sessions it starts default to it. */
  sourceRepo?: string;
  env?: string;
  url?: string;
  terminal?: string;
  /** The branch the cloud session works on (where it pushes). */
  branch?: string;
  /** The existing branch it was started on (a pull request's head): it is told to push there, not to a new branch. */
  startBranch?: string;
  /** The pull request the cloud session opened, when it names one. */
  pr?: number;
  /** Relay sessions: the agent's own session id inside the cloud container (it resumes from it). */
  agentSession?: string;
  /** Relay sessions: how many messages reached the cloud session (each gets one relay turn back). */
  relaySent?: number;
  /**
   * The last reply ("cl-N" position) whose <somnio-request> blocks Somnio ran. The transcript carries
   * each block as a tool item ("cl-N-q0", named mcp__somnio__<tool>) and its result as that item's output.
   */
  handled?: number;
  /** The reply ("cl-N" position) whose request results haven't gone out yet. */
  answering?: number;
  /**
   * The requests Somnio took up, by what they ask (tool and arguments) and how many identical ones came
   * before them in the conversation: positions can move between reads (another source, a restart), so a
   * request already taken up is known by this, and never runs twice. The newest few hundred.
   */
  ran?: string[];
  /** Somnio was following it when it last stopped: it follows it again when it starts. */
  reattach?: boolean;
  /** Claude sessions: the model and effort the cloud session was last given (at creation, or with /model and /effort); "" is the CLI's default. */
  model?: string;
  effort?: string;
  /** Refs (refs/somnio/attachments/...) holding a message's images that Somnio put on the repository and hasn't taken off yet. */
  imageRefs?: string[];
  /**
   * Tokens the cloud session used over its life, as its own events report them (Claude: each API
   * message's usage; Codex: each turn's running total). Input leaves out cache reads; thinking is part of output.
   */
  usage?: CloudTokens;
}

/** A cloud session's lifetime token counts (see SessionCloud.usage). */
export interface CloudTokens {
  model?: string;
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One file a cloud session's work changes, with GitHub's patch when it has one. */
export interface CloudFile extends GitFile {
  patch?: string;
}

/**
 * What a cloud session's work changes. from "github": its pushed branch (or pull request) against its
 * base, read from GitHub. from "events": nothing pushed yet, so the files its own edits name, without patches.
 */
export interface CloudChanges {
  from: "github" | "events";
  repo?: string;
  branch?: string;
  base?: string;
  head?: string;
  pr?: number;
  files: CloudFile[];
}

/**
 * How a message sent while a turn runs is delivered. queue: after the turn ends, as a turn of its own.
 * steer: into the running turn now, the CLI's own way where it has one (Claude Agent SDK priority
 * "now", Codex turn/steer), otherwise by stopping the turn and sending it as the next one.
 */
export type Delivery = "queue" | "steer";

/** A message of the person's waiting in a session's queue (see SessionSummary.queued). */
export interface QueuedMessage {
  /** Becomes the transcript item's id once it is sent. */
  id: string;
  text: string;
  /** How many attachments go with it (kept on the server, not shown here). */
  images?: number;
  /** Steering through Stop (a CLI without its own steering): it goes as soon as the turn has stopped. */
  steer?: boolean;
  at: number;
}

export interface SessionSummary {
  /** Somnio id (stable across restarts). */
  id: string;
  agentId: string;
  /** The vendor's own session/thread id, when known. */
  nativeId?: string;
  title: string;
  cwd: string;
  origin: SessionOrigin;
  /** Raw vendor marker the origin was derived from (entrypoint, originator, source). */
  originDetail?: string;
  kind: SessionKind;
  /** Parent Somnio session id for subagents. */
  parentId?: string;
  /**
   * Nested sessions: the Somnio session this one was started from (by the user, or by an agent
   * through Somnio's session tools). Unlike a subagent it is a full conversation of its own, of any
   * vendor, that takes input; it is listed under the session that started it.
   */
  nestedUnder?: string;
  /** A nested session an agent started reports each finished turn back to that session. */
  wakeParent?: boolean;
  /** A side chat: a fork of the session it's nested under, opened beside it and removed when closed. */
  side?: boolean;
  createdAt: number;
  updatedAt: number;
  status: SessionStatus;
  model?: string;
  mode?: string;
  /**
   * Whether `mode` was picked (by the person, a Team default or the agent that started it) rather than
   * read from the CLI: only a picked mode is passed when the session starts again. Unset on sessions
   * saved before this was recorded, whose mode is passed as before.
   */
  modeSet?: boolean;
  effort?: string;
  /** True when a live process is attached and can take input. */
  live: boolean;
  /** Session-specific env overrides (applied when the process starts). */
  env?: Record<string, string>;
  /** Number of transcript items (cheap size hint for history sessions). */
  itemCount?: number;
  error?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Path of the on-disk transcript for history sessions. */
  historyPath?: string;
  /** Context window use as the agent last reported it (tokens). */
  context?: { used: number; max?: number };
  /** The scheduled task that started this session. */
  task?: string;
  /** The git worktree Somnio made for this session: its branch and the main checkout it came from. */
  worktree?: { branch: string; repo: string; root: string };
  /**
   * A session that runs on the vendor's cloud, not this machine: the cloud environment or project
   * it was started in, its page, and the terminal showing the CLI's own cloud screen (if any).
   */
  cloud?: SessionCloud;
  /** The kind of work the first prompt asks for, as a helper classifier tagged it (bugfix, feature, question...). */
  topic?: string;
  /** Set on a session Somnio started as a reviewer or judge seat for another session's work (or for the council). */
  role?: SeatRole;
  /** The council run a seat belongs to. */
  council?: string;
  /** The swarm run a seat belongs to. */
  swarm?: string;
  /** Review before ready: what this session's reviewers are and how the last review went. */
  review?: SessionReview;
  /** Who named it: a helper model (so a later topic change may rename it), or whoever started or renamed it (so the agent's own title leaves it alone). Unset: taken from the prompt. */
  titleBy?: "helper" | "given";
  /** Helper automations: a recap of a long turn, written when it ended. */
  recap?: { text: string; at: number };
  /**
   * The person's messages waiting for the current turn to end, oldest first: delivered one turn each,
   * editable and removable until then. After Stop they wait (held) until the person sends again.
   */
  queued?: QueuedMessage[];
  /** Set by Stop: the queue is not delivered until the person sends something or sends one of them now. */
  queueHeld?: boolean;
  /** Helper automations: what the user would likely type next. Cleared when they send. */
  suggestion?: string;
  /** Helper automations: how the last turn ended, read by a classifier. */
  turnState?: { state: "done" | "working" | "blocked" | "failed"; detail: string; needs?: string; at: number };
  /** Helper automations: what a running subagent or nested session is doing, in 3-5 words. */
  progress?: string;
  /** While awaiting: the permission prompt or question waiting on the person, as text (the newest when several wait). */
  attention?: string;
  /** While awaiting: whether what waits is a permission prompt or a question. */
  attentionKind?: "permission" | "question";
  /** While awaiting: the waiting request's id, new for every prompt or question. */
  attentionId?: string;
  /** The latest turn failed though the session went back to idle (a vendor error, a refused send); cleared when the next turn starts. */
  turnFailed?: string;
  /** A turn ended with a reply the person has not opened yet; cleared by sessions.read. */
  unread?: boolean;
  /** The transcript view the person picked for this session; unset uses the default (Focus for nested sessions and subagents). */
  view?: TranscriptView;
  /** When the person turned Focus on (ms): turns whose prompt came earlier keep their full view. Unset: every turn. */
  focusSince?: number;
  /** The view the session was in when Focus was turned on (unset: the app setting); turns from before Focus are shown in it. */
  preFocusView?: TranscriptView;
  /**
   * Team mode: the Team this session belongs to, named by its lead's id. The lead (team === id) is
   * always a top-level session started as a Team; its nested sessions (threads) and subagents are
   * members. Set only when a session is created: no running session becomes a Team, and a Team
   * never stops being one.
   */
  team?: string;
}

/** Why Somnio started a seat session (reviews, the council, swarms). */
export type SeatRole = "reviewer" | "judge" | "worker" | "synthesizer" | "planner";

/** An agent, and optionally a model, effort and mode, to run a reviewer or judge seat with. */
export interface SeatChoice {
  agentId: string;
  model?: string;
  effort?: string;
  mode?: string;
}

/** A verdict line as a reviewer or judge returns it. */
export type Verdict = "PASS" | "PASS-WITH-FIXES" | "FAIL" | "NEEDS_IMPROVEMENT";

/** One kind of reviewer: the lens it reads a change through. Built-in kinds can be edited; custom kinds added. */
export interface ReviewerKind {
  id: string;
  name: string;
  /** One line on what this reviewer looks for. */
  description: string;
  /** The lens: what to sweep and what to leave to other reviewers. */
  prompt: string;
  /** Path globs and words in the task that make this kind a good fit (for the ranked recommendation). */
  paths?: string[];
  words?: string[];
  /** Guard-class kinds (security): two reviewers on different lenses when "guard" is on. */
  guard?: boolean;
  builtin?: boolean;
  /** Hidden from pickers and never recommended. */
  off?: boolean;
  /** Seat for this kind only, else the default reviewer. */
  seat?: SeatChoice;
}

/** A reviewer kind ranked for one change: higher score fits better. */
export interface ReviewerPick {
  kind: string;
  score: number;
  /** What matched (paths or words). */
  why: string[];
}

/** One reviewer's run on a session's change. */
export interface ReviewRun {
  kind: string;
  /** The reviewer seat session. */
  seatId?: string;
  agentId: string;
  model?: string;
  /** Reasoning effort the seat was asked for, when named. */
  effort?: string;
  state: "running" | "done" | "error";
  verdict?: Verdict;
  /** Counts by severity, from the reviewer's findings. */
  critical?: number;
  important?: number;
  minor?: number;
  error?: string;
}

/** A session's reviewers (as assigned) and the state of its latest review. */
export interface SessionReview {
  /** Reviewer kinds assigned to this session; empty or absent picks the top recommendation. */
  kinds?: string[];
  /** Reviewer seat for this session, else the default. */
  seat?: SeatChoice;
  /** Reviews are off for this session. */
  off?: boolean;
  /** Reviews are on for this session even where the defaults would skip it (nested sessions). */
  on?: boolean;
  /** Commit the change was measured from (HEAD when the session first worked). */
  base?: string;
  /** Fingerprint of the change last reviewed: an unchanged tree is not reviewed again. */
  reviewed?: string;
  /** Fingerprint of the change a round that could not run tried: it is not tried again on its own. */
  tried?: string;
  /** Rounds in a row that could not run: after two, ready retries only with another reviewer. */
  failures?: number;
  /** reviewing, passed, changes (findings sent back), failed (seat error), stopped (fix rounds used up). */
  state?: "reviewing" | "passed" | "changes" | "failed" | "stopped";
  /** Overall verdict of the latest round (the worst of its reviewers). */
  verdict?: Verdict;
  /** Review round on this change, from 1; resets once a review passes. */
  round?: number;
  /** Rounds in a row that did not pass. */
  streak?: number;
  runs?: ReviewRun[];
  at?: number;
}

/** Review before ready, as the app's settings choose it. */
export interface ReviewSettings {
  /** Default on. */
  enabled?: boolean;
  /** "ready" (default): only when the agent calls the ready tool (or on demand); "changes": also whenever a turn ends with new changes. */
  trigger?: "changes" | "ready";
  /** Default reviewer seat; absent picks another vendor than the author's ("opposite family"). */
  seat?: SeatChoice;
  /** Seat used when the default reviewer cannot start. */
  fallback?: SeatChoice;
  /** Kinds used when a session has none assigned; absent or empty takes the top recommendation. */
  kinds?: string[];
  /** How many recommended kinds run when none are assigned (default 1, max 3). */
  count?: number;
  /** Guard-class changes (security kinds) take a second reviewer on another lens. Default on. */
  guard?: boolean;
  /** Send findings back to the author to fix (default on). */
  autoFix?: boolean;
  /** Fix rounds before the review stops and the tension is handed on (default 3). */
  maxRounds?: number;
  /** Review sessions an agent started under another session too (default off: their parent reviews them). */
  nested?: boolean;
  /** Reasoning effort for reviewer seats on CLIs that take one, when the seat names none: "medium" by default, "" for the CLI's own setting. */
  effort?: string;
  /** Extra instructions every reviewer gets. */
  instructions?: string;
  /** Edited built-in kinds and custom kinds, by id. */
  kindsCatalog?: ReviewerKind[];
}

/**
 * Swarm: many cheap workers run in parallel on the same question (research, each on another model)
 * or on shards of a list (sweeps, mechanical maps); a bigger model digests their answers. A planner
 * seat may split the task first, and the synthesizer may ask for another round (loops).
 */
export type SwarmPattern = "research" | "sweep" | "map";

/** A swarm recipe: how a task is split, what each worker is told and how answers are digested. */
export interface SwarmRecipe {
  id: string;
  name: string;
  description: string;
  pattern: SwarmPattern;
  /** Brief every worker gets ({task}, {item}, {angle} are filled in). */
  worker: string;
  /** Brief the synthesizer gets ({task}, {answers}); none = answers are returned as they are. */
  synth?: string;
  /** A planner seat splits the task into items (sweep/map) or angles (research) when none are given. */
  plan?: boolean;
  /** Research angles, one per worker, when not planned. */
  angles?: string[];
  /** Rounds at most: the synthesizer can ask for more work (NEXT: lines) until this. Default 1. */
  rounds?: number;
  builtin?: boolean;
  off?: boolean;
}

export interface SwarmSettings {
  /** Default on. */
  enabled?: boolean;
  /** Worker pool: cheap models, used in turn (research spreads one question across all of them). */
  workers?: SeatChoice[];
  /** The bigger model that digests answers. */
  synth?: SeatChoice;
  /** The seat that splits tasks (default: the synthesizer). */
  planner?: SeatChoice;
  /** Workers running at once (default 4, max 16). */
  concurrency?: number;
  /** Worker tasks per run at most (default 12, max 64). */
  maxTasks?: number;
  /** Extra instructions every worker gets. */
  instructions?: string;
  /** Edited built-in recipes and custom recipes, by id. */
  recipes?: SwarmRecipe[];
}

/** One worker task in a swarm run. */
export interface SwarmTask {
  id: string;
  round: number;
  /** The item (sweep/map) or angle (research) it works on. */
  item?: string;
  agentId: string;
  model?: string;
  seatId?: string;
  state: "queued" | "running" | "done" | "error" | "stopped";
  /** Its seat waits on a permission prompt or a question: open it to answer. */
  awaiting?: boolean;
  /** Its answer (clipped). */
  text?: string;
  error?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface SwarmRun {
  id: string;
  /** The session that started it (it gets the result as a turn when done), if any. */
  sessionId?: string;
  recipe: string;
  pattern: SwarmPattern;
  task: string;
  cwd: string;
  state: "planning" | "running" | "synthesizing" | "done" | "error" | "stopped";
  round: number;
  rounds: number;
  tasks: SwarmTask[];
  planner?: { seatId?: string; agentId: string; model?: string; state: "running" | "done" | "error" };
  synth?: { seatId?: string; agentId: string; model?: string; state: "running" | "done" | "error" };
  /** The digest (or the joined answers when the recipe has no synthesizer). */
  result?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

/** What starts a swarm run (from the app or the swarm tool). */
export interface SwarmStartParams {
  task: string;
  recipe?: string;
  sessionId?: string;
  cwd?: string;
  /** Explicit items (sweep/map) or angles (research): skips the planner. */
  items?: string[];
  /** Override the worker pool / synthesizer for this run. */
  workers?: SeatChoice[];
  synth?: SeatChoice;
  rounds?: number;
  /** Hand the result to the session as a turn when done (default true when a session started it). */
  wake?: boolean;
}

/**
 * A session's subagent or agent-team teammate, as its Subagents button and pane show it, or a nested
 * session (Somnio's own, or a cloud child session) as the group of the subagents found under it.
 */
export interface SubagentInfo {
  id: string;
  agentId: string;
  title: string;
  /**
   * subagent: the vendor's own subagent (a Claude Code Task, a Codex sub-thread, an ACP agent's
   * sub-session...); teammate: a named member of the vendor's agent team, spawned by the agent;
   * nested: a reviewer Somnio ran as a subagent (role "reviewer"), else a nested session listed only
   * as the group heading of subagents under it.
   */
  kind: "subagent" | "teammate" | "nested";
  /** The row this one nests under when it is not a direct child of the session asked about. */
  under?: string;
  /** A seat Somnio started for the session: its reviewer (the ready tool). */
  role?: SeatRole;
  /** Runs on the vendor's cloud. */
  cloud?: boolean;
  status: SessionStatus;
  model?: string;
  /** First and latest activity (ms). While working, the work time runs to now. */
  startedAt: number;
  lastAt: number;
  context?: { used: number; max?: number; estimated?: boolean };
  /** The brief it was given. */
  task?: string;
  /** What it is doing now (the running tool), else its latest reply. */
  latest?: string;
  /** Tool calls made. */
  tools: number;
  /** Its own plan, when it keeps one. */
  plan?: PlanEntry[];
  /** A helper's 3-5 word label of what it is doing. */
  progress?: string;
}

/** One row of a context breakdown. kind: content in the window, free room, or the compaction reserve. */
export interface ContextCategory {
  /** Stable key where the vendor gives one (system_prompt, messages, tools...). */
  id?: string;
  name: string;
  tokens: number;
  kind: "used" | "free" | "buffer";
}

/** One line of a session's token use; usd is an estimate at list prices (absent when unknown). */
export interface TokenLine {
  id: "input" | "output" | "thinking" | "cache_read" | "cache_write";
  name: string;
  tokens: number;
  usd?: number;
}

/** Tokens a session used over its life, by kind. Output lines leave out thinking, which has its own line. estimated: counted from the transcript. */
export interface TokenUsage {
  model?: string;
  lines: TokenLine[];
  usd?: number;
  estimated?: boolean;
}

/** What fills a session's context window. estimated: counted from the transcript, not reported by the agent. */
export interface ContextUsage {
  used: number;
  max?: number;
  model?: string;
  estimated?: boolean;
  categories: ContextCategory[];
  /** Tokens used over the session's life (not just what's in the window now). */
  tokens?: TokenUsage;
}

export interface ChoiceOption {
  id: string;
  label: string;
  description?: string;
  /** The concrete model an alias points at right now (Claude's "default" -> claude-opus-5-5). */
  resolved?: string;
  /** Short list price ("$3/$15" per million tokens in/out, "free", or "plan" on a subscription). Only sent while Settings > prices for chat models is on. */
  price?: string;
  /** Artificial Analysis Intelligence Index (higher ranks first). Only sent while the model picker sorts by ranking or cost. */
  rank?: number;
  /** List price in USD per million tokens, blended 3:1 input:output. Only sent while the model picker sorts by ranking or cost. */
  cost?: number;
}

/** A model as the picker knows it: the agent (provider) that runs it and its id there. */
export interface ModelRef {
  agent: string;
  model: string;
}

/** A named list of models the user keeps, shown as a filter in the model picker. */
export interface ModelList {
  id: string;
  name: string;
  models: ModelRef[];
}

export type ModelSort = "default" | "rank" | "cost";

/** The model picker: how it sorts, what it hides until shown, and the user's own lists. */
export interface ModelPickerSettings {
  /** default: grouped by provider, then by lab inside aggregators; rank: Artificial Analysis Intelligence Index; cost: cheapest first. */
  sort?: ModelSort;
  /** Hidden until the picker's rail shows them again: providers are agent ids, labs are model makers (vendors.ts ids). */
  hidden?: { providers?: string[]; labs?: string[]; models?: ModelRef[] };
  lists?: ModelList[];
  /** The list the picker opens on; empty shows every model. */
  list?: string;
  /** One row per model, wherever several providers serve it (batch and regional twins too): the lab's own CLI first, then OpenCode, then OpenRouter. */
  dedupe?: boolean;
}

/** A vendor CLI's settings as Somnio reads them (see VENDOR_SETTINGS). */
export interface VendorSettingsState {
  vendor: string;
  /** The settings file in the CLI's current home. */
  file?: string;
  /** Set when the file exists but can't be read; nothing is written then. */
  fileError?: string;
  /** Active values: keys from the settings file, variables from the agent's environment. */
  values: Record<string, VendorSettingValue>;
  /** Variables Somnio's own environment already sets (Settings > environment or the system). */
  inherited: Record<string, string>;
}

/** What the CLI runs with when Somnio passes nothing: its own config and built-in defaults. */
export interface AgentDefaults {
  model?: string;
  mode?: string;
  effort?: string;
}

/** What the live process says it supports right now. Everything is advisory, never a gate. */
export interface SessionOptions {
  models: ChoiceOption[];
  modes: ChoiceOption[];
  efforts: ChoiceOption[];
  commands: SlashCommand[];
  /** Values in effect that the session summary doesn't carry (Claude's effort level). */
  current?: AgentDefaults;
  /** Extra vendor-specific knobs (ACP config options, Codex sandbox...). */
  config: ConfigOption[];
  /** Settings this session can no longer change (e.g. a Codex cloud thread keeps the model it started with). */
  fixed?: ("model" | "mode" | "effort")[];
}

export interface ConfigOption {
  id: string;
  label: string;
  value: string;
  options: ChoiceOption[];
  description?: string;
}

export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
}

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

export type ToolStatus = "pending" | "running" | "done" | "error";

/** Unsent composer input. */
export interface Draft {
  /** Set by the server for a handed-back prompt, so a client merges each one once. */
  id?: string;
  text: string;
  images?: ImageAttachment[];
}

/** What an attachment is, from its media type: an image, audio (a voice note), video, or any other file. */
export type MediaKind = "image" | "audio" | "video" | "file";

/** How Somnio got an attachment to the agent (shown on the attachment in the transcript). */
export type AttachmentVia =
  /** As the vendor's own content block or flag. */
  | "native"
  /** Its speech as text (Somnio's dictation engine), the file beside it. */
  | "transcript"
  /** Key frames as images plus its speech as text, the file beside it. */
  | "frames"
  /** Saved where the agent can open it (the session's folder, or its repository for a cloud session), its path in the message. */
  | "file";

/**
 * A file sent with a message: an image, audio (a recorded voice note), video, a PDF or any other file.
 * The field that carries these is still called `images` on the wire, for compatibility.
 */
export interface Attachment {
  mediaType: string;
  /** Base64 data without the data: prefix. Empty when `path` holds the file (a large local file) or once delivered. */
  data: string;
  name?: string;
  /** The file on the computer running Somnio, when the composer knows it (desktop app). */
  path?: string;
  /** Size in bytes. */
  size?: number;
  /** Set once it was delivered. */
  via?: AttachmentVia;
  /** Where the fallback put the file for the agent (a path in the session's folder, or a repository ref). */
  placed?: string;
  /** Its speech as text, when the fallback transcribed it. */
  transcript?: string;
  /** Why it could not be delivered in full (a fallback step failed); the rest still went. */
  error?: string;
}

/** Kept for existing callers: every attachment, not only images. */
export type ImageAttachment = Attachment;

export function mediaKind(mediaType: string): MediaKind {
  const t = String(mediaType || "").toLowerCase();
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("audio/")) return "audio";
  if (t.startsWith("video/")) return "video";
  return "file";
}

/** What a session can take natively, per kind; every other kind goes through a fallback. pdf: PDFs as documents. */
export interface MediaSupport {
  image?: boolean;
  audio?: boolean;
  video?: boolean;
  pdf?: boolean;
  /** PDFs, video and other files as embedded resources (ACP embeddedContext); the file is also saved where the agent can open it. */
  embedded?: boolean;
  /** Any file, placed by the driver itself (a cloud driver pushes them to the repository). */
  file?: boolean;
  /** Images that are local files go by their path: the CLI opens them itself (Codex localImage). */
  imagePath?: boolean;
  /** The largest file, in bytes, the vendor takes natively per kind; a larger one goes as a saved file. */
  limit?: { image?: number; audio?: number; pdf?: number };
}

export type TranscriptItem =
  /** `from` marks a message another session sent (Somnio's send_message tool), not the user's own. */
  | { type: "user"; id: string; text: string; images?: ImageAttachment[]; at?: number; from?: MessageSender }
  | { type: "assistant"; id: string; text: string; at?: number; parentToolId?: string }
  | { type: "thinking"; id: string; text: string; at?: number; parentToolId?: string }
  | {
      type: "tool";
      id: string;
      name: string;
      title: string;
      /** Normalised kind for rendering: read, edit, execute, search, fetch, agent, think, other. */
      kind?: string;
      input?: unknown;
      output?: string;
      status: ToolStatus;
      /** For nested tool calls inside a subagent card. */
      parentToolId?: string;
      /** Child session id when this tool spawned a subagent. */
      childSessionId?: string;
      locations?: string[];
      diff?: { path: string; oldText?: string; newText: string }[];
      /**
       * A one-line, past-tense label for this call and the calls it ran with ("Read the release
       * fields"), from the agent's own CLI (Claude Code's tool use summaries) or a helper model.
       * Every call one label covers carries it.
       */
      summary?: string;
      /**
       * A cloud relay call's identity across reads (its position can change): what it asks, the words
       * of the reply it came in, and how many identical ones came before it.
       */
      relayKey?: string;
      at?: number;
    }
  | { type: "plan"; id: string; entries: PlanEntry[]; at?: number }
  | { type: "notice"; id: string; level: "info" | "warning" | "error"; text: string; at?: number }
  /** An agent's own sign-in (e.g. a device code). Its output is cleared once the attempt ends. */
  | { type: "signin"; id: string; attemptId: string; state: "active" | "done" | "failed" | "cancelled"; text: string; at?: number }
  | { type: "permission"; id: string; request: PermissionRequest; resolution?: string; at?: number }
  | { type: "question"; id: string; request: QuestionRequest; answers?: Record<string, string>; at?: number }
  /** costUsd: this turn's estimated price; sessionCostUsd: the running total for the session so far. */
  | { type: "result"; id: string; text?: string; isError?: boolean; costUsd?: number; sessionCostUsd?: number; durationMs?: number; turns?: number; at?: number }
  /**
   * A turn's Final Message (the Focus view): everything the agent said during the turn, as one
   * message. `turn` is the id of the prompt (user item) that opened the turn; `sources` the
   * assistant items it was made from, which stay in the transcript. `by`: a helper model that passed
   * Somnio's fidelity benchmark, or the session's own agent (Somnio's final_message tool).
   * `model` and `costUsd` say what a helper model spent on it. Other views don't show it.
   */
  | { type: "final"; id: string; turn: string; text: string; sources: string[]; by: "helper" | "agent"; model?: string; costUsd?: number; at?: number };

/**
 * How a transcript is shown: "normal" folds thinking and tools, "thinking" opens thinking,
 * "verbose" opens everything, "focus" shows each finished turn as its Final Message with the
 * turn's calls folded under it (the default for nested sessions and subagents).
 */
export type TranscriptView = "normal" | "thinking" | "verbose" | "focus";

/** The session a message came from. */
export interface MessageSender {
  sessionId: string;
  agentId: string;
  title: string;
  /** "event": Somnio's own report that nested sessions finished their turns (not a message they wrote). */
  kind?: "message" | "event";
}

export interface PlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: string;
}

export interface PermissionOption {
  id: string;
  label: string;
  /** Hint for styling: allow_once, allow_always, reject_once, reject_always, other. */
  kind: string;
}

export interface PermissionRequest {
  requestId: string;
  title: string;
  /** Tool name or action kind. */
  toolName?: string;
  /** Human-readable detail: the command, the file path, the diff... */
  detail?: string;
  /** Why the agent asks (a rule or a path outside the workspace, say), when it says. */
  reason?: string;
  input?: unknown;
  options: PermissionOption[];
  /** Whether a free-text reply (for example a deny reason) is accepted. */
  allowsMessage?: boolean;
}

export interface QuestionRequest {
  requestId: string;
  title?: string;
  questions: Question[];
}

export interface Question {
  id: string;
  header?: string;
  question: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
  /** True when free text is allowed in place of (or in addition to) the options. */
  allowsText?: boolean;
}

export type UserResponse =
  | { kind: "permission"; optionId: string; message?: string }
  | { kind: "question"; answers: Record<string, string> }
  | { kind: "cancel" };

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** What Somnio can tell the person about, each with its own desktop notification and sound. */
export type NotifyEvent = "done" | "permission" | "question" | "error" | "team" | "unread";
export const NOTIFY_EVENTS: NotifyEvent[] = ["done", "permission", "question", "error", "team", "unread"];

/** A sound Somnio plays itself ("system": the OS notification's own sound; "none": silent). */
export type NotifySound = "chime" | "ping" | "soft" | "system" | "none";
export const NOTIFY_SOUNDS: NotifySound[] = ["chime", "ping", "soft", "system", "none"];

export interface NotifyChannels {
  desktop?: boolean;
  sound?: boolean;
}

export interface NotifySettings {
  /** Master mute: no desktop notification and no sound at all. */
  mute?: boolean;
  /** Only while Somnio's window is not focused (otherwise: while the session is not in view). */
  unfocusedOnly?: boolean;
  /** Which sound plays. Default "chime". */
  sound?: NotifySound;
  /** Per event; unset fields take NOTIFY_DEFAULTS. */
  events?: Partial<Record<NotifyEvent, NotifyChannels>>;
}

/** What each event does until the person changes it. */
export const NOTIFY_DEFAULTS: Record<NotifyEvent, Required<NotifyChannels>> = {
  done: { desktop: true, sound: false },
  permission: { desktop: true, sound: true },
  question: { desktop: true, sound: true },
  error: { desktop: true, sound: true },
  team: { desktop: true, sound: false },
  unread: { desktop: false, sound: false },
};

/** Whether an event shows a desktop notification and plays a sound under these settings. */
export function notifyChannels(settings: Pick<AppSettings, "notifications" | "notify"> | null | undefined, event: NotifyEvent): Required<NotifyChannels> {
  const n = settings?.notify;
  if (settings?.notifications === false || n?.mute) return { desktop: false, sound: false };
  const e = { ...NOTIFY_DEFAULTS[event], ...stripUndefined(n?.events?.[event]) };
  return { desktop: e.desktop, sound: e.sound && (n?.sound ?? "chime") !== "none" };
}

/** A saved NotifySettings with a patch applied: top-level fields replace, events merge per event and channel. */
export function mergeNotify(prev: NotifySettings | undefined, patch: NotifySettings): NotifySettings {
  const events: Partial<Record<NotifyEvent, NotifyChannels>> = { ...prev?.events };
  for (const [k, v] of Object.entries(patch.events ?? {}) as [NotifyEvent, NotifyChannels | undefined][]) {
    if (NOTIFY_EVENTS.includes(k) && v && typeof v === "object") events[k] = { ...events[k], ...stripUndefined(v) };
  }
  return { ...prev, ...patch, events };
}

function stripUndefined<T extends object>(o: T | undefined): Partial<T> {
  const r: Partial<T> = {};
  if (o) for (const [k, v] of Object.entries(o)) if (v !== undefined) (r as Record<string, unknown>)[k] = v;
  return r;
}

export interface AppSettings {
  /** Environment variables applied to every agent process. */
  env: Record<string, string>;
  defaultCwd: string;
  defaultAgentId: string;
  /** The session list's filters (sources, agents, time range, folder), kept across restarts. */
  listFilters?: Pick<SessionQuery, "origins" | "agents" | "updatedWithin" | "cwd">;
  /** The model, permission and effort last used for a new session of each agent, picked again next time. */
  lastPicks?: Record<string, { model?: string; mode?: string; effort?: string }>;
  theme: "system" | "light" | "dark";
  /** Recently used working directories. */
  recentCwds: string[];
  /** Read on-disk history of CLI/desktop/IDE sessions. */
  scanHistory: boolean;
  /** Unused: subagents open from their session's own button. Kept so older settings files still load. */
  showSubagents: boolean;
  /** Show every session in the sidebar, not only Somnio's own (desktop app, CLI, IDE, cloud, automated runs). */
  showAll?: boolean;
  /** Legacy master switch: false mutes every notification and sound (as `notify.mute`). Default on. */
  notifications?: boolean;
  /** Desktop notifications and sounds, per event. */
  notify?: NotifySettings;
  /** Last app used to open a folder or file (an Opener id or a command). */
  opener?: string;
  /** Desktop: global shortcut (Electron accelerator) that opens quick entry; "" turns it off. Default CommandOrControl+Shift+Space. */
  quickEntry?: string;
  /** Desktop: closing the window keeps Somnio running in the tray. Default on. */
  closeToTray?: boolean;
  /** Desktop: minimizing the window hides it to the tray (Windows and Linux). Default on. */
  minimizeToTray?: boolean;
  /**
   * "somnio" (default): every CLI runs from its own home inside Somnio's data folder, so Somnio
   * keeps a profile apart from the user's terminal setup. "shared": CLIs use their usual homes.
   */
  profile?: "somnio" | "shared";
  /** Speech-to-text engine for the microphone: "auto" (default), openai, groq, gemini, openrouter, whisper, or a command given a WAV path. */
  dictation?: string;
  /** Names and terms dictation should spell right (comma separated), on top of Somnio's own list of vendor and model names. */
  dictationWords?: string;
  /** Small cheap models Somnio calls for its own features (titles, task tags). Off by default. */
  helpers?: HelperSettings;
  /** Passive Memory: Somnio distills what sessions learn and hands it to later sessions in the same folder. Off by default. */
  memory?: MemorySettings;
  /**
   * One-line labels for tool calls in the transcript (default on): Claude Code's own summaries
   * (CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES), and for other agents a helper model while helper
   * models are on (the user's plan first: Claude Haiku, Codex Luna; then a cheap OpenRouter model).
   */
  toolSummaries?: boolean;
  /** How much of each turn the transcript opens: "normal" (default) folds thinking and tools, "thinking" opens thinking, "verbose" opens everything. */
  transcriptView?: "normal" | "thinking" | "verbose";
  /** Coding view (default on): diff counts, inline diffs, the changes pane and branch/worktree controls. Off hides them, on top of any transcript view. */
  codingView?: boolean;
  /** CSS font-family for the interface and transcript; empty keeps the system font. */
  fontUi?: string;
  /** CSS font-family for code, diffs and terminals; empty keeps the system monospace font. */
  fontMono?: string;
  /** Transcript text size in px (default 14). */
  textSize?: number;
  /** Transcript column width in px (default 780); 0 fills the window. */
  transcriptWidth?: number;
  /** Review before ready: reviewers, their seats and rounds. */
  review?: ReviewSettings;
  /** Swarm: cheap models in parallel, a bigger one digests. */
  swarm?: SwarmSettings;
  /** A council of the strongest models that judges plans, adjudicates review deadlocks and reviews releases. Off by default. */
  council?: CouncilSettings;
  /** Where reviewer and council seats run, and how much local work Somnio starts on this machine. */
  disk?: DiskSettings;
  /** Show list prices in model pickers: chat models (session pickers) and media models (Art). Both off by default. */
  prices?: { chat?: boolean; media?: boolean };
  /** Model picker sorting, default visibility and custom lists. */
  models?: ModelPickerSettings;
  /** The New page: greeting name and news headlines. */
  home?: HomeSettings;
  /** "somnio" (default): sessions run with Somnio's own system prompt (built from Harness sections); "native": each CLI's own. */
  systemPrompt?: "somnio" | "native";
  /** Somnio's own GitHub access, the same for every agent: rules per repository and what local sessions get. */
  github?: GithubSettings;
}

// ---------------------------------------------------------------------------
// Home (the New page)
// ---------------------------------------------------------------------------

/** News topics the New page can show, from Google News' keyless RSS feeds. */
export type NewsTopic = "top" | "world" | "nation" | "business" | "technology" | "science" | "health" | "sports" | "entertainment";
export const NEWS_TOPICS: readonly NewsTopic[] = ["top", "world", "nation", "business", "technology", "science", "health", "sports", "entertainment"];
export const DEFAULT_NEWS_TOPICS: readonly NewsTopic[] = ["top", "technology"];

export interface HomeSettings {
  /** Name the greeting uses; empty falls back to the Claude account's name, if any. */
  name?: string;
  /** Topics shown; [] shows no news. Default DEFAULT_NEWS_TOPICS. */
  news?: NewsTopic[];
  /** Google News edition as "COUNTRY:lang" (e.g. "US:en", "BR:pt-419"); default "US:en". */
  edition?: string;
}

export interface NewsItem {
  title: string;
  source?: string;
  url: string;
  topic: NewsTopic;
  /** ms since epoch. */
  at?: number;
}

export interface HomeInfo {
  /** Greeting name: the setting, else the Claude account's first name. */
  name?: string;
  news: NewsItem[];
  /** When the news was fetched (ms), 0 when none yet. */
  fetchedAt: number;
}

// ---------------------------------------------------------------------------
// Council
// ---------------------------------------------------------------------------

/**
 * What a council is asked to do. plan: judge a plan before work starts. hillclimb: score the work,
 * send the top fixes back, repeat until the score plateaus. ui: improve an interface. tension:
 * adjudicate when reviews keep failing. release: go / no-go before a release. decision: an
 * architecture or design fork. debug: root cause of a failure. custom: the prompt given.
 */
export type CouncilUse = "plan" | "hillclimb" | "ui" | "tension" | "release" | "decision" | "debug" | "custom";
export const COUNCIL_USES: readonly CouncilUse[] = ["plan", "hillclimb", "ui", "tension", "release", "decision", "debug", "custom"];

/** One member (or the chair) of a council: an agent profile and, optionally, its model, effort and mode. */
export type CouncilSeat = SeatChoice;

export interface CouncilUseSettings {
  /** The use can run at all (from the panel or automatically). Default on. */
  enabled?: boolean;
  /** Run without being asked when its trigger fires (plan: a plan waits for approval; tension: reviews deadlock). */
  auto?: boolean;
  /** 1: independent opinions; 2: plus anonymous peer review; 3: plus the chair's synthesis. Default: the council's. */
  passes?: number;
  /** Replaces the built-in brief for this use. */
  prompt?: string;
  /** Members for this use; empty uses the council's. */
  members?: CouncilSeat[];
  chair?: CouncilSeat;
  /** Send the outcome to the session as a message. Default on. */
  deliver?: boolean;
  /** hillclimb: most rounds (default 3). */
  rounds?: number;
  /** hillclimb: stop once the score reaches this (0-10, default 8.5). */
  target?: number;
}

/**
 * Disk safety. Reviewer and judge seats of cloud work run in the cloud (they read the pushed branch);
 * an agent with no cloud route sits out unless localSeats is on. Local seats and Somnio worktrees run
 * a few at a time, and no new local checkout (a worktree or a cloud session's checkout) is made while
 * the disk is nearly full.
 */
export interface DiskSettings {
  /** Seats of cloud work may run on this machine when their agent has no cloud route. Default off. */
  localSeats?: boolean;
  /** Most local seats working at once; more wait for a slot. Default 3. */
  maxLocalSeats?: number;
  /** Most sessions running in Somnio worktrees at once; more are refused. Default 6. */
  maxWorktrees?: number;
  /** Free space (GB) below which new local checkouts are refused. Default 10; 0 turns the guard off. */
  minFreeGb?: number;
}

export const DISK_DEFAULTS = { maxLocalSeats: 3, maxWorktrees: 6, minFreeGb: 10 } as const;

export interface CouncilSettings {
  enabled?: boolean;
  /** Members; empty picks the strongest available model of each vendor by the Artificial Analysis ranking. */
  members?: CouncilSeat[];
  /** Writes the synthesis; default the strongest member. */
  chair?: CouncilSeat;
  /** Default passes (1-3, default 3). */
  passes?: number;
  /** Peer review sees answers as "Response A, B, C", not by model. Default on. */
  anonymize?: boolean;
  /** Consecutive failing reviews that call a tension council (default 3). */
  tensionAfter?: number;
  uses?: Partial<Record<CouncilUse, CouncilUseSettings>>;
}

/** council: three or more vendors deliberate; judges: one or two judges score against a rubric. */
export type CouncilMode = "council" | "judges";
export type CouncilVerdict = "PASS" | "NEEDS_IMPROVEMENT" | "FAIL";

export interface CouncilEntry {
  seat: CouncilSeat;
  /** "Response A"... in anonymous peer review. */
  label: string;
  sessionId?: string;
  status: "running" | "done" | "error" | "stopped";
  text?: string;
  verdict?: CouncilVerdict;
  /** 0-10. */
  score?: number;
  error?: string;
  /** The seat never started (signed out, asked for a sign-in, timed out starting): it sits out. */
  dropped?: boolean;
}

export interface CouncilPass {
  /** opinions (pass 1), review (pass 2, anonymous peer review or a second look), synthesis (pass 3, the chair). */
  kind: "opinions" | "review" | "synthesis";
  entries: CouncilEntry[];
}

export interface CouncilRound {
  passes: CouncilPass[];
  verdict?: CouncilVerdict;
  score?: number;
  summary?: string;
}

export interface CouncilRun {
  id: string;
  use: CouncilUse;
  mode: CouncilMode;
  /** The session it judges, if any. */
  sessionId?: string;
  cwd: string;
  /** What the council was shown (shortened). */
  subject: string;
  trigger: "manual" | "auto";
  status: "running" | "done" | "error" | "stopped";
  createdAt: number;
  updatedAt: number;
  /** Hill climbing runs several rounds; every other use runs one. */
  rounds: CouncilRound[];
  verdict?: CouncilVerdict;
  score?: number;
  /** The outcome: the chair's synthesis, or the combined verdicts. */
  summary?: string;
  /** The strongest disagreement, kept word for word. */
  dissent?: string;
  error?: string;
}

/**
 * A model that can sit on the council: one row of an available agent's live model list (the same
 * list its model picker shows), scored by the Artificial Analysis Intelligence Index. Best first.
 */
export interface CouncilModel {
  /** Agent profile id that runs it. */
  agentId: string;
  /** The id that CLI takes; empty leaves the CLI's own default. */
  model?: string;
  label: string;
  /** Artificial Analysis Intelligence Index (estimated from an older release of the same line when not ranked yet). */
  score?: number;
  /** Set when the agent's model discovery failed and the row is Somnio's built-in default. */
  fallback?: boolean;
}

/** Who would sit on a council right now. */
export interface CouncilLineup {
  mode: CouncilMode;
  members: (CouncilSeat & { label: string; score?: number })[];
  chair?: CouncilSeat & { label: string };
  /** Vendors available on this machine. */
  vendors: string[];
  /** The models the lineup was picked from (see `council.models`). */
  models?: CouncilModel[];
}

export interface CouncilStartParams {
  use: CouncilUse;
  sessionId?: string;
  cwd?: string;
  /** What to judge; empty takes it from the session (its plan, last answer, review findings). */
  subject?: string;
  passes?: number;
  members?: CouncilSeat[];
  chair?: CouncilSeat;
}


export interface HelperSettings {
  enabled?: boolean;
  /** Fast LLM: "auto" (default), "openrouter:<id>" or a bare "vendor/model" id, "gemini:<model>", "claude:<model>", "codex:<model>". */
  llm?: string;
  /** Classifier: "auto" (default), "gemini" (Decisions API), "jev" (TypeSafe), "llm". */
  classifier?: string;
  /** Title new sessions with the fast LLM. Default on while helpers are on. */
  titles?: boolean;
  /** Tag new sessions with the kind of work they ask for. Default on while helpers are on. */
  topics?: boolean;
  /** Each helper automation's switch, by id (see HELPER_AUTOMATIONS); unset uses its default. */
  automations?: Partial<Record<HelperAutomationId, boolean>>;
  /** A model of its own for an automation, by id, in the `llm` format; unset or "auto" uses the fast LLM. */
  models?: Partial<Record<HelperAutomationId, string>>;
  /** A prompt of your own for an automation, by id, in place of the vendor's. */
  prompts?: Partial<Record<HelperAutomationId, string>>;
  /** Session titles in Claude Code's style (a short noun phrase, default) or Codex's (starts with a verb). */
  titleStyle?: "claude" | "codex";
  /** Run automations on the session's own vendor plan first (Claude Code's Haiku, Codex's Luna) when "auto". Default on. */
  preferPlan?: boolean;
  /** Under "auto", try the free OpenRouter models that passed each task first (needs OPENROUTER_API_KEY). Default on. */
  free?: boolean;
}

export interface MemorySettings {
  enabled?: boolean;
  /** Model that distills finished turns into memories: "auto" (default), "openrouter:<id>", "claude:<model>", "codex:<model>", "gemini:<model>". */
  distill?: string;
  /** Under "auto", distill on the free OpenRouter models that passed the benchmark first (needs OPENROUTER_API_KEY). Default on. */
  free?: boolean;
  /** Model that consolidates a folder's memories into durable facts: "auto" (default) or a route like distill. */
  consolidate?: string;
  /** Add relevant memories to the first prompt a session's agent receives. Default on. */
  inject?: boolean;
  /** Most tokens of memories one injection adds (default 700). */
  injectTokens?: number;
  /** Most dollars a week paid (OpenRouter, Gemini) models may spend on memory; past it "auto" uses local models. Default 1. */
  weeklyBudgetUsd?: number;
  /** Consolidate a folder once this many new memories wait (default 15). */
  consolidateEvery?: number;
  /** Folders (and their subfolders) whose sessions are never captured. */
  exclude?: string[];
}

export type MemoryKind = "decision" | "fact" | "preference" | "procedure" | "incident" | "context";

export interface MemoryRecord {
  id: string;
  /** Folder the memory belongs to (the session's working directory). */
  project: string;
  /** "observation": distilled from one stretch of a session; "fact": consolidated from observations. */
  level: "observation" | "fact";
  kind: MemoryKind;
  title: string;
  claim: string;
  why?: string;
  howToApply?: string;
  facts?: string[];
  files?: string[];
  /** 0..1 */
  confidence: number;
  status: "active" | "superseded" | "retracted";
  createdAt: number;
  updatedAt: number;
  /** Session and agent an observation came from. */
  sessionId?: string;
  agentId?: string;
  /** Observation ids a fact was built from. */
  sources?: string[];
  supersededBy?: string;
  /** When consolidation last took this observation in. */
  consolidatedAt?: number;
  /** Engine that wrote it ("openrouter:z-ai/glm-5.3-flash", "import:memctl", "agent"). */
  engine?: string;
  reason?: string;
}

export interface MemoryStatus {
  enabled: boolean;
  /** Routes distillation and consolidation would use now, in the order tried. */
  distill: string[];
  consolidate: string[];
  observations: number;
  facts: number;
  /** Sessions with turns waiting to be distilled. */
  pending: number;
  /** Paid model spend over the last 7 days, USD. */
  weekCostUsd: number;
  /** Model calls over the last 7 days. */
  weekCalls: number;
  /** Average distillation latency over the last 7 days, ms. */
  avgDistillMs?: number;
  busy: boolean;
  lastError?: { at: number; text: string };
}

export interface MemoryHit {
  record: MemoryRecord;
  score: number;
}

/** What the helper models would use on this machine right now. */
export interface HelperStatus {
  enabled: boolean;
  /** Fast LLM routes in the order they're tried, e.g. "openrouter:deepseek/deepseek-v4.1-flash". */
  llm: string[];
  classifier: string | null;
  /** Automations whose last run failed on every route, with the last error; cleared when one next succeeds. */
  failed?: Partial<Record<HelperAutomationId, string>>;
}

/** One changed path in a git repository. index/worktree: porcelain status letters ("." unchanged, "?" untracked). */
export interface GitFile {
  /** Relative to the repository root. */
  path: string;
  /** Former path of a rename or copy. */
  orig?: string;
  index: string;
  worktree: string;
  conflict?: boolean;
  /** Lines added and removed, staged and unstaged together (an untracked text file counts all its lines as added; absent for binary and large untracked files). */
  add?: number;
  del?: number;
}

export interface GitStatus {
  root: string;
  branch?: string;
  detached?: boolean;
  head?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  files: GitFile[];
}

/** One checkout of a repository: the main one or a worktree. */
export interface GitWorktree {
  path: string;
  branch?: string;
  head?: string;
  detached?: boolean;
  bare?: boolean;
}

export interface GitBranches {
  root: string;
  /** The branch checked out where the request came from (none when detached). */
  current?: string;
  /** Local branches, most recently committed first. */
  branches: string[];
  worktrees: GitWorktree[];
}

export interface GitCheck {
  name: string;
  state: "pass" | "fail" | "pending" | "skip";
  url?: string;
}

/** The current branch's pull request, read through the user's own `gh` CLI. */
export interface GitPullRequest {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  draft?: boolean;
  /** approved, changes_requested, review_required. */
  review?: string;
  /** Auto-merge is on: it merges by itself once its requirements are met. */
  autoMerge?: boolean;
  /** Its head branch. */
  branch?: string;
  /** When it was opened (epoch ms). */
  createdAt?: number;
  checks: GitCheck[];
  summary: "pass" | "fail" | "pending" | "none";
}

/** A prompt Somnio sends to a new session on a schedule. */
export interface ScheduledTask {
  id: string;
  name?: string;
  enabled: boolean;
  /** Cron expression (5 or 6 fields, or @hourly/@daily/@weekly), in the machine's local time. */
  cron: string;
  agentId: string;
  cwd: string;
  prompt: string;
  model?: string;
  mode?: string;
  effort?: string;
  /** Each run gets its own git worktree. */
  worktree?: boolean;
  createdAt: number;
  lastRun?: number;
  /** Session the last run started. */
  lastSessionId?: string;
  lastError?: string;
  /** Next time it fires (computed; absent while disabled or when the expression never fires). */
  nextRun?: number;
}

/** A shell running in a pseudo-terminal on the server's machine. */
export interface TerminalInfo {
  id: string;
  /** The session the terminal belongs to (it opens in that session's folder and environment). */
  owner?: string;
  cwd: string;
  shell: string;
  pid: number;
}

/** An app that can open a path on the server's machine. */
export interface Opener {
  /** "files", "terminal", or the editor's launcher command. */
  id: string;
  name: string;
}

export interface ServerInfo {
  version: string;
  platform: string;
  home: string;
  dataDir: string;
  pid: number;
  /** Generated once per data folder: identifies the backend whatever URL serves it. */
  instanceId: string;
}

// ---------------------------------------------------------------------------
// RPC
// ---------------------------------------------------------------------------

export interface CreateSessionParams {
  agentId: string;
  cwd: string;
  model?: string;
  mode?: string;
  effort?: string;
  env?: Record<string, string>;
  /** Optional first message, sent as soon as the session is ready. */
  prompt?: string;
  images?: ImageAttachment[];
  title?: string;
  /** Start it as a nested session of this Somnio session (any vendor under any vendor). */
  nestedUnder?: string;
  /** Run it in a new git worktree (own branch) of the repository holding cwd. */
  worktree?: boolean;
  /** The scheduled task starting it. */
  task?: string;
  /**
   * Run it on the vendor's cloud (see cloudKind), on a GitHub repository (owner/name; Somnio keeps a
   * checkout the CLI starts from, and cwd is ignored); env names the cloud environment or project.
   */
  /** session: an existing cloud session to follow instead of starting one (a claude.ai/code link or its id). */
  /** branch: an existing branch (a pull request's head) to start on and push to, instead of a new one. */
  cloud?: { repo?: string; env?: string; session?: string; branch?: string };
  /** Start it as a Team (see SessionSummary.team): top-level only, and only when it starts. */
  team?: boolean;
}

/** What a Team's new threads run with, unless the lead or the person picks otherwise. */
export interface TeamThreadDefaults {
  agentId?: string;
  model?: string;
  effort?: string;
  mode?: string;
  /** Run new threads on the vendor's cloud (agents with a cloud mode), on the Team's first repository. */
  cloud?: boolean;
}

/** The model (and effort) a Team runs one agent with when a session of that agent names none. */
export interface TeamAgentModel {
  model?: string;
  effort?: string;
}

/**
 * The model, effort and mode a Team session of `agentId` starts with: what is given, else the Team's
 * model for that agent (TeamConfig.models), else the thread defaults when they belong to that agent
 * (no default agent, or this one; `same` overrides that check where agent ids resolve by alias).
 * Shared by the server (start_session, Team pane threads) and the New thread composer, which shows it.
 */
export function teamSessionPick(config: Pick<TeamConfig, "threads" | "models"> | undefined, agentId: string | undefined, given: { model?: string; effort?: string; mode?: string } = {}, same?: boolean): { model?: string; effort?: string; mode?: string } {
  const d = config?.threads ?? {};
  const own = agentId ? config?.models?.[agentId] : undefined;
  const def = !!config && (same ?? (!d.agentId || d.agentId === agentId));
  return {
    model: given.model || own?.model || (def ? d.model : undefined),
    effort: given.effort || own?.effort || (def ? d.effort : undefined),
    mode: given.mode || (def ? d.mode : undefined),
  };
}

/**
 * A Team's standing context, shared by its lead and every thread (Somnio's take on a Claude
 * project): instructions, added context, thread defaults, environment. Memory and output files
 * live beside it on disk (<dataDir>/teams/<id>/memory, /outputs).
 */
export interface TeamConfig {
  /** The lead session's id. */
  id: string;
  name: string;
  /** Standing rules every thread and the lead start with. */
  instructions: string;
  /** Folders and files the person added for the Team to read. */
  context: string[];
  threads: TeamThreadDefaults;
  /**
   * Per agent (by agent id): the model and effort its sessions in this Team start with when none is
   * named (threads, reviewers, council seats). An agent left out runs with its CLI's own default;
   * absent when none is set.
   */
  models?: Record<string, TeamAgentModel>;
  /** Environment variables every session of the Team gets (a session's own win). */
  env: Record<string, string>;
  /** GitHub repositories (owner/name) cloud threads work on, first one by default. */
  repos: string[];
  /** The cloud environment or project cloud threads start in. */
  cloudEnv?: string;
  /**
   * An absolute folder holding the Team's memory instead of <dataDir>/teams/<id>/memory, such as the
   * team/ folder of a workspace repository's checkout, so the notes are versioned with it.
   */
  memoryDir?: string;
  /**
   * This Team's own Team prompts (see TeamPromptId), in place of the ones Harness keeps for every
   * Team. Absent ones follow Harness, so several Teams in one repository can each brief differently.
   */
  prompts?: Partial<Record<TeamPromptId, string>>;
  createdAt: number;
  updatedAt: number;
}

/**
 * One Team as a list shows it (team.list): several Teams can work in the same repository at once,
 * each with its own lead, threads, memory, prompts and settings.
 */
export interface TeamSummary {
  /** The Team's id (its lead session's id). */
  id: string;
  /** Its own name, or "" to go by the lead's title. */
  name: string;
  leadTitle: string;
  agentId: string;
  /** Where the lead works: a folder, or a GitHub repository for a cloud lead. */
  cwd: string;
  cloudRepo?: string;
  /** The lead's git checkout root, when it works in one (what Teams of "the same repository" share locally). */
  root?: string;
  /** GitHub repositories (owner/name) the Team is for: the lead's cloud repository, then the Team's own. */
  repos: string[];
  status: SessionStatus;
  archived?: boolean;
  /** Its threads that are not marked resolved. */
  threads: number;
  updatedAt: number;
}

export type TeamArea = "memory" | "outputs";

/**
 * Move a session to a new place, keeping its id (so its nesting, subagents and Team links stay) and
 * its transcript: the session named and every session nested under it (and their subagents).
 * cwd: a new folder for its local sessions working in the session's folder or inside it (the same
 * relative place under the new one). repo: the GitHub repository (owner/name) its Team's cloud
 * threads start on from now on. memoryDir: a folder to keep its Team's memory in (files are copied,
 * never overwritten; the old folder is left as it was). dryRun: only say what would happen.
 */
export interface MigrateParams {
  id: string;
  cwd?: string;
  repo?: string;
  memoryDir?: string;
  dryRun?: boolean;
}

/**
 * One session's part of a migration. history: "copied" (its CLI keeps transcripts by folder, and
 * Somnio copied them to the new folder's place, leaving the old ones), "resumes" (its CLI finds the
 * conversation by id from any folder), "none" (moved; it has no conversation yet), "stays" (not
 * moved; reason says why).
 */
export interface MigrateStep {
  id: string;
  title: string;
  agentId: string;
  from: string;
  to?: string;
  history: "copied" | "resumes" | "none" | "stays";
  reason?: string;
}

export interface MigrateResult {
  applied: boolean;
  sessions: MigrateStep[];
  /** The Team memory move: files copied, and the ones left out because the new folder already has them. */
  memory?: { team: string; from: string; to: string; copied: string[]; skipped: string[] };
  /** The Team's repositories, the new one first. */
  repos?: { team: string; from: string[]; to: string[] };
}

/**
 * The texts a Team member starts with (see packages/server/src/team-prompts.ts): the lead's brief,
 * a thread's, the part both get (memory, output, the person's context and instructions) and the
 * cloud relay paragraph. Defaults ship with Somnio; an edit is stored and wins over later defaults.
 */
export type TeamPromptId = "lead" | "thread" | "shared" | "relay";
export const TEAM_PROMPT_IDS: readonly TeamPromptId[] = ["lead", "thread", "shared", "relay"];
/**
 * Variables a Team prompt can use. {{tool:x}} names Somnio's tool x as the CLI shows it; {{if:cloud}},
 * {{if:local}} and {{if:passiveMemory}} are empty unless true. A line with an empty variable is
 * dropped, and so is a [[...]] part (which may span lines) holding one.
 */
export const TEAM_PROMPT_VARS = ["name", "lead", "defaults", "relay", "index", "memoryDir", "outputsDir", "context", "instructions", "memoryIndex", "sessionLink", "models"] as const;

export interface TeamPromptView {
  id: TeamPromptId;
  /** The text in effect: the edit, or the default. */
  text: string;
  /** What Somnio ships now. */
  default: string;
  edited: boolean;
  /** Edited, and the default changed since the edit was saved: the edit stays in effect. */
  stale: boolean;
}

export interface TeamFile {
  /** Relative to the area's folder, "/" separated. */
  path: string;
  size: number;
  mtime: number;
}

export interface TeamView {
  config: TeamConfig;
  /** Absolute folders of the Team's memory and output files. */
  dirs: Record<TeamArea, string>;
  memory: TeamFile[];
  outputs: TeamFile[];
}

/**
 * Where a Team's thread stands, as the Team pane groups them (a Claude project's Overview):
 * its pull request awaits review, it waits on the person (or failed), it is working, its pull
 * request is landing by itself, it finished with nothing pending, or it is resolved.
 */
export type TeamThreadState = "review" | "waiting" | "working" | "landing" | "idle" | "resolved";
export const TEAM_THREAD_STATES: TeamThreadState[] = ["review", "waiting", "working", "landing", "idle", "resolved"];
/** A thread with no activity for this long counts as resolved. */
export const TEAM_RESOLVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A thread's state from its session and its pull request (when it has one). Marked resolved wins;
 * then what needs the person or is still running; then the pull request: merged or closed is
 * resolved, auto-merge with nothing failing or asked for is landing, open awaits review; then a
 * week of silence.
 */
export function teamThreadState(s: SessionSummary, pr?: GitPullRequest | null, now = Date.now()): TeamThreadState {
  if (s.archived) return "resolved";
  if (s.status === "awaiting" || s.status === "error" || s.turnState?.state === "blocked" || s.turnState?.state === "failed") return "waiting";
  if (s.status === "running" || s.status === "starting") return "working";
  if (pr) {
    if (pr.state !== "open") return "resolved";
    if (pr.autoMerge && !pr.draft && pr.summary !== "fail" && pr.review !== "changes_requested" && pr.review !== "review_required") return "landing";
    return "review";
  }
  if (now - s.updatedAt > TEAM_RESOLVE_AFTER_MS) return "resolved";
  return "idle";
}

/**
 * A title that is only an identifier (a Somnio session id, a vendor session id, a UUID), whole or
 * cut short: ids are internal and never stand in for a session's name.
 */
export function idLikeTitle(title: string | undefined): boolean {
  const raw = (title ?? "").trim();
  const t = raw.replace(/(…|\.{3})$/, "");
  if (!t) return true;
  if (!/^(s_[a-z0-9]{4,}|(session|cse|sess|thread|task)_[a-z0-9_-]{6,}|[0-9a-f]{8}(-[0-9a-f]{4}){0,3}(-[0-9a-f]{0,12})?)$/i.test(t)) return false;
  // A plain word after the prefix ("session_store") is a name; digits, or an id cut short, are not.
  return /\d/.test(t) || (t !== raw && /^s_/i.test(t));
}

/**
 * Where a thread's pull request is looked up: its cloud branch, or the checkout it works in. A
 * checkout answers with the pull request of whatever branch it is on, so the thread takes it only
 * when it is on `branch` (the thread's own worktree branch) and was opened no earlier than `since`.
 */
export type TeamPrTarget = { repo: string; branch: string } | { cwd: string; branch?: string; since: number };

/**
 * The pull request lookups for a Team's threads, by thread id. A cloud thread owns its branch. A
 * local thread with its own worktree owns that worktree's branch. Any other local thread is looked
 * up only when no other open thread works in its folder (a shared checkout's pull request belongs
 * to no single thread), and then owns only a pull request opened after it started: the checkout's
 * branch may carry one from before the thread existed. Threads marked resolved are left out.
 * `others`: open threads of other Teams. Several Teams can work in one repository, so a checkout
 * another Team's thread also works in is shared too. `sameCheckout` tells whether two folders are in
 * one checkout (the server compares their checkout roots; by default, the same folder).
 */
export function teamPrTargets(threads: SessionSummary[], others: SessionSummary[] = [], sameCheckout: (a: string, b: string) => boolean = sameFolder): Record<string, TeamPrTarget> {
  const out: Record<string, TeamPrTarget> = {};
  const open = threads.filter((t) => !t.archived);
  const all = [...open, ...others.filter((o) => !o.archived && !open.some((t) => t.id === o.id))];
  for (const t of open) {
    if (t.cloud) {
      if (t.cloud.repo && t.cloud.branch) out[t.id] = { repo: t.cloud.repo, branch: t.cloud.branch };
    } else if (!t.cwd) {
      continue;
    } else if (t.worktree) {
      out[t.id] = { cwd: t.cwd, branch: t.worktree.branch, since: t.createdAt };
    } else if (!all.some((o) => o.id !== t.id && !o.cloud && !!o.cwd && sameCheckout(o.cwd, t.cwd))) {
      out[t.id] = { cwd: t.cwd, since: t.createdAt };
    }
  }
  return out;
}

/** Whether the pull request a lookup answered with is the thread's own (see TeamPrTarget). Unknown counts as not. */
export function teamPrOwned(target: TeamPrTarget, pr: GitPullRequest): boolean {
  if (!("cwd" in target)) return true;
  if (target.branch && pr.branch !== target.branch) return false;
  return pr.createdAt !== undefined && pr.createdAt >= target.since;
}

/** prompts: only the prompts named change (merged into the Team's own); null or "" goes back to Harness's. */
export type TeamPatch = Partial<Omit<TeamConfig, "id" | "createdAt" | "updatedAt" | "prompts">> & { prompts?: Partial<Record<TeamPromptId, string | null>> };

/** A pull request or issue a transcript names (owner/name#number), as Somnio's GitHub sign-in reads it. */
export interface GithubRef {
  ref: string;
  title: string;
  state: "open" | "closed" | "merged" | "draft";
  pr: boolean;
}

export interface GithubRepo {
  /** owner/name */
  name: string;
  private: boolean;
  branch?: string;
  pushedAt?: number;
  description?: string;
}

/** Something a cloud session needs first, which the app can fix in a terminal (except unsupported and missing). */
export interface CloudNeed {
  kind: "github" | "signin" | "update" | "missing" | "unsupported";
  text: string;
}

/** The GitHub sign-in of the `gh` CLI on this machine, and Somnio's own GitHub account when it holds one. */
export interface GithubStatus {
  /** gh is installed. */
  installed: boolean;
  /** Signed-in account, when gh reports one. */
  login?: string;
  host?: string;
  /** The account Somnio signed in itself; every session of every agent gets its access. */
  somnio?: GithubAccount;
  /** A GitHub OAuth client is configured, so Somnio can sign in with GitHub's device flow. */
  deviceFlow?: boolean;
}

/** What a session may do in a repository through Somnio. Default "write". */
export type GithubAccess = "none" | "read" | "write";

/** A rule for the repositories it matches: "owner/name", "owner/*" or "*". The most specific match wins. */
export interface GithubRepoRule {
  repo: string;
  access?: GithubAccess;
  /** Sessions may merge pull requests. Default true. */
  merge?: boolean;
  /** Branch patterns ("main", "release/*") sessions may not push to or merge into. */
  protected?: string[];
}

export interface GithubSettings {
  rules?: GithubRepoRule[];
  /**
   * Local sessions get Somnio's GitHub access in git (github.com URLs rewritten to Somnio's git
   * gateway through per-process GIT_CONFIG_* variables) and gh (GH_TOKEN). Default on while signed in.
   */
  sessions?: boolean;
  /**
   * Hand GH_TOKEN to sessions. Default on, and only while no rule limits anything
   * (`githubUnrestricted`): gh's own calls are outside Somnio's rules.
   */
  ghToken?: boolean;
  /** OAuth app client id for the device-flow sign-in (overrides the built-in one). */
  clientId?: string;
}

/** No rule limits anything: every rule (if any) gives write access, merging and no protected branches. */
export function githubUnrestricted(rules: GithubRepoRule[] | undefined): boolean {
  return (rules ?? []).every((r) => !r || ((r.access ?? "write") === "write" && r.merge !== false && !(r.protected ?? []).some((b) => b.trim())));
}

/** Somnio's own GitHub sign-in. The token stays in Somnio's protected store. */
export interface GithubAccount {
  login: string;
  /** How it was signed in: GitHub's device flow, the gh CLI's login, or a pasted token. */
  source: "device" | "gh" | "token";
  scopes?: string[];
  /** ms since epoch. */
  at: number;
  /** Encrypted at rest with the OS keychain (desktop app); otherwise a file only this user can read. */
  encrypted: boolean;
}

/** A device-flow sign-in in progress: the person enters userCode at verificationUri. */
export interface GithubDeviceCode {
  userCode: string;
  verificationUri: string;
  /** Seconds. */
  expiresIn: number;
}

/** One GitHub action a session took through Somnio. */
export interface GithubAuditEntry {
  /** ms since epoch. */
  at: number;
  sessionId?: string;
  agentId?: string;
  /** Tool name, or "git-fetch" / "git-push". */
  action: string;
  repo?: string;
  /** PR, issue, branch or ref the action touched. */
  target?: string;
  ok: boolean;
  error?: string;
}

/** An agent listed in the public ACP registry (agentclientprotocol.com/registry). */
export interface RegistryAgent {
  id: string;
  name: string;
  description?: string;
  website?: string;
  icon?: string;
  /** Suggested launch command, when the registry offers an npx/uvx/binary distribution. */
  command?: string;
  args?: string[];
}

/** What a harness file shapes in its CLI. */
export type HarnessKind = "instructions" | "settings" | "mcp" | "skill" | "command" | "agent" | "rule" | "style";
export type HarnessScope = "user" | "project";
export type HarnessFormat = "markdown" | "json" | "toml" | "yaml" | "text";

/** A vendor harness file (or a folder of items such as skills), read and written as the CLI keeps it. */
export interface HarnessEntry {
  path: string;
  /** Agents that read this file (AGENTS.md is shared by several). */
  agentIds: string[];
  kind: HarnessKind;
  scope: HarnessScope;
  exists: boolean;
  format: HarnessFormat;
  /** File name, or the item name inside a folder. */
  name: string;
  /** For folders: the item pattern ("SKILL.md" means <name>/SKILL.md, otherwise the file extension). */
  folder?: string;
  /** For items inside a folder: the folder's path. */
  parent?: string;
}

// ---------------------------------------------------------------------------
// Library: MCP servers, skills and plugins shared by every agent
// ---------------------------------------------------------------------------

/** One MCP server in Somnio's library, added to every session of every agent while enabled. */
export interface LibraryMcp {
  /** Unique, also the server name the CLI sees ([A-Za-z0-9_-]). */
  name: string;
  enabled: boolean;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  /** For stdio; `${VAR}` is filled from the session's environment. */
  env?: Record<string, string>;
  url?: string;
  /** For http/sse; `${VAR}` is filled from the session's environment. */
  headers?: Record<string, string>;
  description?: string;
  /** Where it came from: "registry:<name>", "plugin:<id>", "import:<agent>", "manual". */
  source?: string;
}

/** A skill (a folder with SKILL.md): native for agents that load skills, offered through Somnio's MCP server to the rest. */
export interface LibrarySkill {
  name: string;
  description: string;
  /** The skill's folder. */
  path: string;
  enabled: boolean;
  /** "plugin:<id>" for a plugin's skill (it follows the plugin's toggle), else where it was added from. */
  source?: string;
}

/** A slash command (a Markdown prompt template): native in Claude, expanded by Somnio for every other agent. */
export interface LibraryCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  path: string;
  source?: string;
}

/** An installed plugin (Claude Code plugin layout). */
export interface LibraryPlugin {
  /** name@marketplace, or the name for a local one. */
  id: string;
  name: string;
  description?: string;
  version?: string;
  path: string;
  enabled: boolean;
  marketplace?: string;
  /** Where a plugin outside a marketplace came from: a folder, "import:<agent>" or "catalog:<id>". */
  source?: string;
  /** What it brings, for display. */
  skills: string[];
  commands: string[];
  agents: string[];
  mcps: string[];
  hooks: boolean;
}

export interface LibraryMarketplace {
  name: string;
  /** owner/repo, a git URL, or a local folder. */
  source: string;
  description?: string;
  plugins: MarketplacePlugin[];
  /** When the listing was last read. */
  at?: number;
  error?: string;
}

export interface MarketplacePlugin {
  name: string;
  description?: string;
  version?: string;
  category?: string;
  homepage?: string;
  /** Id of the installed copy, when installed. */
  installed?: string;
}

/** An MCP server listed in the public MCP registry, ready to add. */
export interface RegistryMcp {
  /** Registry name, e.g. io.github.owner/server. */
  id: string;
  title?: string;
  description?: string;
  version?: string;
  website?: string;
  repository?: string;
  /** The server entry it would add (variables still blank). */
  server: LibraryMcp;
  /** Variables to fill in before it works: env vars (stdio) or headers (remote). */
  inputs: { name: string; description?: string; required?: boolean; secret?: boolean; default?: string; kind: "env" | "header" }[];
}

/** Where a catalog entry comes from. */
export type CatalogSource = "anthropic" | "openai" | "google" | "registry" | "github";

/** How a catalog entry installs. */
export type CatalogInstall =
  /** A plugin from a marketplace (owner/repo); the marketplace is added first when missing. */
  | { type: "plugin"; marketplace: string; plugin: string }
  /** A whole marketplace, whose plugins then show in Plugins. */
  | { type: "marketplace"; source: string }
  | { type: "mcp"; server: LibraryMcp; inputs: RegistryMcp["inputs"] }
  /** Every skill in a repository. */
  | { type: "skills"; source: string }
  /** A repository that is one plugin: Claude or Codex layout, or a Gemini CLI extension (converted). */
  | { type: "repo"; source: string };

/** A ready-to-install entry of the Library's catalog. */
export interface CatalogItem {
  /** Stable: "<source>:<where>". */
  id: string;
  kind: "plugin" | "marketplace" | "mcp" | "skills";
  source: CatalogSource;
  /** Published by the vendor that runs the source, or by the service's own company. */
  official?: boolean;
  name: string;
  title?: string;
  description?: string;
  category?: string;
  /** owner/repo on GitHub. */
  repo?: string;
  homepage?: string;
  stars?: number;
  /** Stars gained in the last 30 days. */
  growth?: number;
  growthEstimated?: boolean;
  /** Hacker News points and comments on stories linking the repository. */
  buzz?: number;
  /** 0-100 from stars, growth and buzz. */
  score?: number;
  install: CatalogInstall;
  /** Set by the server when it is in the library already. */
  installed?: boolean;
}

export interface LibraryCatalog {
  /** When the catalog was built. */
  at: number;
  items: CatalogItem[];
  /** Set when the latest catalog could not be fetched and an older copy is shown. */
  stale?: boolean;
}

export interface Library {
  mcps: LibraryMcp[];
  skills: LibrarySkill[];
  commands: LibraryCommand[];
  plugins: LibraryPlugin[];
  marketplaces: LibraryMarketplace[];
  /** Project folders with their own on/off choices, by "<kind>:<name>" (plugins by id); a session uses the deepest folder containing its cwd. */
  projects: { path: string; overrides: Record<string, boolean> }[];
  /** Folder that holds the library's files. */
  dir: string;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

/** Art: prompting image, video and audio models directly. */
export type ArtKind = "image" | "video" | "audio";

/** Who runs an art model: a provider's API (keys from the environment) or a signed-in CLI. */
export type ArtProvider = "openrouter" | "gemini" | "openai" | "codex";

/** A setting the model takes (voice, aspect ratio, duration...), with the values it lists; any other value may be typed. */
export interface ArtOption {
  key: string;
  values: string[];
}

export interface ArtModel {
  provider: ArtProvider;
  /** The provider's model id. */
  id: string;
  label: string;
  kind: ArtKind;
  options?: ArtOption[];
  description?: string;
  /** Takes images with the prompt (edits, references, first/last video frames). */
  images?: boolean;
  /** Video frames the images can pin, in order ("first_frame", "last_frame"). */
  frames?: string[];
  /** The most images it takes, when it takes fewer than any number. */
  maxImages?: number;
  /** Short list price in the lab's own unit ("$0.04/img", "$0.05/s", "$0.99/M chars", "plan"). Only sent while Settings > prices for media models is on. */
  price?: string;
}

export interface ArtItem {
  id: string;
  kind: ArtKind;
  provider: ArtProvider;
  model: string;
  prompt: string;
  options?: Record<string, string>;
  createdAt: number;
  status: "running" | "done" | "failed";
  /** File names, served at /art/<name>. */
  files: string[];
  /** The images sent with the prompt, saved beside the results. */
  inputs?: string[];
  error?: string;
  finishedAt?: number;
  /** A provider job that outlives a restart (video). */
  job?: { url: string; started: number };
}

export interface ArtGenerateParams {
  provider: ArtProvider;
  model: string;
  kind: ArtKind;
  prompt: string;
  options?: Record<string, string>;
  images?: ImageAttachment[];
}

export interface RpcMethods {
  "server.info": { params: void; result: ServerInfo };
  "agents.list": { params: void; result: AgentProfile[] };
  "agents.save": { params: AgentProfile; result: AgentProfile[] };
  "agents.delete": { params: { id: string }; result: AgentProfile[] };
  "agents.probe": { params: { id: string }; result: AgentProbe };
  /** cwd: the folder the session works in, for CLIs whose models depend on project config. */
  "agents.models": { params: { id: string; cwd?: string; refresh?: boolean }; result: ChoiceOption[] };
  /** What a new session would run with if nothing is picked, so the UI can name it. */
  "agents.defaults": { params: { id: string; cwd?: string }; result: AgentDefaults };
  "vendorSettings.get": { params: { id: string }; result: VendorSettingsState };
  /** null removes a setting; other values must be one of its fixed values. */
  "vendorSettings.set": { params: { id: string; values: Record<string, VendorSettingValue | null> }; result: VendorSettingsState };
  "settings.get": { params: void; result: AppSettings };
  "prompt.get": { params: void; result: PromptSectionView[] };
  /** The whole list as edited; built-ins left as shipped are not stored. */
  "prompt.save": { params: { sections: PromptSection[] }; result: PromptSectionView[] };
  "prompt.preview": { params: { agentId: string; model?: string; kind?: PromptKind; role?: SeatRole; cwd?: string; sections?: PromptSection[] }; result: PromptPreview };
  /** Ask the system prompt agent for edits; nothing is saved until the editor saves. */
  "prompt.agent": { params: PromptAgentRequest; result: PromptAgentResult };
  "settings.save": { params: Partial<AppSettings>; result: AppSettings };
  "sessions.list": { params: void; result: SessionSummary[] };
  /** One page of the session list: top-level rows newest first, each with its subagents. */
  /** after: the previous page's next cursor, so rows edited meanwhile neither skip nor repeat. */
  "sessions.page": { params: SessionQuery & { after?: string; limit?: number }; result: SessionPage };
  /** Rescan history now; the list hears about changes through events. */
  "sessions.refreshHistory": { params: void; result: { changed: number; removed: number } };
  "sessions.create": { params: CreateSessionParams; result: SessionSummary };
  /** Current summaries for session ids (live, closed or history); null for one that no longer exists. For links in replies. */
  "sessions.summaries": { params: { ids: string[] }; result: (SessionSummary | null)[] };
  "sessions.open": {
    /** limit: only the newest items; older ones come from sessions.items. */
    params: { id: string; limit?: number };
    result: { summary: SessionSummary; items: TranscriptItem[]; options: SessionOptions; draft?: Draft; /** Older items exist. */ more?: boolean; /** How many leading items are waiting prompts from further back (page older items from the one after them). */ lead?: number };
  };
  /** Items older than beforeId (newest last), at most limit of them. stale: beforeId is no longer in the transcript (it was re-read); open it again. */
  "sessions.items": { params: { id: string; beforeId: string; limit?: number }; result: { items: TranscriptItem[]; more: boolean; stale?: boolean } };
  "sessions.resume": { params: { id: string; model?: string; mode?: string; env?: Record<string, string> }; result: SessionSummary };
  /** side: a side chat, nested under the source and removed when its pane closes. */
  "sessions.fork": { params: { id: string; side?: boolean }; result: SessionSummary };
  /** Move a session (and what is nested under it) to a new folder, cloud repository or Team memory folder; see MigrateParams. */
  "sessions.migrate": { params: MigrateParams; result: MigrateResult };
  /**
   * clientId makes a retried send idempotent: a second call with the same id is acknowledged, not re-run.
   * delivery applies while a turn runs (see Delivery); left out, the message goes to the CLI as it is.
   */
  "sessions.send": { params: { id: string; text: string; images?: ImageAttachment[]; clientId?: string; /** Instance id the message was queued for; another backend refuses it. */ backend?: string; delivery?: Delivery }; result: void };
  /** Change the text of a message still waiting in the queue. */
  "sessions.queue.edit": { params: { id: string; itemId: string; text: string }; result: void };
  /** Take a waiting message out of the queue; it is not sent. */
  "sessions.queue.remove": { params: { id: string; itemId: string }; result: void };
  /** Send a waiting message now: steering a running turn, or right away when idle. */
  "sessions.queue.send": { params: { id: string; itemId: string }; result: void };
  "sessions.interrupt": { params: { id: string }; result: void };
  "sessions.setModel": { params: { id: string; model: string }; result: void };
  "sessions.setMode": { params: { id: string; mode: string }; result: void };
  "sessions.setEffort": { params: { id: string; effort: string }; result: void };
  "sessions.setConfig": { params: { id: string; configId: string; value: string }; result: void };
  "sessions.setEnv": { params: { id: string; env: Record<string, string> }; result: SessionSummary };
  "sessions.respond": { params: { id: string; requestId: string; response: UserResponse }; result: void };
  /** Type into a running sign-in. Rejected unless attemptId is the active attempt. */
  "sessions.signInInput": { params: { id: string; attemptId: string; text: string }; result: void };
  "sessions.update": { params: { id: string; title?: string; pinned?: boolean; archived?: boolean; view?: TranscriptView | null }; result: SessionSummary };
  /** The person viewed the session: its reply is read (clears SessionSummary.unread). */
  "sessions.read": { params: { id: string }; result: void };
  "sessions.close": { params: { id: string }; result: void };
  "sessions.delete": { params: { id: string }; result: void };
  "sessions.logs": { params: { id: string }; result: string[] };
  /** Pull a cloud session into a local CLI session (Claude Code's --teleport), in a terminal in the session's folder. */
  "sessions.teleport": { params: { id: string; cols?: number; rows?: number }; result: TerminalInfo };
  /** The whole conversation as Markdown. */
  "sessions.export": { params: { id: string }; result: { markdown: string; name: string } };
  /** What fills the session's context window: the agent's own breakdown when it gives one, else an estimate. */
  "sessions.context": { params: { id: string }; result: ContextUsage | null };
  /** A cloud session's changes (its pushed branch on GitHub, else the files its edits name); null for a session that isn't a cloud one. */
  "sessions.cloudChanges": { params: { id: string }; result: CloudChanges | null };
  /**
   * Every subagent and teammate under the session (any vendor's), including those of its nested
   * sessions, which appear only as their groups (seats and side chats aside); each with what it did,
   * deeper ones naming the row they nest under. Bounded: at most 200 subagents (with their groups), 8 levels.
   */
  "sessions.subagents": { params: { id: string }; result: SubagentInfo[] };
  "agents.registry": { params: void; result: RegistryAgent[] };
  "library.get": { params: void; result: Library };
  /** Add or replace (by name; rename passes the old name as `previous`). */
  "library.saveMcp": { params: { server: LibraryMcp; previous?: string }; result: Library };
  "library.deleteMcp": { params: { name: string }; result: Library };
  /** Search the public MCP registry. */
  "library.searchRegistry": { params: { query: string; cursor?: string }; result: { servers: RegistryMcp[]; next?: string } };
  /** Copy a skill folder (or every skill under a folder or git repository) into the library. */
  "library.addSkills": { params: { source: string }; result: Library };
  /** Turn a skill, plugin or MCP server on or off for every agent. */
  "library.toggle": { params: { kind: "mcp" | "skill" | "plugin"; name: string; enabled: boolean }; result: Library };
  "library.deleteSkill": { params: { name: string }; result: Library };
  "library.addMarketplace": { params: { source: string }; result: Library };
  "library.refreshMarketplace": { params: { name: string }; result: Library };
  "library.deleteMarketplace": { params: { name: string }; result: Library };
  "library.installPlugin": { params: { marketplace: string; name: string }; result: Library };
  /** Copy a plugin folder from disk. */
  "library.addPlugin": { params: { source: string }; result: Library };
  "library.deletePlugin": { params: { id: string }; result: Library };
  /** Turn an item on or off in one project folder (null follows the item's own switch again). */
  "library.setProjectOverride": { params: { project: string; kind: "mcp" | "skill" | "plugin"; name: string; enabled: boolean | null }; result: Library };
  /** Add a project folder to the library's list (keep) or forget it and its choices. */
  /** A README for a detail page: a GitHub repository's (owner/repo), or the README.md / SKILL.md in a library folder. */
  "library.readme": { params: { repo?: string; path?: string }; result: { text: string; from: string } | null };
  "library.setProject": { params: { project: string; keep: boolean }; result: Library };
  /** The catalog of ready-to-install plugins, MCP servers and skills (refresh: fetch the latest now). */
  "library.catalog": { params: { refresh?: boolean }; result: LibraryCatalog };
  /** Install a plugin, marketplace or skills entry of the catalog (MCP entries are saved through library.saveMcp). */
  "library.installCatalog": { params: { id: string }; result: Library };
  "harness.list": { params: { cwd?: string }; result: HarnessEntry[] };
  "harness.read": { params: { path: string; cwd?: string }; result: { content: string; exists: boolean; /** Pass back on write/delete to refuse when the file changed meanwhile. */ rev: string } };
  "harness.write": { params: { path: string; content: string; cwd?: string; /** The revision the edit was based on ("absent" for a new file). */ rev: string }; result: { rev: string } };
  /** Create an item in a folder entry (a skill, command, agent or rule) from the CLI's template. */
  "harness.create": { params: { folder: string; name: string; cwd?: string }; result: { path: string } };
  "harness.delete": { params: { path: string; cwd?: string; rev: string }; result: void };
  "fs.list": { params: { path: string }; result: { path: string; parent: string | null; entries: DirEntry[] } };
  /** Paths under a folder (relative, folders end with "/") ranked against a query, for @-mentions. */
  /** null when the folder is not inside a git repository. */
  "git.status": { params: { cwd: string }; result: GitStatus | null };
  "git.diff": { params: { cwd: string; path: string; staged?: boolean }; result: { patch: string; truncated?: boolean } };
  "git.branches": { params: { cwd: string }; result: GitBranches | null };
  "git.switch": { params: { cwd: string; branch: string }; result: void };
  "git.stage": { params: { cwd: string; paths: string[]; staged: boolean }; result: void };
  "git.discard": { params: { cwd: string; paths: string[] }; result: void };
  /** all: stage everything first. */
  "git.commit": { params: { cwd: string; message: string; all?: boolean; amend?: boolean }; result: { head: string } };
  "git.push": { params: { cwd: string }; result: void };
  "git.pull": { params: { cwd: string }; result: void };
  /** null when gh is missing or can't read the repo; pr null when the branch has none. */
  "git.pr": { params: { cwd: string }; result: { pr: GitPullRequest | null } | null };
  /** Push if needed, then `gh pr create --fill`. */
  /** sessionId: with helper models and pull request texts on, the title and description come from that session. */
  "git.createPr": { params: { cwd: string; draft?: boolean; sessionId?: string }; result: { url: string } };
  /** Speech to text for the composer's microphone (16 kHz mono WAV, base64). */
  "helpers.status": { params: void; result: HelperStatus };
  /** The New page's greeting name and headlines (fetched at most about twice a day). */
  "home.get": { params: void; result: HomeInfo };
  "memory.status": { params: void; result: MemoryStatus };
  /** Search memories; empty query lists the newest. cwd narrows to a folder (and its parents and children). */
  "memory.search": { params: { query?: string; cwd?: string; limit?: number; includeRetired?: boolean }; result: MemoryHit[] };
  "memory.forget": { params: { id: string; reason?: string }; result: void };
  /** Consolidate now: one folder, or every folder with waiting memories. */
  "memory.consolidate": { params: { cwd?: string }; result: { folders: number; added: number; updated: number; retired: number } };
  /** Import notes from a memctl store (default ~/.memctl). */
  "memory.import": { params: { path?: string }; result: { imported: number; skipped: number } };
  /** One short completion from the helper fast LLM: `task` is the instruction, `input` the text it applies to. */
  "helpers.ask": { params: { task: string; input: string; maxTokens?: number }; result: { text: string; engine: string } };
  /** Pick one option (id -> description) for `input` with the helper classifier. */
  /** A commit message for the folder's changes, from the diff and (when given) the session that made them. */
  "helpers.commitMessage": { params: { cwd: string; sessionId?: string }; result: { title: string; body: string } };
  "helpers.classify": { params: { question: string; input: string; options: Record<string, string> }; result: { choice: string; probabilities?: Record<string, number>; engine: string } };
  /** `partial`: a live preview of audio still being recorded; it skips local whisper and returns "" when no cloud engine is set up. */
  "voice.transcribe": { params: { audio: string; language?: string; partial?: boolean }; result: { text: string; engine: string } };
  /** Dictated text cleaned up by a helper model (filler words, punctuation); the text as given while helper models or the "dictation" automation are off. */
  "voice.clean": { params: { text: string }; result: { text: string; engine: string } };
  "tasks.list": { params: void; result: ScheduledTask[] };
  /** Create (no id) or update a task; rejects an invalid cron expression. */
  "tasks.save": { params: Partial<ScheduledTask> & Pick<ScheduledTask, "cron" | "agentId" | "cwd" | "prompt">; result: ScheduledTask };
  "tasks.delete": { params: { id: string }; result: void };
  /** Run it now, outside its schedule. */
  "tasks.run": { params: { id: string }; result: SessionSummary };
  "terminal.list": { params: { owner?: string }; result: TerminalInfo[] };
  /** owner: a session id (its folder and env apply); else cwd. */
  "terminal.create": { params: { owner?: string; cwd?: string; cols?: number; rows?: number }; result: TerminalInfo };
  /** Output so far (the tail), to paint a pane that opens on a running terminal. */
  "terminal.attach": { params: { id: string }; result: { buffer: string; info: TerminalInfo } };
  "terminal.write": { params: { id: string; data: string }; result: void };
  "terminal.resize": { params: { id: string; cols: number; rows: number }; result: void };
  "terminal.close": { params: { id: string }; result: void };
  /** Each CLI's home and sign-in state. */
  "profile.homes": { params: void; result: VendorHome[] };
  /** Opens a terminal that runs the CLI's sign-in in Somnio's home for it. */
  "profile.login": { params: { agentId: string; cols?: number; rows?: number }; result: TerminalInfo };
  "profile.imports": { params: void; result: ImportOption[] };
  "github.status": { params: void; result: GithubStatus };
  "github.repos": { params: void; result: GithubRepo[] };
  /** owner/name of the folder's github.com remote (origin first), null when it has none. */
  "github.repoOf": { params: { cwd: string }; result: string | null };
  /** Titles and states of pull requests and issues (owner/name#number, at most 20), cached; unknown or unreadable ones are left out. */
  "github.refs": { params: { refs: string[] }; result: GithubRef[] };
  /** Starts GitHub's device-flow sign-in for Somnio; github.changed follows when it completes. */
  "github.signIn": { params: void; result: GithubDeviceCode };
  /** Copies the gh CLI's GitHub login into Somnio's protected store. */
  "github.importGh": { params: void; result: GithubStatus };
  /** Signs Somnio in with a personal access token. */
  "github.useToken": { params: { token: string }; result: GithubStatus };
  "github.signOut": { params: void; result: GithubStatus };
  /** The latest GitHub actions sessions took through Somnio, newest first. */
  "github.audit": { params: { limit?: number; sessionId?: string }; result: GithubAuditEntry[] };
  /** What a cloud session of this agent needs before it can start (null: ready). repo: it will work on a GitHub repository. */
  "cloud.need": { params: { agentId: string; repo?: boolean }; result: CloudNeed | null };
  /** The setup script (and network hosts, secrets) a Claude Code cloud environment needs to run relay sessions of this agent (none: every enabled one). */
  "cloud.relaySetup": { params: { agentId?: string }; result: CloudRelaySetup };
  /** Opens a terminal that fixes a need (GitHub sign-in, the vendor's account sign-in, a CLI update). */
  "cloud.fix": { params: { agentId: string; need: CloudNeed["kind"]; cols?: number; rows?: number }; result: TerminalInfo };
  /** Opens a terminal that signs gh in to GitHub (its own browser or device-code flow). */
  "github.login": { params: { cols?: number; rows?: number }; result: TerminalInfo };
  /** Opens a terminal that hands gh's GitHub access to a vendor's cloud (Claude Code's /web-setup). */
  "github.connect": { params: { agentId: string; cols?: number; rows?: number }; result: TerminalInfo };
  /** Copies items (all when omitted) from the usual home; existing names are kept. */
  "profile.import": { params: { vendor: string; kind: ImportKind; items?: string[] }; result: { imported: string[] } };
  "system.openers": { params: void; result: Opener[] };
  /** Open a file or folder with an Opener id, or any command given the path. */
  "system.open": { params: { path: string; with?: string }; result: void };
  "files.search": { params: { cwd: string; query: string; limit?: number }; result: string[] };
  /** A file's text for the in-app viewer; a relative path resolves against cwd. */
  "files.read": { params: { path: string; cwd?: string }; result: FileContent };
  /** Opens a file with the system's default app, or shows it in the file manager when reveal is set. */
  "files.open": { params: { path: string; cwd?: string; reveal?: boolean }; result: { path: string } };
  /** Image, video and audio models every configured provider offers. refresh: skip the cache. */
  "art.models": { params: { refresh?: boolean }; result: ArtModel[] };
  /** The gallery, newest first. */
  "art.list": { params: void; result: ArtItem[] };
  /** Starts a generation and returns its running item; progress comes as art.item events. */
  "art.generate": { params: ArtGenerateParams; result: ArtItem };
  "art.delete": { params: { id: string }; result: void };
  /** Opens the item's first file with the system's default app, or shows it in the file manager. */
  "art.open": { params: { id: string; reveal?: boolean }; result: void };
  /** A local image file as base64, for images a transcript shows by path. */
  "files.image": { params: { path: string; cwd?: string }; result: { mimeType: string; data: string } };
  /** Artifacts every session can publish, newest first; `sessionId` narrows to one session's. */
  "artifacts.list": { params: { sessionId?: string } | undefined; result: ArtifactMeta[] };
  "artifacts.get": { params: { id: string; version?: number }; result: ArtifactContent };
  "artifacts.delete": { params: { id: string }; result: void };
  /** Who would sit on a council for a use right now. */
  "council.lineup": { params: { use?: CouncilUse }; result: CouncilLineup };
  /** The models the council picks from: every available agent's live list, best first. refresh: ask each CLI again. */
  "council.models": { params: { refresh?: boolean }; result: CouncilModel[] };
  /** Runs, newest first; sessionId narrows to one session's. */
  "council.list": { params: { sessionId?: string }; result: CouncilRun[] };
  "council.start": { params: CouncilStartParams; result: CouncilRun };
  "council.stop": { params: { id: string }; result: void };
  "council.delete": { params: { id: string }; result: void };
  /** Every reviewer kind: built-ins (with edits) and custom kinds. */
  "reviews.kinds": { params: void; result: ReviewerKind[] };
  /** Reviewer kinds ranked for a session's current change. */
  "reviews.recommend": { params: { id: string }; result: ReviewerPick[] };
  /** Assign reviewers to a session, or turn its reviews off or on. */
  "reviews.assign": { params: { id: string; kinds?: string[]; seat?: SeatChoice | null; off?: boolean; on?: boolean }; result: SessionSummary };
  /** Review the session's change now, even when it was reviewed already. */
  "reviews.run": { params: { id: string }; result: SessionSummary };
  /** Stop a running review. */
  "reviews.stop": { params: { id: string }; result: SessionSummary };
  /** Every swarm recipe: built-ins (with edits) and custom ones. */
  "swarm.recipes": { params: void; result: SwarmRecipe[] };
  /** Swarm runs, newest first (a session's runs when sessionId is given). */
  "swarm.list": { params: { sessionId?: string } | undefined; result: SwarmRun[] };
  "swarm.start": { params: SwarmStartParams; result: SwarmRun };
  "swarm.stop": { params: { id: string }; result: SwarmRun };
  /**
   * The Teams, newest first. With cwd: those whose lead works in the same git repository (or folder);
   * with repo (owner/name): those for that GitHub repository. Both given: either matches.
   */
  "team.list": { params: { cwd?: string; repo?: string } | void; result: TeamSummary[] };
  /** Team mode. id: any session of the Team. */
  "team.get": { params: { id: string }; result: TeamView };
  "team.update": { params: { id: string; patch: TeamPatch }; result: TeamConfig };
  /** The Team's threads: every session nested under its lead (at any depth), newest first. */
  "team.threads": { params: { id: string }; result: SessionSummary[] };
  /** The pull requests of the Team's open threads, by thread id (see teamPrTargets); cached, read through `gh`. */
  "team.prs": { params: { id: string }; result: Record<string, GitPullRequest> };
  "team.read": { params: { id: string; area: TeamArea; path: string }; result: { text: string; truncated?: boolean; binary?: boolean } };
  /** dir: the area's folder the file was opened from (TeamView.dirs); refused when the Team's folder moved since (a migration). */
  "team.write": { params: { id: string; area: TeamArea; path: string; text: string; dir?: string }; result: TeamView };
  "team.remove": { params: { id: string; area: TeamArea; path: string; dir?: string }; result: TeamView };
  /** Start a thread under the lead (it reports back to the lead), with the Team's defaults for anything not given. */
  "team.thread": { params: { id: string; prompt: string; agentId?: string; model?: string; effort?: string; mode?: string; cloud?: boolean }; result: SessionSummary };
  /** The Team prompts as Harness edits them. They reach each member's next agent process. */
  "teamPrompts.get": { params: void; result: TeamPromptView[] };
  /** text: the edit (the default's own text, or null, resets it). Saving an unchanged stale edit keeps it against the new default. */
  "teamPrompts.save": { params: { id: TeamPromptId; text: string | null }; result: TeamPromptView[] };
}

/** What an artifact holds; pages (html, react) run sandboxed, the rest render natively. */
export const ARTIFACT_KINDS = ["html", "react", "svg", "markdown", "mermaid", "vega-lite", "vega"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** A page or visual an agent published through Somnio's MCP server, served at /a/<id>/ by the local server. */
export interface ArtifactMeta {
  id: string;
  title: string;
  kind: ArtifactKind;
  description?: string;
  /** Latest version, from 1. */
  version: number;
  createdAt: number;
  updatedAt: number;
  /** The session that published it last, and its agent. */
  sessionId?: string;
  agentId?: string;
  size: number;
}

export interface ArtifactContent {
  meta: ArtifactMeta;
  version: number;
  content: string;
  versions: { version: number; at: number; size: number; sessionId?: string }[];
}

/** One vendor CLI's home as Somnio runs it. */
export interface VendorHome {
  /** "claude", "codex", "gemini", "opencode", … */
  vendor: string;
  /** Profiles that run this CLI. */
  agentIds: string[];
  /** Folder the CLI runs from (Somnio's own when rehomed). */
  home: string;
  /** The CLI's usual home, which history keeps reading. */
  original: string;
  rehomed: boolean;
  /** false when the CLI's command isn't found; absent when it is. */
  installed?: boolean;
  /** true / false when the CLI can tell; absent when unknown. */
  signedIn?: boolean;
  /** Settings copied from the usual home on first run. */
  migrated?: string[];
}

export type ImportKind = "memory" | "skills" | "mcp" | "plugins";

/** Something "Import your settings" can bring over from a CLI's usual home. */
export interface ImportOption {
  vendor: string;
  kind: ImportKind;
  /** Names of what would be imported (files, skills, servers, plugins). */
  items: string[];
  /** Names already in Somnio's home. */
  present: string[];
}

export interface FileContent {
  /** Absolute path. */
  path: string;
  size: number;
  /** Text, cut at the read limit when truncated is set; empty for a binary file. */
  content: string;
  truncated: boolean;
  binary: boolean;
}

export type RpcMethod = keyof RpcMethods;
export type RpcParams<M extends RpcMethod> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethod> = RpcMethods[M]["result"];

export interface ServerEvents {
  "session.summary": SessionSummary;
  "session.removed": { id: string };
  "session.item": { sessionId: string; item: TranscriptItem };
  "session.delta": { sessionId: string; itemId: string; kind: "assistant" | "thinking" | "tool-output"; text: string; parentToolId?: string };
  "session.options": { sessionId: string; options: SessionOptions };
  /** A prompt that was never sent (its session failed to start or was stopped first), handed back to the composer. */
  "session.draft": { sessionId: string; draft: Draft };
  /** Too many list changes to send one by one: clients reload the pages they show. */
  "sessions.invalidated": { removed: string[] };
  "agents.changed": AgentProfile[];
  "settings.changed": AppSettings;
  "artifacts.changed": ArtifactMeta[];
  "library.changed": Library;
  "tasks.changed": ScheduledTask[];
  /** Homes or sign-in state changed (a sign-in terminal ended, the profile switched). */
  "profile.changed": { vendor?: string };
  /** Somnio's GitHub sign-in changed. */
  "github.changed": GithubStatus;
  "terminal.data": { id: string; data: string };
  "terminal.exit": { id: string; code: number };
  "art.item": ArtItem;
  "art.removed": { id: string };
  "council.run": CouncilRun;
  /** The council's model list changed (a CLI reported new models, an agent changed, a refresh). */
  "council.models": CouncilModel[];
  "council.removed": { id: string };
  "memory.changed": MemoryStatus;
  /** A session's reviews did not pass `rounds` times in a row: the tension goes to the council. */
  "review.tension": { sessionId: string; rounds: number; findings: string };
  /** A swarm run changed. */
  "swarm.run": SwarmRun;
  /** A Team's config, memory or output files changed. */
  "team.changed": { id: string };
}

export type ServerEvent = keyof ServerEvents;

export type ClientFrame = { id: number; method: RpcMethod; params?: unknown };
export type ServerFrame =
  | { id: number; result?: unknown; error?: { message: string; code?: string } }
  | { event: ServerEvent; data: unknown };

export const EMPTY_OPTIONS: SessionOptions = { models: [], modes: [], efforts: [], commands: [], config: [] };

/** One page of the session list. origins and agents are every value present, for the filter chips. */
export interface SessionPage {
  sessions: SessionSummary[];
  total: number;
  /** Cursor for the following page. */
  next?: string;
  origins: SessionOrigin[];
  agents: string[];
}

/** Filters for the session list. */
export interface SessionQuery {
  query?: string;
  origins?: SessionOrigin[];
  agents?: string[];
  archived?: boolean;
  /** Include every origin, not only Somnio's own sessions. */
  all?: boolean;
  /** Include subagent sessions. */
  subagents?: boolean;
  /** Only the direct subagents of this session (other filters except query are ignored). */
  parentId?: string;
  /** Only sessions that ran in this folder. */
  cwd?: string;
  /** Only sessions updated in the last this-many milliseconds (live ones always show). */
  updatedWithin?: number;
}

/** Whether two folder paths name the same folder: trailing separators aside, and case aside for Windows paths. */
export function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => {
    const t = p.replace(/[\\/]+$/, "") || p;
    return /^([a-zA-Z]:|\\)/.test(t) ? t.replace(/\//g, "\\").toLowerCase() : t;
  };
  return norm(a) === norm(b);
}

/** The session a row is listed under: a subagent's parent, or the session a nested session was started from. */
export function listedUnder(s: Pick<SessionSummary, "parentId" | "nestedUnder">): string | undefined {
  return s.parentId ?? s.nestedUnder;
}

/** Headless, SDK and scripted runs: hidden from the list unless asked for. */
export function isAutomated(s: Pick<SessionSummary, "origin">): boolean {
  return s.origin === "sdk";
}

/** Origins the list shows by default: sessions from the vendors' desktop apps and from Somnio. */
export const PRIMARY_ORIGINS: readonly SessionOrigin[] = ["somnio"];

/** Listed only when the list asks for every origin (CLI, IDE, cloud, automated runs). */
export function isSecondary(s: Pick<SessionSummary, "origin">): boolean {
  return !PRIMARY_ORIGINS.includes(s.origin);
}

/** Whether a top-level session's origin passes the list's origin rules (chips, and the default set). Live ones always do. */
export function originAllowed(top: SessionSummary, q: SessionQuery): boolean {
  // Picked sources are shown whatever they are; with none picked, Somnio's own (or every one with all).
  if (q.origins?.length) return q.origins.includes(top.origin) || !!top.live;
  return !!q.all || !isSecondary(top) || !!top.live;
}

/** The session a row's branch hangs from: its top-level session, or the head of a branch whose parent is unknown. */
export function branchRoot(s: SessionSummary, get: (id: string) => SessionSummary | undefined): SessionSummary {
  let cur = s;
  // Up to 32 parent links, as page() and the sidebar walk.
  for (let depth = 0; depth < 32 && cur.kind === "subagent" && cur.parentId; depth++) {
    const up = get(cur.parentId);
    if (!up) break;
    cur = up;
  }
  return cur;
}

/** Whether one session passes the list filters on its own (ancestors of a match are kept separately). */
export function sessionMatches(s: SessionSummary, q: SessionQuery, now = Date.now()): boolean {
  if (q.parentId !== undefined) {
    if (s.parentId !== q.parentId) return false;
    const t = q.query?.trim().toLowerCase();
    return !t || s.title.toLowerCase().includes(t);
  }
  // Reviewer and judge seats are reached from the session (or council) they serve, not the list.
  if (s.role) return false;
  // A subagent goes with its branch's top-level session (its own file may not say where it ran):
  // origin rules apply to that root, through branchRoot and originAllowed.
  if (s.kind !== "subagent" && !originAllowed(s, q)) return false;
  if (q.agents?.length && !q.agents.includes(s.agentId)) return false;
  if (q.cwd && s.kind !== "subagent" && (!s.cwd || !sameFolder(s.cwd, q.cwd))) return false;
  if (!!s.archived !== !!q.archived) return false;
  if (q.updatedWithin && !s.live && s.updatedAt < now - q.updatedWithin) return false;
  if (q.subagents === false && s.kind === "subagent") return false;
  const text = q.query?.trim().toLowerCase();
  return !text || s.title.toLowerCase().includes(text) || s.cwd.toLowerCase().includes(text);
}

/** Human label for an origin. */
export function originLabel(origin: SessionOrigin): string {
  switch (origin) {
    case "somnio":
      return "Somnio";
    case "cli":
      return "CLI";
    case "desktop":
      return "Desktop";
    case "ide":
      return "IDE";
    case "sdk":
      return "SDK";
    case "cloud":
      return "Cloud";
    default:
      return "Unknown";
  }
}

/** A URL as typed: "example.com" means https, local hosts mean http; schemes pass through. */
export function normalizeUrl(raw: string): string {
  const s = raw.trim();
  if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(s)) return "http://" + s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[\w.-]+:\d+(\/|$)/.test(s)) return s;
  return "https://" + s;
}

/** What the browser's address bar opens: a URL when it looks like one, else a web search. */
export function addressToUrl(raw: string): string {
  const s = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\S*$/i.test(s) && !/^[\w.-]+:\d+/.test(s)) return s;
  if (!/\s/.test(s) && (/^(localhost|\[::1\])(:\d+)?(\/|$)/i.test(s) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$|\?|#)/.test(s))) return normalizeUrl(s);
  return "https://www.google.com/search?q=" + encodeURIComponent(s);
}
