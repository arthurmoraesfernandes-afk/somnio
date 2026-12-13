import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { mediaKind, resolveAutoMode } from "@somnio/protocol";
import type { AgentDefaults, AgentProfile, ChoiceOption, ConfigOption, ImageAttachment, MediaSupport, TranscriptItem } from "@somnio/protocol";

import { JsonRpcPeer } from "../jsonrpc.js";
import type { ResolvedMcp } from "../library.js";
import { remoteBridge } from "../mcp.js";
import { killTree, spawnAgent, spawnOwned } from "../proc.js";
import { toolOutputText } from "../toolinfo.js";
import { errorText, type Driver, type DriverContext, type DriverSession, type Published, type Sink } from "./types.js";
import { CODEX_COMPACTED } from "../compaction.js";

const PROTOCOL_VERSION = 1;

/** Deadlines for lifecycle requests, so a hung agent can't block start or teardown forever. */
const SETUP_TIMEOUT = 120_000;
const AUTH_TIMEOUT = 15 * 60_000;
const CLOSE_TIMEOUT = 5_000;
const SET_TIMEOUT = 60_000;

interface Terminal {
  proc: ChildProcess;
  /** The peer that created it; terminals die with their peer. */
  peer: JsonRpcPeer;
  buf: Buffer;
  limit: number;
  truncated: boolean;
  exit: Promise<{ exitCode: number | null; signal: string | null }>;
  exitStatus?: { exitCode: number | null; signal: string | null };
}

/** Spawns synchronously so the caller owns the child before any await. */
function connect(profile: AgentProfile, env: Record<string, string>, cwd: string) {
  const child = spawnAgent(profile.command, profile.args, { cwd, env });
  const peer = new JsonRpcPeer(child, { label: profile.name });
  return { child, peer };
}

async function initialize(peer: JsonRpcPeer): Promise<any> {
  return peer.request(
    "initialize",
    {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true, session: { compaction: {} }, auth: { terminal: true }, _meta: { "terminal-auth": true } },
      clientInfo: { name: "somnio", title: "Somnio", version: "0.1.40" },
    },
    { timeoutMs: SETUP_TIMEOUT }
  );
}

/** Decode the tail of a byte buffer, skipping a UTF-8 sequence cut at the start. */
function decodeTail(buf: Buffer): string {
  let i = 0;
  while (i < buf.length && i < 4 && (buf[i]! & 0xc0) === 0x80) i++;
  return buf.subarray(i).toString("utf8");
}

/** ACP's structured auth_required error. */
function isAuthError(e: any): boolean {
  return e?.code === -32000;
}

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g;

/**
 * How to run an ACP "terminal" auth method: the agent's own command and args plus the method's
 * args and env (spec), or the legacy `_meta["terminal-auth"]` form. Either way it runs the
 * configured agent executable (a legacy `command` is not followed). Null for methods the agent
 * handles itself. Exported for tests.
 */
export function terminalLogin(profile: AgentProfile, method: any): { command: string; args: string[]; env: Record<string, string> } | null {
  const legacy = method?._meta?.["terminal-auth"];
  if (method?.type === "terminal") {
    return { command: profile.command, args: [...profile.args, ...(method.args ?? [])], env: method.env ?? {} };
  }
  if (legacy && typeof legacy === "object") {
    // Lookup variables are dropped too, so the legacy env can't redirect which executable runs.
    const env = Object.fromEntries(Object.entries(legacy.env ?? {}).filter(([k]) => !["PATH", "PATHEXT"].includes(k.toUpperCase()))) as Record<string, string>;
    return { command: profile.command, args: legacy.args ?? [], env };
  }
  return null;
}

/** Maps ACP session/update notifications to transcript items. Exported for tests. */
export class AcpMapper {
  private streamId: string | null = null;
  private streamKind: "assistant" | "thinking" | "user" | null = null;
  private seq = 0;
  private tools = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  private toolSinks = new Map<string, Sink>();
  /** True while `session/load` replays a conversation the transcript already holds: only state updates apply. */
  suppressContent = false;
  private childSinks = new Map<string, Sink>();
  private innerMappers = new Map<string, AcpMapper>();

  constructor(private readonly ctx: DriverContext) {}

  /** Call when a turn ends or the user sends, so the next chunk starts a fresh item. */
  breakStream(): void {
    this.streamId = null;
    this.streamKind = null;
  }

  private textOf(content: any): string {
    if (!content) return "";
    if (content.type === "text") return content.text ?? "";
    if (content.type === "resource_link") return `[${content.name ?? content.uri}](${content.uri})`;
    if (content.type === "resource") return content.resource?.text ?? "";
    if (content.type === "image") return "[image]";
    return "";
  }

  private chunk(kind: "assistant" | "thinking" | "user", content: any, messageId?: string, sink: Sink = this.ctx): void {
    const text = this.textOf(content);
    if (messageId) {
      const id = `${kind}:${messageId}`;
      if (kind === "user") {
        const prev = sink.getItem(id);
        sink.upsert({ type: "user", id, text: (prev && prev.type === "user" ? prev.text : "") + text, at: Date.now() });
      } else sink.appendText(id, kind, text);
      this.streamId = id;
      this.streamKind = kind;
      return;
    }
    if (this.streamKind !== kind || !this.streamId) {
      this.streamId = `${kind}-${Date.now()}-${this.seq++}`;
      this.streamKind = kind;
    }
    if (kind === "user") {
      const prev = sink.getItem(this.streamId);
      sink.upsert({ type: "user", id: this.streamId, text: (prev && prev.type === "user" ? prev.text : "") + text, at: Date.now() });
    } else sink.appendText(this.streamId, kind, text);
  }

