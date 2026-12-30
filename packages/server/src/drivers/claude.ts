import fs from "node:fs";
import path from "node:path";

import { mediaKind } from "@somnio/protocol";
import type { AgentDefaults, AgentHarness, ChoiceOption, ContextUsage, ImageAttachment, MediaSupport, PermissionOption, TranscriptItem, UserResponse } from "@somnio/protocol";

import { probeVersion, resolveCommand } from "../proc.js";
import { spawnOnThread } from "../thread-spawn.js";
import { COMPACTED, isClaudeCompactSummary, liveCompaction, type CompactionPart } from "../compaction.js";
import { claudeDefaults, claudeSettingsLayers, type Layer } from "./claudeDefaults.js";
import { describeTool, isCopyPlaceholder, toolOutputText } from "../toolinfo.js";
import { narrationIndexes } from "./narration.js";
import { argsToFlagMap, AsyncQueue, errorText, type Driver, type DriverContext, type DriverSession, type Sink } from "./types.js";

/** Claude Code's own permission modes (as of the CLI the user has installed; free text is accepted too). */
export const CLAUDE_MODES: ChoiceOption[] = [
  { id: "default", label: "Ask", description: "Prompt for anything not already allowed" },
  { id: "acceptEdits", label: "Accept edits", description: "Auto-approve file edits" },
  { id: "plan", label: "Plan", description: "Read-only until a plan is approved" },
  { id: "auto", label: "Auto", description: "A classifier approves or asks" },
  { id: "dontAsk", label: "Don't ask", description: "Deny anything not pre-approved" },
  { id: "bypassPermissions", label: "Bypass", description: "Run everything without asking" },
];

const CLAUDE_EFFORTS: ChoiceOption[] = ["low", "medium", "high", "xhigh", "max"].map((e) => ({ id: e, label: e }));

/** Pick the Claude Code executable the SDK should launch, or undefined to use the SDK's bundled one. */
export function claudeExecutable(command: string, env: Record<string, string>): string | undefined {
  const resolved = resolveCommand(command, env);
  if (!resolved) return undefined;
  if (/\.(cmd|bat|ps1)$/i.test(resolved)) {
    // npm shim on Windows: launch the package's JS entry directly instead.
    const dir = path.dirname(resolved);
    for (const rel of ["node_modules/@anthropic-ai/claude-code/cli.js", "node_modules/@anthropic-ai/claude-code/cli.mjs"]) {
      const p = path.join(dir, rel);
      if (fs.existsSync(p)) return p;
    }
    return undefined;
  }
  return resolved;
}

type SdkModule = typeof import("@anthropic-ai/claude-agent-sdk");
let sdkPromise: Promise<SdkModule> | null = null;
function loadSdk(): Promise<SdkModule> {
  sdkPromise ??= import("@anthropic-ai/claude-agent-sdk");
  return sdkPromise;
}

/** Turns Claude Agent SDK messages into Somnio transcript items. Exported for tests. */
export class ClaudeMapper {
  private tools = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  private toolSink = new Map<string, Sink>();
  /** Current streaming message id per parent (""=top level). */
  private streamMsg = new Map<string, string>();
  /**
   * Item ids streamed for each message, by kind. The final message can number its blocks
   * differently from the stream (a streamed thinking block left out of it, or one message per
   * block), so a final block takes the streamed item of its kind that holds the same text.
   */
  private streamed = new Map<string, { assistant: string[]; thinking: string[]; claimed: Set<string>; extra: Map<string, string> }>();

  /** Each subagent's latest reply text, by the Agent tool call that started it. */
  private childText = new Map<string, string>();
  /** Background task id -> the Agent tool call that started it. */
  private taskTools = new Map<string, string>();

  /** A prompt was sent and its result has not arrived: `init` (which the SDK emits on the first prompt) must not end the turn. */
  turnOpen = false;

  /**
   * The SDK's total_cost_usd is a running total for the whole query (all turns), so a turn's own
   * price is the change since the last result. A resumed session's first total also carries the
   * turns before it, so that turn's own price is unknown.
   */
  private lastTotal: number | undefined;

  constructor(
    private readonly ctx: Pick<DriverContext, "upsert" | "appendText" | "patchSummary" | "child" | "getItem" | "setOptions" | "sessionId">,
    private readonly resumed = false
  ) {}

  private sinkFor(parentToolId: string | null | undefined): Sink {
    if (!parentToolId) return this.ctx;
    const known = this.toolSink.get(`child:${parentToolId}`);
    if (known) return known;
    const parentTool = this.tools.get(parentToolId);
    const child = this.ctx.child(parentToolId, {
      title: parentTool?.title ?? "Subagent",
      parentToolId,
    });
    this.toolSink.set(`child:${parentToolId}`, child);
    return child;
  }

