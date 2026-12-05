import fs from "node:fs";
import path from "node:path";

import type { ChoiceOption, ImageAttachment, PermissionOption, TranscriptItem, UserResponse } from "@somnio/protocol";

import { resolveCommand } from "../proc.js";
import { describeTool, toolOutputText } from "../toolinfo.js";
import { argsToFlagMap, AsyncQueue, errorText, type Driver, type DriverContext, type DriverSession, type Sink } from "./types.js";

/** Claude Code's own permission modes (as of the CLI the user has installed; free text is accepted too). */
export const CLAUDE_MODES: ChoiceOption[] = [
  { id: "default", label: "Ask before edits", description: "Prompt for anything not already allowed" },
  { id: "acceptEdits", label: "Accept edits", description: "Auto-approve file edits" },
  { id: "plan", label: "Plan mode", description: "Read-only until a plan is approved" },
  { id: "auto", label: "Auto", description: "A classifier approves or asks" },
  { id: "dontAsk", label: "Don't ask", description: "Deny anything not pre-approved" },
  { id: "bypassPermissions", label: "Bypass permissions", description: "Run everything without asking" },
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

  constructor(private readonly ctx: Pick<DriverContext, "upsert" | "appendText" | "patchSummary" | "child" | "getItem" | "setOptions" | "sessionId">) {}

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
      case "tool_progress":
        return;
      default:
        return;
    }
  }

  private onSystem(msg: any): void {
    if (msg.subtype === "init") {
      this.ctx.patchSummary({ nativeId: msg.session_id, model: msg.model, mode: msg.permissionMode, status: "idle" });
      const commands = Array.isArray(msg.slash_commands) ? msg.slash_commands.map((name: string) => ({ name })) : [];
      if (commands.length) this.ctx.setOptions({ commands });
    } else if (msg.subtype === "compact_boundary") {
      this.ctx.upsert({ type: "notice", id: msg.uuid ?? `compact-${Date.now()}`, level: "info", text: "Conversation compacted", at: Date.now() });
    } else if (msg.subtype === "api_retry" || msg.subtype === "api_error") {
      this.ctx.upsert({ type: "notice", id: msg.uuid ?? `retry-${Date.now()}`, level: "warning", text: msg.message ?? `API retry (${msg.attempt ?? "?"})`, at: Date.now() });
    } else if (msg.subtype === "status" && msg.permissionMode) {
      this.ctx.patchSummary({ mode: msg.permissionMode });
    } else if (msg.subtype === "local_command_output" && msg.content) {
      this.ctx.upsert({ type: "assistant", id: msg.uuid ?? `local-${Date.now()}`, text: String(msg.content), at: Date.now() });
    } else if (msg.subtype === "informational" && msg.content) {
      this.ctx.upsert({ type: "notice", id: msg.uuid ?? `info-${Date.now()}`, level: "info", text: String(msg.content), at: Date.now() });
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
    if (ev.delta?.type === "text_delta") sink.appendText(id, "assistant", ev.delta.text);
    else if (ev.delta?.type === "thinking_delta") sink.appendText(id, "thinking", ev.delta.thinking);
  }

  private onAssistant(msg: any): void {
    const parent: string | null = msg.parent_tool_use_id ?? null;
    const sink = this.sinkFor(parent);
    const m = msg.message ?? {};
    const content: any[] = Array.isArray(m.content) ? m.content : [];
    content.forEach((block, index) => {
      const id = `${m.id ?? msg.uuid}:${index}`;
      if (block.type === "text") {
        if (block.text) sink.upsert({ type: "assistant", id, text: block.text, at: Date.now() });
      } else if (block.type === "thinking" || block.type === "redacted_thinking") {
        if (block.thinking) sink.upsert({ type: "thinking", id, text: block.thinking, at: Date.now() });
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

  private onUser(msg: any): void {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type !== "tool_result") continue;
      const tool = this.tools.get(block.tool_use_id);
      if (!tool) continue;
      const sink = this.toolSink.get(block.tool_use_id) ?? this.ctx;
      const updated = { ...tool, status: block.is_error ? ("error" as const) : ("done" as const), output: toolOutputText(block.content) };
      this.tools.set(tool.id, updated);
      sink.upsert(updated);
      if (tool.kind === "agent") {
        this.toolSink.get(`child:${tool.id}`)?.patchSummary({ status: block.is_error ? "error" : "closed", live: false });
      }
    }
  }

  private onResult(msg: any): void {
    this.ctx.upsert({
      type: "result",
      id: msg.uuid ?? `result-${Date.now()}`,
      text: msg.subtype === "success" ? undefined : msg.result ?? msg.subtype,
      isError: !!msg.is_error,
      costUsd: msg.total_cost_usd,
      durationMs: msg.duration_ms,
      turns: msg.num_turns,
      at: Date.now(),
    });
    this.ctx.patchSummary({ status: "idle" });
  }
}

class ClaudeSession implements DriverSession {
  private input = new AsyncQueue<any>();
  private query: any = null;
  private mapper: ClaudeMapper;
  private abort = new AbortController();

  constructor(private readonly ctx: DriverContext) {
    this.mapper = new ClaudeMapper(ctx);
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
      systemPrompt: { type: "preset", preset: "claude_code" },
      canUseTool: (toolName: string, input: Record<string, unknown>, opts: any) => this.canUseTool(toolName, input, opts),
      stderr: (data: string) => ctx.log(data.trimEnd()),
      extraArgs: argsToFlagMap(ctx.profile.args ?? []),
    };
    if (executable) options.pathToClaudeCodeExecutable = executable;
    // Somnio's session tools (nested sessions, messaging), next to the user's own MCP servers.
    if (ctx.mcp) options.mcpServers = { [ctx.mcp.name]: { type: "http", url: ctx.mcp.url, headers: ctx.mcp.headers } };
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
        models: (models as any[]).map((m) => ({ id: m.value, label: m.displayName || m.value, description: m.description })),
        commands: (commands as any[]).map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint })),
        modes: CLAUDE_MODES,
        efforts: efforts.size ? [...efforts].map((e) => ({ id: e, label: e })) : CLAUDE_EFFORTS,
      });
    } catch (e) {
      this.ctx.log(`could not read Claude options: ${errorText(e)}`);
    }
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.query) this.mapper.handle(msg);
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
          detail: opts?.decisionReason ? `${detail}\n\n${opts.decisionReason}` : detail,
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

  async send(text: string, images?: ImageAttachment[]): Promise<void> {
    const content: any[] = [];
    for (const img of images ?? []) content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
    content.push({ type: "text", text });
    this.ctx.patchSummary({ status: "running" });
    this.input.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: this.ctx.resumeNativeId ?? "" });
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

  async close(): Promise<void> {
    this.input.end();
    this.abort.abort();
  }
}

function alwaysLabel(suggestions: any[]): string {
  const rules = suggestions.flatMap((s) => (s.type === "addRules" ? s.rules ?? [] : []));
  if (rules.length) {
    const r = rules[0];
    return `Always allow ${r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName}`;
  }
  const mode = suggestions.find((s) => s.type === "setMode");
  if (mode) return `Allow and switch to ${mode.mode}`;
  const dirs = suggestions.find((s) => s.type === "addDirectories");
  if (dirs) return `Always allow in ${dirs.directories?.[0] ?? "directory"}`;
  return "Always allow";
}

export const claudeDriver: Driver = {
  create: (ctx) => new ClaudeSession(ctx),
};