  private toolFrom(update: any, prev?: Extract<TranscriptItem, { type: "tool" }>): Extract<TranscriptItem, { type: "tool" }> {
    const content: any[] = Array.isArray(update.content) ? update.content : [];
    const diffs = content.filter((c) => c.type === "diff").map((c) => ({ path: c.path, oldText: c.oldText ?? undefined, newText: c.newText ?? "" }));
    const text = content.filter((c) => c.type !== "diff").map((c) => toolOutputText([c])).join("\n");
    const status: Record<string, "pending" | "running" | "done" | "error"> = { pending: "pending", in_progress: "running", completed: "done", failed: "error" };
    const rawOut = update.rawOutput !== undefined ? toolOutputText(update.rawOutput) : undefined;
    return {
      type: "tool",
      id: update.toolCallId,
      name: update.kind ?? prev?.name ?? "tool",
      title: update.title ?? prev?.title ?? "Tool call",
      kind: update.kind ?? prev?.kind ?? "other",
      input: update.rawInput ?? prev?.input,
      output: text || rawOut || prev?.output,
      status: update.status ? status[update.status] ?? "running" : prev?.status ?? "running",
      locations: Array.isArray(update.locations) ? update.locations.map((l: any) => l.path) : prev?.locations,
      diff: diffs.length ? diffs : prev?.diff,
      childSessionId: prev?.childSessionId,
      at: prev?.at ?? Date.now(),
    };
  }

  /** Mark tools that never finished (a cancelled turn) as failed so nothing stays spinning. */
  cancelOpenTools(): void {
    for (const [id, t] of this.tools) {
      if (t.status !== "pending" && t.status !== "running") continue;
      const done = { ...t, status: "error" as const };
      this.tools.set(id, done);
      this.toolSinks.get(id)?.upsert(done);
      if (t.childSessionId) this.childSinks.get(id)?.patchSummary({ status: "closed", live: false });
    }
    for (const inner of this.innerMappers.values()) inner.cancelOpenTools();
  }

  private static CONTENT = new Set(["agent_message_chunk", "agent_thought_chunk", "user_message_chunk", "tool_call", "tool_call_update", "plan", "plan_update", "subagent_update", "notice", "compaction_update", "compaction_summary_chunk"]);