  handle(msg: any): void {
    switch (msg.type) {
      case "system":
        return this.onSystem(msg);
      case "stream_event":
        return this.onStream(msg);
      case "assistant":
        return this.onAssistant(msg);
      case "user":
        return this.onUser(msg);
      case "result":
        return this.onResult(msg);
      case "tool_use_summary":
        return this.onToolSummary(msg);
      case "tool_progress":
        return;
      default:
        return;
    }
  }

  private onSystem(msg: any): void {
    if (msg.subtype === "init") {
      this.ctx.patchSummary({ nativeId: msg.session_id, model: msg.model, mode: msg.permissionMode, ...(this.turnOpen ? {} : { status: "idle" as const }) });
      const commands = Array.isArray(msg.slash_commands) ? msg.slash_commands.map((name: string) => ({ name })) : [];
      if (commands.length) this.ctx.setOptions({ commands });
    } else if (msg.subtype === "compact_boundary") {
      this.compaction({ id: msg.uuid ?? `compact-${Date.now()}`, text: COMPACTED, at: Date.now() });
    } else if (msg.subtype === "api_retry" || msg.subtype === "api_error") {
      this.ctx.upsert({ type: "notice", id: msg.uuid ?? `retry-${Date.now()}`, level: "warning", text: msg.message ?? `API retry (${msg.attempt ?? "?"})`, at: Date.now() });
    } else if (msg.subtype === "status" && msg.permissionMode) {
      this.ctx.patchSummary({ mode: msg.permissionMode });
    } else if (msg.subtype === "local_command_output" && msg.content) {
      this.ctx.upsert({ type: "assistant", id: msg.uuid ?? `local-${Date.now()}`, text: String(msg.content), at: Date.now() });
    } else if (msg.subtype === "task_started" || msg.subtype === "task_updated" || msg.subtype === "task_notification") {
      this.onTask(msg);
    } else if (msg.subtype === "informational" && msg.content) {
      this.ctx.upsert({ type: "notice", id: msg.uuid ?? `info-${Date.now()}`, level: "info", text: String(msg.content), at: Date.now() });
    }
  }

  /** Background task events: a background subagent's state, which its own tool result can't tell. */
  private onTask(msg: any): void {
    if (msg.task_id && msg.tool_use_id) this.taskTools.set(msg.task_id, msg.tool_use_id);
    const toolId: string | undefined = msg.tool_use_id ?? this.taskTools.get(msg.task_id);
    if (!toolId || this.tools.get(toolId)?.kind !== "agent") return;
    const child = this.toolSink.get(`child:${toolId}`);
    const raw = msg.subtype === "task_started" ? "running" : msg.subtype === "task_updated" ? msg.patch?.status : msg.status;
    if (!child || typeof raw !== "string") return;
    if (msg.subtype === "task_started" && typeof msg.task_id === "string") child.patchSummary({ nativeId: `agent-${msg.task_id}` });
    const status = raw === "running" || raw === "pending" ? "running" : raw === "failed" || raw === "error" ? "error" : raw === "completed" || raw === "killed" || raw === "stopped" || raw === "cancelled" ? "closed" : undefined;
    // A background subagent's report, when its own last message never reached the stream.
    const report = typeof msg.summary === "string" ? msg.summary.trim() : "";
    if (msg.subtype === "task_notification" && report && msg.summary_is_report !== false && this.childText.get(toolId)?.trim() !== report) {
      child.upsert({ type: "assistant", id: `${toolId}:report`, text: report, at: Date.now() });
      this.childText.set(toolId, report);
    }
    if (status) child.patchSummary({ status, live: false });
    if (status && status !== "running") this.taskTools.delete(msg.task_id);
  }

  /** Claude Code's one-line label for the calls before it (CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES). */
  private onToolSummary(msg: any): void {
    const summary = typeof msg.summary === "string" ? msg.summary.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    if (!summary || !Array.isArray(msg.preceding_tool_use_ids)) return;
    for (const id of msg.preceding_tool_use_ids) {
      const tool = typeof id === "string" ? this.tools.get(id) : undefined;
      if (!tool) continue;
      // The call's latest state, which a result may have changed since this map was filled.
      const sink = this.toolSink.get(id) ?? this.ctx;
      const cur = sink.getItem(id);
      const updated = { ...(cur?.type === "tool" ? cur : tool), summary };
      this.tools.set(id, updated);
      sink.upsert(updated);
    }
  }

