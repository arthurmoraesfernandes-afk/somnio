import type {
  AgentDefaults,
  AgentProfile,
  ChoiceOption,
  ContextUsage,
  ImageAttachment,
  MediaSupport,
  PermissionRequest,
  QuestionRequest,
  SessionCloud,
  SessionOptions,
  SessionSummary,
  TranscriptItem,
  UserResponse,
} from "@somnio/protocol";

import type { LaunchLibrary } from "../library.js";
import type { McpEndpoint } from "../mcp.js";

/** Where a driver writes transcript output for one session (top-level or child). */
export interface Sink {
  readonly sessionId: string;
  upsert(item: TranscriptItem): void;
  /** Append streamed text; creates the item when it does not exist yet. */
  appendText(itemId: string, kind: "assistant" | "thinking" | "tool-output", text: string, parentToolId?: string): void;
  patchSummary(patch: Partial<SessionSummary>): void;
  getItem(itemId: string): TranscriptItem | undefined;
}

export interface ChildInfo {
  title: string;
  /** Tool call in the parent that spawned this child. */
  parentToolId?: string;
  nativeId?: string;
  model?: string;
}

export interface DriverContext extends Sink {
  readonly profile: AgentProfile;
  readonly cwd: string;
  /** Fully layered environment for the agent process. */
  readonly env: Record<string, string>;
  readonly model?: string;
  readonly mode?: string;
  readonly effort?: string;
  /** Vendor session id to resume, if any. */
  readonly resumeNativeId?: string;
  /** Fork instead of continuing when resuming (where the vendor supports it). */
  readonly fork?: boolean;
  /** Somnio's own MCP server (nested sessions, messaging), to add to the CLI's MCP servers. */
  readonly mcp?: McpEndpoint;
  /** Somnio's library for this launch: MCP servers to add, and plugin folders for CLIs that load plugins. */
  readonly library?: LaunchLibrary;
  /** True when the session already shows its conversation, so a vendor replay of it would duplicate it. */
  readonly hasTranscript?: boolean;
  /** Set for a session that runs on the vendor's cloud (the cloud driver). */
  readonly cloud?: SessionCloud;
  /** Cloud sessions: the last reply ("cl-N" position) whose requests Somnio handled, as it stands. */
  handled?(): number | undefined;
  /** The session's title as it stands. */
  title?(): string;
  /**
   * Relay cloud sessions (agents without a cloud of their own): the Claude Code CLI that carries the
   * messages to its cloud and reads the conversation back, with its own environment.
   */
  readonly relay?: { command: string; args: string[]; env: Record<string, string> };
  /** The session's transcript as it stands (read-only). */
  transcript?(): readonly TranscriptItem[];
  /** A terminal in the session's folder and environment, shown in its terminal panel, running one program. */
  terminal?(run: { command: string; args: string[]; env?: Record<string, string> }, hooks: { onData?(data: string): void; onExit?(code: number): void }): Promise<TerminalHandle>;
  /** The CLI's own sign-in command (run in its Somnio home), for agents that ask for sign-in without naming one. */
  signInCommand?(): { command: string; args: string[]; env: Record<string, string> } | undefined;
  setOptions(patch: Partial<SessionOptions>): void;
  /** Get (or create) the child session for a subagent. Stable per key. */
  child(key: string, info: ChildInfo): Sink;
  /** Show a permission or question card and wait for the user's answer. */
  ask(request: { kind: "permission"; request: PermissionRequest } | { kind: "question"; request: QuestionRequest }, sink?: Sink): Promise<UserResponse>;
  log(message: string): void;
  /** Cancel every request this driver asked that is still open (e.g. its process was replaced). */
  retireRequests?(): void;
}

export interface TerminalHandle {
  id: string;
  write(data: string): void;
  close(): void;
}

export interface DriverSession {
  start(): Promise<void>;
  /** True from the start of the agent's own sign-in until the reconnect after it has finished. */
  signingIn?(): boolean;
  /** Write a line to the active sign-in. Rejects if attemptId is not the active attempt or the write fails. */
  signInInput?(attemptId: string, text: string): Promise<void>;
  /**
   * Why a prompt can't be accepted right now (not ready, a turn already running), or undefined.
   * Checked before the user item is recorded, in the same tick as send().
   */
  refuseSend?(): string | undefined;
  /**
   * The attachment kinds the CLI takes natively (see media.ts); every other kind reaches send() only
   * through a fallback. Absent: images only.
   */
  media?(): MediaSupport;
  /** Cloud sessions: the relay rounds of the last read, each round's call ids in order (see claudeCloudItems). */
  relayRounds?(): string[][];
  /** Cloud sessions: read the cloud conversation back again now and follow it (a link pasted again). */
  reattach?(): void;
  /** Cloud sessions: true while the driver follows or watches the cloud conversation. */
  followingCloud?(): boolean;
  /** context: harness reminders for a CLI that takes them natively (a prompt hook) rather than inline. */
  /** opts.later: a message the person queued, sent after a turn ended; it must not join a turn that runs meanwhile. */
  send(text: string, images?: ImageAttachment[], context?: string, opts?: { later?: boolean }): Promise<void>;
  /**
   * Hand a message to the turn running now, the CLI's own way (steering). Drivers whose CLI has no
   * such way leave it out, and the manager stops the turn and sends the message as the next one.
   */
  steer?(text: string, images?: ImageAttachment[], context?: string): Promise<void>;
  interrupt(): Promise<void>;
  /** Setters resolve "published" when the driver already published the agent's resulting state. */
  setModel(model: string): Promise<Published>;
  setMode(mode: string): Promise<Published>;
  setEffort(effort: string): Promise<Published>;
  setConfig(configId: string, value: string): Promise<Published>;
  /** The agent's own breakdown of its context window, where it offers one. */
  contextUsage?(): Promise<ContextUsage | undefined>;
  /** keep: the session goes on after this (Somnio stopping, a restart for new env vars), so work that outlives this run may stay. */
  close(opts?: { keep?: boolean }): Promise<void>;
}

export interface Driver {
  create(ctx: DriverContext): DriverSession;
  /**
   * Models the CLI offers without a live session (best effort). onSession hears the vendor id of any
   * session the CLI had to create to answer, so it can be kept out of the history list.
   */
  listModels?(profile: AgentProfile, env: Record<string, string>, cwd: string, onSession?: (nativeId: string) => void): Promise<ChoiceOption[]>;
  /** What a new session runs with when Somnio passes no model, mode or effort. models: listModels' answer. */
  defaults?(profile: AgentProfile, env: Record<string, string>, cwd: string, models: ChoiceOption[]): Promise<AgentDefaults>;
}

/** Async queue usable as an AsyncIterable input stream. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private done = false;

  push(item: T): void {
    if (this.done) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.done) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined as never, done: true });
      },
    };
  }
}

/** Turn ["--flag", "value", "--switch"] into { flag: "value", switch: null } for SDKs that want a map. */
export function argsToFlagMap(args: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) continue;
    const name = a.replace(/^-+/, "");
    const eq = name.indexOf("=");
    if (eq >= 0) {
      out[name.slice(0, eq)] = name.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      out[name] = next;
      i++;
    } else out[name] = null;
  }
  return out;
}

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === "string" ? e : JSON.stringify(e);
}

export type Published = "published" | void;