  onUpdate(update: any): void {
    if (this.suppressContent && AcpMapper.CONTENT.has(update?.sessionUpdate)) return;
    const meta = update?._meta ?? {};
    // Some agents tag updates that belong to a subagent with a parent tool call id.
    const parentToolId: string | undefined = meta.parentToolCallId ?? meta.parent_tool_call_id ?? update.parentToolCallId;
    const sink = parentToolId ? this.childFor(parentToolId) : this.ctx;
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
        return this.chunk("assistant", update.content, update.messageId, sink);
      case "agent_thought_chunk":
        return this.chunk("thinking", update.content, update.messageId, sink);
      case "user_message_chunk":
        return this.chunk("user", update.content, update.messageId, sink);
      case "tool_call": {
        this.breakStream();
        const item = this.toolFrom(update, this.tools.get(update.toolCallId));
        if (item.kind === "agent" || /^(task|agent|subagent)$/i.test(String(update.rawInput?.subagent_type ? "agent" : item.name))) {
          const child = this.childFor(item.id, item.title);
          item.childSessionId = child.sessionId;
          child.patchSummary({ status: "running" });
        }
        this.tools.set(item.id, item);
        this.toolSinks.set(item.id, sink);
        sink.upsert(item);
        return;
      }
      case "tool_call_update": {
        this.breakStream();
        const item = this.toolFrom(update, this.tools.get(update.toolCallId));
        this.tools.set(item.id, item);
        this.toolSinks.set(item.id, sink);
        sink.upsert(item);
        if (item.childSessionId && (item.status === "done" || item.status === "error")) {
          this.childSinks.get(item.id)?.patchSummary({ status: item.status === "done" ? "closed" : "error", live: false });
        }
        return;
      }
      case "plan":
      case "plan_update":
        sink.upsert({
          type: "plan",
          id: `plan:${sink.sessionId}`,
          entries: (update.entries ?? update.plan?.entries ?? []).map((e: any) => ({ content: e.content, status: e.status ?? "pending", priority: e.priority })),
          at: Date.now(),
        });
        return;
      case "plan_removed":
        return;
      case "available_commands_update":
        this.ctx.setOptions({
          commands: (update.availableCommands ?? []).map((c: any) => ({ name: c.name, description: c.description, argumentHint: c.input?.hint })),
        });
        return;
      case "current_mode_update":
        this.ctx.patchSummary({ mode: update.currentModeId ?? update.modeId });
        return;
      case "config_option_update":
        this.applyConfigOptions(update.configOptions);
        return;
      case "usage_update":
        if (typeof update.used === "number") sink.patchSummary({ context: { used: update.used, max: typeof update.size === "number" && update.size > 0 ? update.size : undefined } });
        return;
      case "session_info_update":
        if (update.title) this.ctx.patchSummary({ title: update.title });
        return;
      case "notice":
        this.ctx.upsert({ type: "notice", id: `notice-${Date.now()}-${this.seq++}`, level: update.level === "error" ? "error" : update.level === "warning" ? "warning" : "info", text: update.message ?? update.text ?? "", at: Date.now() });
        return;
      case "compaction_update": {
        // A compaction keeps one row by its id; `summary` replaces what chunks streamed.
        const id = `compact-${update.compactionId ?? `${Date.now()}-${this.seq++}`}`;
        if (update.status === "failed" || update.status === "cancelled") {
          // Over any row it already showed: a stopped compaction is no marker.
          if (update.status === "failed") this.ctx.upsert({ type: "notice", id, level: "warning", text: update.error || "Compaction failed", at: Date.now() });
          else if (this.ctx.getItem(id)) this.ctx.upsert({ type: "notice", id, level: "info", text: "Compaction cancelled", at: Date.now() });
          return;
        }
        const cur = this.ctx.getItem(id);
        const summary = Array.isArray(update.summary) ? update.summary.map((b: any) => this.textOf(b)).join("") : undefined;
        const detail = summary !== undefined ? summary.trim() || undefined : cur?.type === "notice" ? cur.detail : undefined;
        // Still running until it completes (an update without a status is a finished one).
        const compacting = update.status !== undefined && update.status !== "completed";
        this.ctx.upsert({ type: "notice", id, level: "info", text: CODEX_COMPACTED, compaction: true, at: cur?.at ?? Date.now(), ...(compacting ? { compacting } : {}), ...(detail ? { detail } : {}) });
        return;
      }
      case "compaction_summary_chunk": {
        if (!update.compactionId) return;
        const id = `compact-${update.compactionId}`;
        const cur = this.ctx.getItem(id);
        const detail = (cur?.type === "notice" ? cur.detail ?? "" : "") + this.textOf(update.content);
        const compacting = cur?.type === "notice" && cur.compaction ? cur.compacting : true;
        this.ctx.upsert({ type: "notice", id, level: "info", text: CODEX_COMPACTED, compaction: true, at: cur?.at ?? Date.now(), ...(compacting ? { compacting } : {}), ...(detail ? { detail } : {}) });
        return;
      }
      case "subagent_update": {
        const key = update.subagentId ?? update.toolCallId ?? "subagent";
        const child = this.childFor(key, update.title ?? update.name);
        if (update.update) {
          let inner = this.innerMappers.get(key);
          if (!inner) {
            // The parent context's sessionId is a getter without a setter: give the child its own value first.
            const childCtx = Object.assign(Object.create(this.ctx, { sessionId: { value: child.sessionId, enumerable: true } }), {
              upsert: child.upsert.bind(child),
              appendText: child.appendText.bind(child),
              patchSummary: child.patchSummary.bind(child),
              getItem: child.getItem.bind(child),
              setOptions: () => undefined,
            }) as DriverContext;
            inner = new AcpMapper(childCtx);
            this.innerMappers.set(key, inner);
          }
          inner.onUpdate(update.update);
        }
        if (update.status) child.patchSummary({ status: update.status === "completed" ? "closed" : "running" });
        return;
      }
      default:
        return;
    }
  }

  private childFor(key: string, title?: string): Sink {
    let s = this.childSinks.get(key);
    if (!s) {
      s = this.ctx.child(key, { title: title ?? "Subagent", parentToolId: key });
      this.childSinks.set(key, s);
    }
    return s;
  }

  applyConfigOptions(configOptions: any[] | undefined): void {
    if (!Array.isArray(configOptions)) return;
    const config: ConfigOption[] = [];
    const patch: Record<string, string> = {};
    let models: ChoiceOption[] | undefined;
    let modes: ChoiceOption[] | undefined;
    for (const o of configOptions) {
      const options: ChoiceOption[] = flattenOptions(o.options);
      const value = String(o.currentValue ?? o.value ?? "");
      const cat = String(o.category ?? o.id ?? "").toLowerCase();
      if (cat === "model") {
        models = options;
        patch.model = value;
      } else if (cat === "mode") {
        modes = options;
        patch.mode = value;
      } else if (cat === "thought_level" || cat === "effort" || cat === "reasoning_effort") {
        this.ctx.setOptions({ efforts: options });
        patch.effort = value;
      }
      config.push({ id: o.id, label: o.name ?? o.id, value, options, description: o.description });
    }
    this.ctx.setOptions({ config, ...(models ? { models } : {}), ...(modes ? { modes: this.withAuto(modes) } : {}) });
    if (Object.keys(patch).length) this.ctx.patchSummary(patch);
  }

  /** The modes the agent advertises, as it named them. */
  advertisedModes: ChoiceOption[] = [];

  /** The picker's modes: the agent's own, plus "auto" when this vendor has an equivalent (shown with what it stands for). */
  withAuto(modes: ChoiceOption[]): ChoiceOption[] {
    this.advertisedModes = modes;
    const native = this.autoMode();
    if (!native || native.id === "auto") return modes;
    return [{ id: "auto", label: "Auto", description: `Same as ${native.label || native.id}` }, ...modes];
  }

  /** The agent's own mode that "auto" stands for, if it has one. */
  autoMode(): ChoiceOption | undefined {
    return resolveAutoMode(this.ctx.profile, this.advertisedModes) as ChoiceOption | undefined;
  }
}

function flattenOptions(options: any): ChoiceOption[] {
  if (!Array.isArray(options)) return [];
  const out: ChoiceOption[] = [];
  for (const o of options) {
    if (Array.isArray(o?.options)) out.push(...flattenOptions(o.options));
    else out.push({ id: String(o.value ?? o.id), label: o.name ?? String(o.value ?? o.id), description: o.description });
  }
  return out;
}