  private onStream(msg: any): void {
    const ev = msg.event;
    const parent = msg.parent_tool_use_id ?? "";
    if (!ev) return;
    if (ev.type === "message_start") {
      this.streamMsg.set(parent, ev.message?.id ?? msg.uuid);
      return;
    }
    if (ev.type !== "content_block_delta") return;
    const mid = this.streamMsg.get(parent) ?? msg.uuid;
    const id = `${mid}:${ev.index}`;
    const sink = this.sinkFor(parent || null);
    const kind = ev.delta?.type === "text_delta" ? "assistant" : ev.delta?.type === "thinking_delta" ? "thinking" : null;
    if (!kind) return;
    let seen = this.streamed.get(mid);
    if (!seen) {
      this.streamed.set(mid, (seen = { assistant: [], thinking: [], claimed: new Set(), extra: new Map() }));
      // Only recent messages can still be finalized.
      if (this.streamed.size > 64) this.streamed.delete(this.streamed.keys().next().value!);
    }
    if (!seen[kind].includes(id)) seen[kind].push(id);
    sink.appendText(id, kind, kind === "assistant" ? ev.delta.text : ev.delta.thinking);
  }

  private onAssistant(msg: any): void {
    const parent: string | null = msg.parent_tool_use_id ?? null;
    if (!parent) this.compactId = undefined;
    const sink = this.sinkFor(parent);
    const m = msg.message ?? {};
    const content: any[] = Array.isArray(m.content) ? m.content : [];
    if (parent) {
      // A subagent's own model and window use, which its card and the side pane show.
      const u = m.usage;
      const used = u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0) : 0;
      const p: { model?: string; context?: { used: number } } = {};
      if (typeof m.model === "string" && m.model && m.model !== "<synthetic>") p.model = m.model;
      if (used > 0) p.context = { used };
      if (p.model || p.context) sink.patchSummary(p);
    }
    const seen = m.id ? this.streamed.get(m.id) : undefined;
    // Each final block takes one streamed item of its kind: an untaken one holding its text, else a
    // taken one holding it (the same block sent again), else the first untaken one. A block with
    // nothing left gets its own id, kept per text and occurrence so a repeat lands on it again.
    const occurrence = new Map<string, number>();
    // Items taken by this message's earlier blocks: two identical blocks never share one.
    const takenNow = new Set<string>();
    const match = (kind: "assistant" | "thinking", text: string, fallback: string): string => {
      if (!seen) return fallback;
      const textOf = (sid: string) => {
        const it = sink.getItem(sid);
        return it && (it.type === "assistant" || it.type === "thinking") ? it.text : undefined;
      };
      const free = seen[kind].filter((x) => !seen.claimed.has(x));
      const sid = free.find((x) => textOf(x) === text) ?? seen[kind].find((x) => seen.claimed.has(x) && !takenNow.has(x) && textOf(x) === text) ?? free[0];
      if (sid) {
        seen.claimed.add(sid);
        takenNow.add(sid);
        return sid;
      }
      const n = occurrence.get(`${kind}\n${text}`) ?? 0;
      occurrence.set(`${kind}\n${text}`, n + 1);
      const key = `${kind}\n${n}\n${text}`;
      let own = seen.extra.get(key);
      if (!own) seen.extra.set(key, (own = `${fallback.slice(0, fallback.lastIndexOf(":"))}:final:${seen.extra.size}`));
      return own;
    };
    // Progress updates between tool calls arrive as thinking blocks; they are reply text.
    const narration = narrationIndexes(content, msg.narration_block_indexes);
    content.forEach((block, index) => {
      const id = `${m.id ?? msg.uuid}:${index}`;
      if (block.type === "text") {
        const sid = match("assistant", block.text ?? "", id);
        if (block.text) sink.upsert({ type: "assistant", id: sid, text: block.text, at: Date.now() });
        if (block.text && parent) this.childText.set(parent, block.text);
      } else if (block.type === "thinking" || block.type === "redacted_thinking") {
        const sid = match("thinking", block.thinking ?? "", id);
        if (block.thinking && narration.has(index)) {
          sink.upsert({ type: "assistant", id: sid, text: block.thinking, at: Date.now() });
          if (parent) this.childText.set(parent, block.thinking);
        } else if (block.thinking) sink.upsert({ type: "thinking", id: sid, text: block.thinking, at: Date.now() });
      } else if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") {
        const { title, kind } = describeTool(block.name, block.input);
        const item: Extract<TranscriptItem, { type: "tool" }> = {
          type: "tool",
          id: block.id,
          name: block.name,
          title,
          kind,
          input: block.input,
          status: "running",
          at: Date.now(),
        };
        this.tools.set(block.id, item);
        this.toolSink.set(block.id, sink);
        if (kind === "agent") {
          const child = this.ctx.child(block.id, { title, parentToolId: block.id, model: block.input?.model });
          this.toolSink.set(`child:${block.id}`, child);
          item.childSessionId = child.sessionId;
          child.patchSummary({ status: "running" });
          const prompt = block.input?.prompt;
          if (typeof prompt === "string" && !child.getItem(`${block.id}:prompt`)) {
            child.upsert({ type: "user", id: `${block.id}:prompt`, text: prompt, at: Date.now() });
          }
        }
        if (block.name === "TodoWrite" && Array.isArray(block.input?.todos)) {
          sink.upsert({
            type: "plan",
            id: `plan:${sink.sessionId}`,
            entries: block.input.todos.map((t: any) => ({ content: t.content ?? t.activeForm ?? "", status: t.status ?? "pending" })),
            at: Date.now(),
          });
        }
        sink.upsert({ ...item });
      }
    });
    if (msg.error) {
      sink.upsert({ type: "notice", id: `${msg.uuid}:error`, level: "error", text: `${msg.error}`, at: Date.now() });
    }
  }

  /** The compaction notice upserted last, while nothing has been said since. */
  private compactId: string | undefined;

  /** A compaction's marker or continuity summary, merged into one notice. */
  private compaction(part: CompactionPart): void {
    const notice = liveCompaction(this.compactId ? this.ctx.getItem(this.compactId) : undefined, part);
    this.compactId = notice.id;
    this.ctx.upsert(notice);
  }

  private onUser(msg: any): void {
    const content = msg.message?.content;
    if (!msg.parent_tool_use_id) {
      const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n") : "";
      if (text && isClaudeCompactSummary(msg, text)) return this.compaction({ id: msg.uuid ?? `compact-${Date.now()}`, text: COMPACTED, at: Date.now(), summary: text });
    }
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type !== "tool_result") continue;
      const tool = this.tools.get(block.tool_use_id);
      if (!tool) continue;
      // A resumed copy of another session: its filler for a call with no recorded result is not a result.
      if (isCopyPlaceholder(block)) continue;
      const sink = this.toolSink.get(block.tool_use_id) ?? this.ctx;
      const updated = { ...tool, status: block.is_error ? ("error" as const) : ("done" as const), output: toolOutputText(block.content) };
      this.tools.set(tool.id, updated);
      sink.upsert(updated);
      if (tool.kind === "agent") {
        const r = msg.tool_use_result;
        // The subagent's own id names its transcript (subagents/agent-<id>.jsonl), which history lists.
        const model = { ...(typeof r?.resolvedModel === "string" && r.resolvedModel ? { model: r.resolvedModel } : {}), ...(typeof r?.agentId === "string" && r.agentId ? { nativeId: `agent-${r.agentId}` } : {}) };
        // A subagent launched in the background keeps working after its tool returns; task events end it.
        const background = !block.is_error && (r?.isAsync === true || r?.status === "async_launched");
        this.toolSink.get(`child:${tool.id}`)?.patchSummary(background ? { status: "running", ...model } : { status: block.is_error ? "error" : "closed", live: false, ...model });
      }
    }
  }

  private turnCost(total: unknown): { costUsd?: number; sessionCostUsd?: number } {
    if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return {};
    const prev = this.lastTotal;
    this.lastTotal = total;
    // A lower total means the running total restarted (/clear).
    if (prev === undefined) return this.resumed ? { sessionCostUsd: total } : { costUsd: total, sessionCostUsd: total };
    return { costUsd: total >= prev ? total - prev : total, sessionCostUsd: total };
  }

  private onResult(msg: any): void {
    this.ctx.upsert({
      type: "result",
      id: msg.uuid ?? `result-${Date.now()}`,
      text: msg.subtype === "success" ? undefined : msg.result ?? msg.subtype,
      isError: !!msg.is_error,
      ...this.turnCost(msg.total_cost_usd),
      durationMs: msg.duration_ms,
      turns: msg.num_turns,
      at: Date.now(),
    });
    this.turnOpen = false;
    this.ctx.patchSummary({ status: "idle" });
  }
}

/**
 * The CLI flags from the agent's args, plus summarized thinking display unless the args pick one.
 * Newer models default to "omitted", which returns every thinking block empty: the reasoning and
 * the progress updates written between tool calls alike. Only the display is set, so the CLI's
 * own config still decides whether and how much the model thinks.
 */
export function claudeExtraArgs(args: string[], displaySupported = true): Record<string, string | null> {
  const flags = argsToFlagMap(args);
  if (displaySupported && !("thinking-display" in flags) && flags.thinking !== "disabled") flags["thinking-display"] = "summarized";
  return flags;
}

/** Claude Code added --thinking-display in 2.1.94; older CLIs refuse to start with an unknown flag. */
const THINKING_DISPLAY_SINCE = [2, 1, 94];
const displayProbe = new Map<string, Promise<boolean>>();

/** Whether a version string ("2.1.337 (Claude Code)") is at least THINKING_DISPLAY_SINCE. */
export function versionHasThinkingDisplay(version: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const v = m.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== THINKING_DISPLAY_SINCE[i]) return v[i]! > THINKING_DISPLAY_SINCE[i]!;
  return true;
}

/** The SDK's bundled CLI always has the flag; the user's own CLI is asked for its version once per path and mtime. */
/**
 * On Windows the SDK starts Claude Code from a worker thread: claude.exe takes ~0.7 s to start, all of
 * it on the calling thread, which the desktop app's window shares. `hostSpawn` is the SDK's own spawn
 * hook (same pipes, stderr and exit handling as its built-in spawn); an SDK without it ignores it.
 */