class AcpSession implements DriverSession {
  private child?: ChildProcess;
  private peer?: JsonRpcPeer;
  private sessionId: string | null = null;
  private mapper: AcpMapper;
  private caps: any = {};
  private terminals = new Map<string, Terminal>();
  private termSeq = 0;
  private configIds = new Set<string>();
  private configCategory = new Map<string, string>();
  private loginTried = false;
  private login?: { proc: ChildProcess; attemptId: string; cancel: () => void };
  private loginCancelled = false;
  /** From the start of a sign-in until the reconnect after it has finished. */
  private inSignIn = false;
  private closed = false;
  /** True once start() has fully finished on a live peer; chat is refused before then. */
  private ready = false;
  /** ACP allows one active turn per session: a second prompt is refused before it is recorded. */
  private turnActive = false;
  /** Set by Stop for the active turn: late permission requests are answered "cancelled". */
  private cancelling = false;
  private writes = new Set<Promise<void>>();

  constructor(private readonly ctx: DriverContext) {
    this.mapper = new AcpMapper(ctx);
  }

  private runLogin(login: { command: string; args: string[]; env: Record<string, string> }): Promise<void> {
    const { ctx } = this;
    const attemptId = `login-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const MAX = 16_000;
    let out = "";
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const show = (state: "active" | "done" | "failed" | "cancelled") => {
      clearTimeout(timer);
      if (state !== "active") ended = true;
      else if (ended) return;
      timer = undefined;
      // Output can hold codes or signed URLs: it is shown only while the attempt is active.
      const text = state === "active" ? out.replace(ANSI, "").trim() : "";
      ctx.upsert({ type: "signin", id: attemptId, attemptId, state, text, at: Date.now() });
    };
    show("active");
    return new Promise((resolve, reject) => {
      let proc: ChildProcess;
      try {
        proc = spawnAgent(login.command, login.args, { cwd: ctx.cwd, env: { ...ctx.env, ...login.env } });
      } catch (e) {
        show("failed");
        return reject(e);
      }
      let settled = false;
      let timedOut = false;
      const finish = (state: "done" | "failed" | "cancelled", err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (this.login?.proc === proc) this.login = undefined;
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        proc.stdin?.destroy();
        show(state);
        if (err) reject(err);
        else resolve();
      };
      this.login = { proc, attemptId, cancel: () => finish("cancelled", new Error(`${ctx.profile.name} sign-in cancelled`)) };
      const deadline = setTimeout(() => {
        timedOut = true;
        killTree(proc);
        finish("failed", new Error(`${ctx.profile.name} sign-in timed out`));
      }, AUTH_TIMEOUT);
      const onData = (chunk: string) => {
        if (settled) return;
        out = (out + chunk).slice(-MAX);
        timer ??= setTimeout(() => show("active"), 100);
      };
      proc.stdout?.setEncoding("utf8").on("data", onData);
      proc.stderr?.setEncoding("utf8").on("data", onData);
      proc.stdin?.on("error", (e) => ctx.log(`sign-in stdin: ${errorText(e)}`));
      proc.on("error", (e) => finish("failed", e));
      // "exit", not "close": a descendant holding the pipes open must not keep the attempt alive.
      proc.on("exit", (code) => {
        if (this.closed || this.loginCancelled) return finish("cancelled", new Error(`${ctx.profile.name} sign-in cancelled`));
        if (timedOut) return;
        if (code === 0) return finish("done");
        finish("failed", new Error(`${ctx.profile.name} sign-in failed${code == null ? "" : ` (exit ${code})`}`));
      });
    });
  }

  signInInput(attemptId: string, text: string): Promise<void> {
    const login = this.login;
    if (!login || login.attemptId !== attemptId || this.loginCancelled || this.closed) return Promise.reject(new Error("This sign-in has ended"));
    const stdin = login.proc.stdin;
    if (!stdin?.writable) return Promise.reject(new Error("This sign-in has ended"));
    return new Promise((resolve, reject) =>
      stdin.write(`${text}\n`, (err) => {
        if (err) return reject(err);
        // Stopped or replaced while the write was in flight: it did not reach a live sign-in.
        if (this.login !== login || this.loginCancelled || this.closed) return reject(new Error("This sign-in has ended"));
        resolve();
      }),
    );
  }

  /** Retire a peer: it can no longer write to the session, and its terminals die with it. */
  private retire(peer: JsonRpcPeer | undefined): void {
    if (!peer) return;
    if (this.peer === peer) {
      this.peer = undefined;
      this.ready = false;
      // Cards the retired peer asked can no longer be answered.
      this.ctx.retireRequests?.();
    }
    for (const [id, t] of this.terminals) {
      if (t.peer !== peer) continue;
      killTree(t.proc);
      this.terminals.delete(id);
    }
  }

  async start(): Promise<void> {
    const { ctx } = this;
    if (this.closed) throw new Error(`${ctx.profile.name} was closed`);
    const { child, peer } = connect(ctx.profile, ctx.env, ctx.cwd);
    this.child = child;
    this.peer = peer;
    const live = () => !this.closed && this.peer === peer && !peer.isClosed;
    const check = () => {
      if (this.closed) throw new Error(`${ctx.profile.name} was closed`);
      if (this.peer !== peer || peer.isClosed) throw new Error(`${ctx.profile.name} exited while starting${peer.stderrTail.length ? `\n${peer.stderrTail.slice(-6).join("\n")}` : ""}`);
    };
    peer.on("stderr", (t: string) => {
      if (this.peer === peer) ctx.log(t.trimEnd());
    });
    peer.on("close", (err: Error) => {
      if (peer !== this.peer) return;
      const wasReady = this.ready;
      this.retire(peer);
      if (this.closed) return;
      ctx.patchSummary({ status: "closed", live: false });
      if (err && wasReady) ctx.upsert({ type: "notice", id: `exit-${Date.now()}`, level: "warning", text: err.message, at: Date.now() });
    });
    peer.onNotification((method, p) => {
      if (!live()) return; // a retired peer's buffered updates are dropped
      if (method === "session/update" && (!this.sessionId || p?.sessionId === this.sessionId)) this.mapper.onUpdate(p.update);
    });
    peer.onRequest((m, p) => {
      if (!live()) throw new Error("This session has ended");
      return this.onAgentRequest(peer, m, p);
    });

    const init = await initialize(peer);
    check();
    this.caps = init?.agentCapabilities ?? {};
    const authMethods: any[] = init?.authMethods ?? [];

    const open = async (): Promise<any> => {
      const base = { cwd: ctx.cwd, mcpServers: [...libraryMcp(ctx.library?.servers ?? [], this.caps), ...somnioMcp(ctx.mcp, this.caps)] };
      const opts = { timeoutMs: SETUP_TIMEOUT };
      if (ctx.resumeNativeId) {
        if (ctx.fork) {
          // Never fall back to resuming: a fork must not write into the source conversation.
          if (!this.caps.sessionCapabilities?.fork) throw new Error(`${ctx.profile.name} cannot fork sessions`);
          const r = await peer.request("session/fork", { ...base, sessionId: ctx.resumeNativeId }, opts);
          if (!r?.sessionId || r.sessionId === ctx.resumeNativeId) throw new Error(`${ctx.profile.name} did not create a separate fork`);
          return r;
        }
        if (this.caps.sessionCapabilities?.resume) {
          const r = await peer.request("session/resume", { ...base, sessionId: ctx.resumeNativeId }, opts);
          return { sessionId: ctx.resumeNativeId, ...r };
        }
        if (this.caps.loadSession) {
          // Replayed history is only shown when the transcript doesn't have it already.
          this.mapper.suppressContent = !!ctx.hasTranscript;
          this.sessionId = ctx.resumeNativeId;
          try {
            const r = await peer.request("session/load", { ...base, sessionId: ctx.resumeNativeId }, opts);
            return { sessionId: ctx.resumeNativeId, ...r };
          } catch (e) {
            this.sessionId = null;
            throw e;
          } finally {
            this.mapper.suppressContent = false;
            this.mapper.breakStream();
          }
        }
        ctx.upsert({ type: "notice", id: `noresume-${Date.now()}`, level: "warning", text: `${ctx.profile.name} cannot reopen old sessions; this is a new session.`, at: Date.now() });
      }
      return peer.request("session/new", base, opts);
    };

    let res: any;
    try {
      res = await open();
    } catch (e) {
      check();
      if (!isAuthError(e) || !authMethods.length) throw e;
      // An agent-handled method (e.g. Grok's "grok.com") signs in out of sight and can wait for many
      // minutes with nothing on screen: the CLI's own sign-in command shows its output instead.
      const login = this.loginTried ? null : (authMethods.map((m) => terminalLogin(ctx.profile, m)).find(Boolean) ?? ctx.signInCommand?.() ?? null);
      if (login) {
        // The agent wants an interactive sign-in (often a device code). Run it, show its output, then reconnect.
        this.loginTried = true;
        this.inSignIn = true;
        try {
          this.retire(peer);
          killTree(child);
          await this.runLogin(login);
          if (this.closed || this.loginCancelled) throw new Error(`${ctx.profile.name} sign-in cancelled`);
          await this.start();
          if (this.closed || this.loginCancelled) throw new Error(`${ctx.profile.name} sign-in cancelled`);
          return;
        } finally {
          this.inSignIn = false;
        }
      }
      // Terminal methods are never sent to `authenticate` (ACP spec); only agent-handled ones are.
      const method = authMethods.find((m) => !terminalLogin(ctx.profile, m));
      if (!method) throw e;
      await peer.request("authenticate", { methodId: method.id }, { timeoutMs: AUTH_TIMEOUT });
      check();
      res = await open();
    }
    check();
    this.sessionId = res.sessionId;
    ctx.patchSummary({ nativeId: res.sessionId }); // the manager publishes idle once start() has fully returned
    this.applySessionState(res);
    // Startup choices: the summary follows only what the agent accepted. Live changes are published by the manager.
    const apply = async (key: "model" | "mode" | "effort", value: string | undefined, fn: (v: string) => Promise<Published>) => {
      if (!value) return;
      try {
        if ((await fn(value)) !== "published" && this.peer === peer) ctx.patchSummary({ [key]: value });
      } catch (e) {
        ctx.log(`set ${key}: ${errorText(e)}`);
      }
    };
    await apply("model", ctx.model, (v) => this.setModel(v));
    // "auto" on a vendor without an equivalent leaves its own mode (already shown by applySessionState).
    if (ctx.mode !== "auto" || this.mapper.advertisedModes.some((m) => m.id === "auto") || this.mapper.autoMode()) await apply("mode", ctx.mode, (v) => this.setMode(v));
    await apply("effort", ctx.effort, (v) => this.setEffort(v));
    // A setter failure is only logged, so confirm the agent survived setup before reporting ready.
    check();
    this.ready = true;
  }

  private applySessionState(res: any): void {
    if (res?.modes) {
      this.ctx.setOptions({ modes: this.mapper.withAuto((res.modes.availableModes ?? []).map((m: any) => ({ id: m.id, label: m.name ?? m.id, description: m.description }))) });
      this.ctx.patchSummary({ mode: res.modes.currentModeId });
    }
    if (res?.models) {
      this.ctx.setOptions({ models: (res.models.availableModels ?? []).map((m: any) => ({ id: m.modelId ?? m.id, label: m.name ?? m.modelId, description: m.description })) });
      this.ctx.patchSummary({ model: res.models.currentModelId });
    }
    if (Array.isArray(res?.configOptions)) {
      for (const o of res.configOptions) {
        this.configIds.add(o.id);
        this.configCategory.set(String(o.category ?? o.id).toLowerCase(), o.id);
      }
      this.mapper.applyConfigOptions(res.configOptions);
    }
  }

  private async onAgentRequest(peer: JsonRpcPeer, method: string, p: any): Promise<unknown> {
    switch (method) {
      case "session/request_permission": {
        // After Stop, ACP requires pending and late permission requests to be answered "cancelled".
        if (this.cancelling) return { outcome: { outcome: "cancelled" } };
        const tc = p.toolCall ?? {};
        const detail = Array.isArray(tc.content) && tc.content.length ? toolOutputText(tc.content) : tc.rawInput ? JSON.stringify(tc.rawInput, null, 2) : undefined;
        const res = await this.ctx.ask({
          kind: "permission",
          request: {
            requestId: tc.toolCallId ?? `perm-${Date.now()}`,
            title: tc.title ?? "Allow this action?",
            toolName: tc.kind,
            detail,
            input: tc.rawInput,
            options: (p.options ?? []).map((o: any) => ({ id: o.optionId, label: o.name, kind: o.kind ?? "other" })),
          },
        });
        if (res.kind !== "permission" || this.cancelling) return { outcome: { outcome: "cancelled" } };
        return { outcome: { outcome: "selected", optionId: res.optionId } };
      }
      case "fs/read_text_file": {
        const text = await fs.readFile(p.path, "utf8");
        if (p.line == null && p.limit == null) return { content: text };
        const lines = text.split("\n");
        const start = Math.max(0, (p.line ?? 1) - 1);
        return { content: lines.slice(start, p.limit != null ? start + p.limit : undefined).join("\n") };
      }
      case "fs/write_text_file": {
        // Tracked so Close can wait for a write already under way instead of returning before it lands.
        const write = (async () => {
          await fs.mkdir(path.dirname(p.path), { recursive: true });
          if (this.peer !== peer || this.closed) throw new Error("This session has ended");
          await fs.writeFile(p.path, p.content ?? "", "utf8");
        })();
        this.writes.add(write);
        try {
          await write;
        } finally {
          this.writes.delete(write);
        }
        return null;
      }
      case "terminal/create":
        return this.createTerminal(peer, p);
      case "terminal/output": {
        const t = this.term(peer, p.terminalId);
        return { output: decodeTail(t.buf), truncated: t.truncated, exitStatus: t.exitStatus ?? null };
      }
      case "terminal/wait_for_exit":
        return await this.term(peer, p.terminalId).exit;
      case "terminal/kill":
        killTree(this.term(peer, p.terminalId).proc);
        return null;
      case "terminal/release": {
        const t = this.terminals.get(p.terminalId);
        if (t && t.peer === peer) {
          killTree(t.proc);
          this.terminals.delete(p.terminalId);
        }
        return null;
      }
      case "elicitation/create": {
        const res = await this.ctx.ask({
          kind: "question",
          request: { requestId: `elicit-${Date.now()}`, title: p.message, questions: [{ id: "response", question: p.message ?? "", options: [], allowsText: true }] },
        });
        if (res.kind !== "question") return { action: "decline" };
        return { action: "accept", content: { response: res.answers.response } };
      }
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
  }

  private term(peer: JsonRpcPeer, id: string): Terminal {
    const t = this.terminals.get(id);
    if (!t || t.peer !== peer) throw new Error(`Unknown terminal ${id}`);
    return t;
  }

  private createTerminal(peer: JsonRpcPeer, p: any): { terminalId: string } {
    const env = { ...this.ctx.env };
    for (const e of p.env ?? []) env[e.name] = e.value;
    const args: string[] = p.args ?? [];
    const proc = spawnOwned(p.command, args, { cwd: p.cwd ?? this.ctx.cwd, env, shell: args.length === 0 });
    proc.stdin?.end();
    const id = `term-${++this.termSeq}`;
    const limit = typeof p.outputByteLimit === "number" && Number.isFinite(p.outputByteLimit) ? Math.max(0, Math.floor(p.outputByteLimit)) : 1_000_000;
    let resolveExit!: (v: { exitCode: number | null; signal: string | null }) => void;
    const t: Terminal = { proc, peer, buf: Buffer.alloc(0), limit, truncated: false, exit: new Promise((r) => (resolveExit = r)) };
    // The limit is in bytes (ACP); output is cut from the start, on a character boundary when decoded.
    const push = (b: Buffer) => {
      const next = Buffer.concat([t.buf, b]);
      if (next.length > t.limit) {
        t.buf = next.subarray(next.length - t.limit);
        t.truncated = true;
      } else t.buf = next;
    };
    proc.stdout?.on("data", push);
    proc.stderr?.on("data", push);
    proc.on("exit", (code, signal) => {
      t.exitStatus = { exitCode: code, signal };
      resolveExit(t.exitStatus);
    });
    proc.on("error", (e) => {
      push(Buffer.from(`\n${e.message}`));
      t.exitStatus = { exitCode: 127, signal: null };
      resolveExit(t.exitStatus);
    });
    this.terminals.set(id, t);
    return { terminalId: id };
  }

  refuseSend(): string | undefined {
    if (this.signingIn()) return "Signing in";
    if (!this.ready || !this.peer || !this.sessionId) return "Agent is not ready";
    if (this.turnActive) return "Agent is busy";
    return undefined;
  }

  /** What the agent said it takes in its initialize answer (promptCapabilities); text and resource links always. */
  media(): MediaSupport {
    const pc = this.caps?.promptCapabilities ?? {};
    return { image: pc.image === true, audio: pc.audio === true, embedded: pc.embeddedContext === true };
  }

  async send(text: string, images?: ImageAttachment[]): Promise<void> {
    const refused = this.refuseSend();
    if (refused) throw new Error(refused);
    const peer = this.peer!;
    const prompt: any[] = [];
    for (const att of images ?? []) prompt.push(acpBlock(att, this.ctx.cwd));
    prompt.push({ type: "text", text });
    const started = Date.now();
    let stop: string | undefined;
    let failure: unknown;
    this.turnActive = true;
    this.cancelling = false;
    this.mapper.breakStream();
    this.ctx.patchSummary({ status: "running" });
    try {
      const res: any = await peer.request("session/prompt", { sessionId: this.sessionId, prompt });
      stop = res?.stopReason;
    } catch (e) {
      failure = e;
    } finally {
      this.turnActive = false;
    }
    if (peer !== this.peer || this.closed) return; // torn down meanwhile: the exit notice covers it
    this.mapper.breakStream();
    if (this.cancelling || stop === "cancelled") this.mapper.cancelOpenTools();
    if (failure && isAuthError(failure)) {
      // Refused before the agent took the prompt (sign-in needed): the caller still owns it, and the
      // manager records the failure and the resulting state.
      throw failure;
    }
    if (failure) {
      this.ctx.upsert({ type: "notice", id: `err-${Date.now()}`, level: "error", text: errorText(failure), at: Date.now() });
      // Marks the turn as failed (for example in a nested session's report to its parent).
      this.ctx.upsert({ type: "result", id: `result-${Date.now()}`, isError: true, durationMs: Date.now() - started, at: Date.now() });
    } else
      this.ctx.upsert({
        type: "result",
        id: `result-${Date.now()}`,
        text: stop && stop !== "end_turn" ? stop.replace(/_/g, " ") : undefined,
        isError: stop === "refusal",
        durationMs: Date.now() - started,
        at: Date.now(),
      });
    this.ctx.patchSummary({ status: peer.isClosed ? "closed" : "idle" });
  }

  signingIn(): boolean {
    // Also true while reconnecting after a sign-in, so late answers are never treated as chat.
    return this.inSignIn && !this.closed;
  }

  async interrupt(): Promise<void> {
    if (this.inSignIn) {
      // Stop cancels the sign-in, including the reconnect after it.
      this.loginCancelled = true;
      const login = this.login;
      killTree(login?.proc);
      login?.cancel();
      killTree(this.child);
      return;
    }
    if (this.sessionId && this.turnActive) {
      this.cancelling = true;
      this.peer?.notify("session/cancel", { sessionId: this.sessionId });
    }
  }

  private live(): JsonRpcPeer {
    if (!this.peer || !this.sessionId || this.closed) throw new Error(`${this.ctx.profile.name} is not running`);
    return this.peer;
  }

  /**
   * Config writes run one at a time, and each reply (which carries the whole options snapshot) is
   * published as it arrives, so the latest successful write is always the one shown.
   */
  private configChain: Promise<unknown> = Promise.resolve();

  private requestConfig(configId: string, value: string): Promise<Published> {
    const run = async (): Promise<Published> => {
      const res: any = await this.live().request("session/set_config_option", { sessionId: this.sessionId, configId, value }, { timeoutMs: SET_TIMEOUT });
      if (!res?.configOptions || this.closed) return undefined;
      this.mapper.applyConfigOptions(res.configOptions);
      return "published";
    };
    const p = this.configChain.then(run, run);
    this.configChain = p.catch(() => undefined);
    return p;
  }

  private async setByCategory(category: string, value: string, legacy: () => Promise<unknown>): Promise<Published> {
    const configId = this.configCategory.get(category);
    if (configId) return this.requestConfig(configId, value);
    await legacy();
  }

  setModel(model: string): Promise<Published> {
    return this.setByCategory("model", model, () => this.live().request("session/set_model", { sessionId: this.sessionId, modelId: model }, { timeoutMs: SET_TIMEOUT }));
  }

  setMode(requested: string): Promise<Published> {
    let mode = requested;
    if (requested === "auto" && !this.mapper.advertisedModes.some((m) => m.id === "auto")) {
      // This vendor's own mode for "auto"; without one the CLI's configuration stays as it is.
      const native = this.mapper.autoMode();
      if (!native) return Promise.reject(new Error(`${this.ctx.profile.name} has no auto mode`));
      mode = native.id;
    }
    return this.setByCategory("mode", mode, () => this.live().request("session/set_mode", { sessionId: this.sessionId, modeId: mode }, { timeoutMs: SET_TIMEOUT }));
  }

  async setEffort(effort: string): Promise<Published> {
    const id = this.configCategory.get("thought_level") ?? this.configCategory.get("effort") ?? this.configCategory.get("reasoning_effort");
    if (!id) throw new Error(`${this.ctx.profile.name} does not expose an effort setting`);
    return this.setConfig(id, effort);
  }

  setConfig(configId: string, value: string): Promise<Published> {
    return this.requestConfig(configId, value);
  }

  async close(): Promise<void> {
    this.closed = true;
    const login = this.login;
    killTree(login?.proc);
    login?.cancel();
    const peer = this.peer;
    const child = this.child;
    try {
      // Graceful close is bounded; the process is killed whether or not the agent answers.
      if (peer && this.sessionId && this.caps.sessionCapabilities?.close) await peer.request("session/close", { sessionId: this.sessionId }, { timeoutMs: CLOSE_TIMEOUT }).catch(() => undefined);
    } finally {
      this.retire(peer);
      for (const t of this.terminals.values()) killTree(t.proc);
      this.terminals.clear();
      killTree(child);
      // Let file writes the agent already started finish (bounded) before Close returns.
      if (this.writes.size) await Promise.race([Promise.allSettled([...this.writes]), new Promise((r) => setTimeout(r, CLOSE_TIMEOUT))]);
    }
  }
}

/** What session/new reported as current, kept from the model probe so naming defaults costs no extra session. */
const probedDefaults = new Map<string, AgentDefaults>();
const defaultsKey = (profile: AgentProfile, env: Record<string, string>, cwd: string) => JSON.stringify([profile, env, cwd]);

/** Exported for tests: the current model, mode and effort from a session/new answer. */
export function acpDefaults(res: any): AgentDefaults {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const out: AgentDefaults = {};
  const model = str(res?.models?.currentModelId);
  const mode = str(res?.modes?.currentModeId);
  if (model) out.model = model;
  if (mode) out.mode = mode;
  for (const o of Array.isArray(res?.configOptions) ? res.configOptions : []) {
    const cat = String(o?.category ?? o?.id ?? "").toLowerCase();
    const value = str(o?.currentValue ?? o?.value);
    if (!value) continue;
    if (cat === "model") out.model ??= value;
    else if (cat === "mode") out.mode ??= value;
    else if (cat === "thought_level" || cat === "effort" || cat === "reasoning_effort") out.effort ??= value;
  }
  return out;
}

export const acpDriver: Driver = {
  create: (ctx) => new AcpSession(ctx),
  async listModels(profile, env, cwd, onSession) {
    const { child, peer } = connect(profile, env, cwd);
    try {
      await initialize(peer);
      const res: any = await peer.request("session/new", { cwd, mcpServers: [] }, { timeoutMs: SETUP_TIMEOUT });
      if (typeof res?.sessionId === "string" && res.sessionId) onSession?.(res.sessionId);
      const key = defaultsKey(profile, env, cwd);
      probedDefaults.delete(key);
      probedDefaults.set(key, acpDefaults(res));
      // Bounded: one entry per agent, folder and environment recently asked about.
      while (probedDefaults.size > 64) probedDefaults.delete(probedDefaults.keys().next().value!);
      const models = (res?.models?.availableModels ?? []).map((m: any) => ({ id: m.modelId, label: m.name ?? m.modelId, description: m.description }));
      if (models.length) return models;
      const opt = (res?.configOptions ?? []).find((o: any) => String(o.category ?? o.id).toLowerCase() === "model");
      return opt ? flattenOptions(opt.options) : [];
    } finally {
      killTree(child);
    }
  },
  async defaults(profile, env, cwd) {
    return probedDefaults.get(defaultsKey(profile, env, cwd)) ?? {};
  },
};

/** Library servers as ACP MCP server entries: remote ones natively where the agent supports the transport, else HTTP ones through a stdio bridge. */
export function libraryMcp(servers: ResolvedMcp[], caps: any): unknown[] {
  const pairs = (o: Record<string, string>) => Object.entries(o).map(([name, value]) => ({ name, value }));
  return servers.flatMap((m): unknown[] => {
    if (m.transport === "stdio") return [{ name: m.name, command: m.command, args: m.args, env: pairs(m.env) }];
    if (caps?.mcpCapabilities?.[m.transport]) return [{ type: m.transport, name: m.name, url: m.url, headers: pairs(m.headers) }];
    // The bridge speaks streamable HTTP only; a legacy SSE server needs the agent's own support.
    if (m.transport !== "http") return [];
    const b = remoteBridge(m.url, m.headers);
    return [{ name: m.name, command: b.command, args: b.args, env: pairs(b.env) }];
  });
}

/** Somnio's session tools as an ACP MCP server entry: HTTP where the agent supports it, stdio otherwise. */
export function somnioMcp(mcp: DriverContext["mcp"], caps: any): unknown[] {
  if (!mcp) return [];
  const pairs = (o: Record<string, string>) => Object.entries(o).map(([name, value]) => ({ name, value }));
  if (caps?.mcpCapabilities?.http) return [{ type: "http", name: mcp.name, url: mcp.url, headers: pairs(mcp.headers) }];
  return [{ name: mcp.name, command: mcp.stdio.command, args: mcp.stdio.args, env: pairs(mcp.stdio.env) }];
}

/** An attachment as an ACP content block: image, audio, or an embedded resource (text for a text file, else blob). */
export function acpBlock(att: ImageAttachment, cwd: string): Record<string, unknown> {
  const kind = mediaKind(att.mediaType);
  if (kind === "image" || kind === "audio") return { type: kind, data: att.data, mimeType: att.mediaType };
  const file = att.placed ? path.resolve(cwd, att.placed) : path.join(cwd, path.basename(att.name || "attachment"));
  const uri = pathToFileURL(file).href;
  const textual = /^text\/|^application\/(json|xml|yaml|x-yaml|javascript|typescript|toml|x-sh)/i.test(att.mediaType);
  if (textual) return { type: "resource", resource: { uri, mimeType: att.mediaType, text: Buffer.from(att.data, "base64").toString("utf8") } };
  return { type: "resource", resource: { uri, mimeType: att.mediaType, blob: att.data } };
}