export function withQuietSpawn(options: Record<string, unknown>): void {
  if (process.platform !== "win32") return;
  options.hostSpawn = (command: string, args: string[], o: { cwd?: string; env?: Record<string, string | undefined>; signal?: AbortSignal }) => spawnOnThread(command, args, { cwd: o.cwd, env: o.env, signal: o.signal });
}

async function thinkingDisplaySupported(executable: string | undefined, env: Record<string, string>): Promise<boolean> {
  if (!executable) return true;
  let key = executable;
  try {
    key += `:${fs.statSync(executable).mtimeMs}`;
  } catch {
    // Unreadable: probe anyway; the probe's own failure answers no.
  }
  let p = displayProbe.get(key);
  if (!p) {
    const js = /\.(c?js|mjs)$/i.test(executable);
    p = probeVersion(js ? process.execPath : executable, env, js ? [executable, "--version"] : ["--version"]).then(versionHasThinkingDisplay, () => false);
    displayProbe.set(key, p);
  }
  return p;
}

/** The SDK system prompt for a harness: Claude Code's own, with the harness text appended, or the harness text alone. */
export function claudeSystemPrompt(h: AgentHarness | undefined): string | { type: "preset"; preset: "claude_code"; append?: string } {
  const text = h?.systemPrompt?.trim();
  if (text && h?.systemPromptMode === "replace") return text;
  return text ? { type: "preset", preset: "claude_code", append: text } : { type: "preset", preset: "claude_code" };
}

class ClaudeSession implements DriverSession {
  private input = new AsyncQueue<any>();
  private query: any = null;
  private mapper: ClaudeMapper;
  private abort = new AbortController();
  private reported?: { used: number; max?: number };
  /** Harness reminders by prompt text, for prompts the prompt hook has not seen yet. */
  private reminders = new Map<string, string>();

  constructor(private readonly ctx: DriverContext) {
    this.mapper = new ClaudeMapper(ctx, !!ctx.resumeNativeId);
  }

  async start(): Promise<void> {
    const sdk = await loadSdk();
    const { ctx } = this;
    const executable = claudeExecutable(ctx.profile.command, ctx.env);
    const options: Record<string, unknown> = {
      cwd: ctx.cwd,
      env: ctx.env,
      abortController: this.abort,
      includePartialMessages: true,
      settingSources: ["user", "project", "local"],
      systemPrompt: claudeSystemPrompt(ctx.profile.harness),
      canUseTool: (toolName: string, input: Record<string, unknown>, opts: any) => this.canUseTool(toolName, input, opts),
      stderr: (data: string) => ctx.log(data.trimEnd()),
      extraArgs: claudeExtraArgs(ctx.profile.args ?? [], await thinkingDisplaySupported(executable, ctx.env)),
    };
    const h = ctx.profile.harness;
    const allow = (h?.allowTools ?? []).map((t) => t.trim()).filter(Boolean);
    const deny = (h?.denyTools ?? []).map((t) => t.trim()).filter(Boolean);
    if (allow.length) options.allowedTools = allow;
    if (deny.length) options.disallowedTools = deny;
    // Harness reminders reach Claude through its own prompt hook, as context beside the prompt.
    if (h?.reminders?.length) {
      options.hooks = {
        UserPromptSubmit: [
          {
            hooks: [
              async (input: any) => {
                const prompt = typeof input?.prompt === "string" ? input.prompt : "";
                const context = this.reminders.get(prompt);
                this.reminders.delete(prompt);
                return context ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } } : {};
              },
            ],
          },
        ],
      };
    }
    if (executable) options.pathToClaudeCodeExecutable = executable;
    withQuietSpawn(options);
    // Somnio's session tools (nested sessions, messaging), next to the user's own MCP servers.
    const servers: Record<string, unknown> = {};
    // Library servers first, so Somnio's own server always keeps its name.
    for (const m of ctx.library?.servers ?? []) servers[m.name] = m.transport === "stdio" ? { type: "stdio", command: m.command, args: m.args, env: m.env } : { type: m.transport, url: m.url, headers: m.headers };
    if (ctx.mcp) servers[ctx.mcp.name] = { type: "http", url: ctx.mcp.url, headers: ctx.mcp.headers };
    if (Object.keys(servers).length) options.mcpServers = servers;
    // Library plugins (and its standalone skills as one plugin), loaded natively.
    if (ctx.library?.plugins.length) options.plugins = ctx.library.plugins.map((p) => ({ type: "local", path: p }));
    if (ctx.model) options.model = ctx.model;
    if (ctx.mode) options.permissionMode = ctx.mode;
    if (ctx.mode === "bypassPermissions") options.allowDangerouslySkipPermissions = true;
    if (ctx.effort) options.effort = ctx.effort;
    if (ctx.resumeNativeId) {
      options.resume = ctx.resumeNativeId;
      if (ctx.fork) options.forkSession = true;
    }
    this.query = sdk.query({ prompt: this.input, options: options as any });
    void this.pump();
    void this.loadOptions();
  }

  private async loadOptions(): Promise<void> {
    try {
      const [models, commands] = await Promise.all([this.query.supportedModels().catch(() => []), this.query.supportedCommands().catch(() => [])]);
      const efforts = new Set<string>();
      for (const m of models as any[]) for (const e of m.supportedEffortLevels ?? []) efforts.add(e);
      this.ctx.setOptions({
        models: (models as any[]).map(modelRow),
        commands: (commands as any[]).map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint })),
        modes: CLAUDE_MODES,
        efforts: efforts.size ? [...efforts].map((e) => ({ id: e, label: e })) : CLAUDE_EFFORTS,
        ...(this.ctx.effort ? {} : { current: { effort: resolveDefaults(this.ctx.env, this.ctx.cwd, (models as any[]).map(modelRow), this.ctx.profile.args, this.ctx.model).effort } }),
      });
    } catch (e) {
      this.ctx.log(`could not read Claude options: ${errorText(e)}`);
    }
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.query) {
        this.mapper.handle(msg);
        if (msg?.type === "result" && !msg.parent_tool_use_id) void this.contextUsage().catch(() => undefined);
      }
      this.ctx.patchSummary({ status: "closed", live: false });
    } catch (e) {
      if (this.abort.signal.aborted) return;
      this.ctx.upsert({ type: "notice", id: `err-${Date.now()}`, level: "error", text: errorText(e), at: Date.now() });
      this.ctx.patchSummary({ status: "error", live: false, error: errorText(e) });
    }
  }

  private async canUseTool(toolName: string, input: Record<string, unknown>, opts: any): Promise<any> {
    const toolUseID: string | undefined = opts?.toolUseID;
    if (toolName === "AskUserQuestion" && Array.isArray((input as any).questions)) {
      const questions = ((input as any).questions as any[]).map((q, i) => ({
        id: q.question ?? `q${i}`,
        header: q.header,
        question: q.question ?? "",
        options: (q.options ?? []).map((o: any) => ({ label: o.label, description: o.description })),
        multiSelect: !!q.multiSelect,
        allowsText: true,
      }));
      const res = await this.ctx.ask({ kind: "question", request: { requestId: toolUseID ?? `q-${Date.now()}`, questions } });
      if (res.kind !== "question") return { behavior: "deny", message: "The user dismissed the question.", toolUseID };
      return { behavior: "allow", updatedInput: { ...input, answers: res.answers }, toolUseID };
    }

    const suggestions: any[] = Array.isArray(opts?.suggestions) ? opts.suggestions : [];
    let options: PermissionOption[];
    if (toolName === "ExitPlanMode") {
      options = [
        { id: "plan_accept_edits", label: "Yes, and auto-accept edits", kind: "allow_always" },
        { id: "plan_default", label: "Yes, and manually approve edits", kind: "allow_once" },
        { id: "deny", label: "No, keep planning", kind: "reject_once" },
      ];
    } else {
      options = [{ id: "allow", label: "Allow once", kind: "allow_once" }];
      if (suggestions.length) options.push({ id: "allow_always", label: alwaysLabel(suggestions), kind: "allow_always" });
      options.push({ id: "deny", label: "Deny", kind: "reject_once" });
    }
    const { title } = describeTool(toolName, input);
    const detail =
      toolName === "ExitPlanMode"
        ? String((input as any).plan ?? "")
        : typeof (input as any).command === "string"
          ? (input as any).command
          : JSON.stringify(input, null, 2);
    const res: UserResponse = await this.ctx.ask(
      {
        kind: "permission",
        request: {
          requestId: toolUseID ?? `perm-${Date.now()}`,
          title: opts?.title ?? (toolName === "ExitPlanMode" ? "Approve this plan?" : `Allow ${title}?`),
          toolName,
          detail,
          reason: opts?.decisionReason || undefined,
          input,
          options,
          allowsMessage: true,
        },
      }
    );
    if (res.kind !== "permission") return { behavior: "deny", message: "The user cancelled.", interrupt: true, toolUseID };
    switch (res.optionId) {
      case "allow":
        return { behavior: "allow", updatedInput: input, toolUseID };
      case "allow_always":
        return { behavior: "allow", updatedInput: input, updatedPermissions: suggestions, toolUseID };
      case "plan_accept_edits":
        this.ctx.patchSummary({ mode: "acceptEdits" });
        return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }], toolUseID };
      case "plan_default":
        this.ctx.patchSummary({ mode: "default" });
        return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }], toolUseID };
      default:
        return { behavior: "deny", message: res.message || "The user denied this action.", toolUseID };
    }
  }

  /**
   * Images and PDFs go as the Messages API's image and document blocks. A request holds 32 MB, base64
   * included, so a PDF above 24 MB of bytes can't go that way: it is saved for the agent to open. So is
   * an image above what one image block holds.
   */
  media(): MediaSupport {
    return claudeMedia(this.ctx.env, claudeSettingsLayers(this.ctx.env, this.ctx.cwd));
  }

  /** A queued message goes with priority "later": should a steered turn still be running, it waits for that turn to end. */
  async send(text: string, images?: ImageAttachment[], context?: string, opts?: { later?: boolean }): Promise<void> {
    this.push(text, images, context, opts?.later ? { priority: "later" } : {});
  }

  /**
   * Priority "now" from the person: Claude Code moves work that can go on in the background there and
   * Claude reads the message in this turn; otherwise it stops the turn and Claude reads it next.
   */
  async steer(text: string, images?: ImageAttachment[], context?: string): Promise<void> {
    this.push(text, images, context, { priority: "now", origin: { kind: "human" } });
  }

  private push(text: string, images: ImageAttachment[] | undefined, context: string | undefined, extra: Record<string, unknown> = {}): void {
    // Taken by the prompt hook, which sees the prompt's text.
    if (context) {
      this.reminders.set(text, context);
      if (this.reminders.size > 50) this.reminders.delete(this.reminders.keys().next().value!);
    }
    const content: any[] = [];
    for (const img of images ?? []) content.push(claudeBlock(img));
    content.push({ type: "text", text });
    this.mapper.turnOpen = true;
    this.ctx.patchSummary({ status: "running" });
    this.input.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: this.ctx.resumeNativeId ?? "", ...extra });
  }

  async interrupt(): Promise<void> {
    await this.query?.interrupt();
  }

  async setModel(model: string): Promise<void> {
    // The manager publishes the choice once it knows this answer is the latest one.
    await this.query?.setModel(model || undefined);
  }

  async setMode(mode: string): Promise<void> {
    await this.query?.setPermissionMode(mode);
  }

  async setEffort(effort: string): Promise<void> {
    await this.query?.applyFlagSettings({ effortLevel: effort || null });
  }

  async setConfig(configId: string, value: string): Promise<void> {
    let parsed: unknown = value;
    try {
      parsed = JSON.parse(value);
    } catch {
      /* keep string */
    }
    await this.query?.applyFlagSettings({ [configId]: parsed });
  }

  /** Claude Code's own /context breakdown (the cheap form, from the last response's usage). Also refreshes the meter. */
  async contextUsage(): Promise<ContextUsage | undefined> {
    if (!this.query?.getContextUsage) return undefined;
    const usage = claudeContext(await this.query.getContextUsage({ detail: "summary" }));
    if (usage && (usage.used !== this.reported?.used || usage.max !== this.reported?.max)) {
      this.reported = { used: usage.used, max: usage.max };
      this.ctx.patchSummary({ context: this.reported });
    }
    return usage;
  }

  async close(): Promise<void> {
    this.input.end();
    this.abort.abort();
  }
}

/** Map the SDK's get_context_usage answer. Deferred rows sit outside the window and are left out. Exported for tests. */
export function claudeContext(r: any): ContextUsage | undefined {
  if (!r || typeof r.totalTokens !== "number") return undefined;
  const categories = (Array.isArray(r.categories) ? r.categories : [])
    .filter((c: any) => c && typeof c.tokens === "number" && c.kind !== "deferred" && !c.isDeferred)
    .map((c: any) => ({ ...(c.id ? { id: String(c.id) } : {}), name: String(c.name ?? c.id ?? ""), tokens: c.tokens, kind: c.kind === "free" || c.kind === "buffer" ? c.kind : "used" }));
  return { used: r.totalTokens, max: typeof r.maxTokens === "number" && r.maxTokens > 0 ? r.maxTokens : undefined, model: r.model || undefined, categories };
}

function alwaysLabel(suggestions: any[]): string {
  const rules = suggestions.flatMap((s) => (s.type === "addRules" ? s.rules ?? [] : []));
  if (rules.length) {
    const r = rules[0];
    return `Always allow ${r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName}`;
  }
  const mode = suggestions.find((s) => s.type === "setMode");
  if (mode) return `Allow and switch to ${CLAUDE_MODES.find((m) => m.id === mode.mode)?.label ?? mode.mode}`;
  const dirs = suggestions.find((s) => s.type === "addDirectories");
  if (dirs) return `Always allow in ${dirs.directories?.[0] ?? "directory"}`;
  return "Always allow";
}

/** Claude Code's model aliases, offered when the CLI can't be asked. */
const CLAUDE_ALIASES: ChoiceOption[] = [
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
];

/** A supportedModels() row as a picker option, keeping the concrete model an alias resolves to. */
function modelRow(m: any): ChoiceOption {
  const id = String(m.value);
  const resolved = typeof m.resolvedModel === "string" && m.resolvedModel && m.resolvedModel !== id ? m.resolvedModel : undefined;
  return { id, label: String(m.displayName || m.value), ...(m.description ? { description: String(m.description) } : {}), ...(resolved ? { resolved } : {}) };
}

/** Claude's effective defaults; flags in the agent profile's args (and a picked model) win over settings files. */
function resolveDefaults(env: Record<string, string>, cwd: string, models: ChoiceOption[], args: string[] | undefined, model?: string): AgentDefaults {
  const flags = argsToFlagMap(args ?? []);
  const flag = (k: string) => (typeof flags[k] === "string" && flags[k] ? String(flags[k]) : undefined);
  const d = claudeDefaults(claudeSettingsLayers(env, cwd), env, models, model || flag("model"));
  const envEffort = env.CLAUDE_CODE_EFFORT_LEVEL?.trim();
  return { ...d, mode: flag("permission-mode") || d.mode, effort: (!envEffort && flag("effort")) || d.effort };
}

export const claudeDriver: Driver = {
  create: (ctx) => new ClaudeSession(ctx),
  /** Ask the installed CLI for its models without sending anything: start it, read the list, stop it. */
  async listModels(profile, env, cwd) {
    const sdk = await loadSdk();
    const abort = new AbortController();
    const input = new AsyncQueue<any>();
    const options: Record<string, unknown> = { cwd, env, abortController: abort, settingSources: ["user", "project", "local"], extraArgs: argsToFlagMap(profile.args ?? []) };
    const executable = claudeExecutable(profile.command, env);
    if (executable) options.pathToClaudeCodeExecutable = executable;
    withQuietSpawn(options);
    let timer: NodeJS.Timeout | undefined;
    try {
      const q: any = sdk.query({ prompt: input, options: options as any });
      const models: any[] = await Promise.race([q.supportedModels(), new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error("timeout")), 20_000)))]);
      const list = (models ?? []).filter((m) => m?.value).map(modelRow);
      return list.length ? list : CLAUDE_ALIASES;
    } catch {
      return CLAUDE_ALIASES;
    } finally {
      clearTimeout(timer);
      input.end();
      abort.abort();
    }
  },
  async defaults(profile, env, cwd, models) {
    return resolveDefaults(env, cwd, models, profile.args);
  },
};

/** An attachment as a Messages API content block: an image, or a PDF as a document. */
export function claudeBlock(att: ImageAttachment): Record<string, unknown> {
  if (mediaKind(att.mediaType) === "image") return { type: "image", source: { type: "base64", media_type: att.mediaType, data: att.data } };
  return { type: "document", source: { type: "base64", media_type: "application/pdf", data: att.data }, ...(att.name ? { title: att.name } : {}) };
}

/**
 * A variable as Claude Code sees it: an `env` block in its settings files (Somnio's home for user
 * settings, the project's, managed) overrides the shell, the highest-precedence file winning.
 */
export function claudeEnvVar(name: string, env: Record<string, string | undefined>, layers: Layer[] = []): string | undefined {
  for (let i = layers.length - 1; i >= 0; i--) {
    const v = layers[i]!.data?.env?.[name];
    if (v !== undefined && v !== null) return String(v);
  }
  return env[name];
}

/**
 * What the Messages API takes in one block, in bytes before base64 (which adds a third): an image of up
 * to 10 MB encoded (5 MB on Amazon Bedrock), a PDF within the 32 MB request. The docs' MB is decimal.
 */
export function claudeMedia(env: Record<string, string | undefined>, layers: Layer[] = []): MediaSupport {
  const bedrock = (claudeEnvVar("CLAUDE_CODE_USE_BEDROCK", env, layers) ?? "").trim();
  const encoded = (bedrock && !/^(0|false|no|off)$/i.test(bedrock) ? 5 : 10) * 1_000_000;
  return { image: true, pdf: true, limit: { image: Math.floor((encoded * 3) / 4), pdf: 24 * 1024 * 1024 } };
}
