import type { ChildProcess } from "node:child_process";

import type { AgentDefaults, AgentProfile, ChoiceOption, ConfigOption, ImageAttachment, MediaSupport, TranscriptItem } from "@somnio/protocol";

import { JsonRpcPeer } from "../jsonrpc.js";
import { killTree, spawnAgent } from "../proc.js";
import { describeTool, toolOutputText } from "../toolinfo.js";
import { errorText, type Driver, type DriverContext, type DriverSession, type Sink } from "./types.js";
import { CODEX_COMPACTED, liveCompaction } from "../compaction.js";

const VERSION = "0.1.40";

/** Codex approval presets, mirroring the CLI's own /approvals choices. Free text "policy:sandbox" works too. */
export const CODEX_MODES: ChoiceOption[] = [
  { id: "read-only", label: "Read only", description: "on-request approvals, read-only sandbox" },
  { id: "auto", label: "Auto", description: "on-request approvals, workspace-write sandbox" },
  { id: "untrusted", label: "Untrusted", description: "ask for anything not trusted, workspace-write" },
  { id: "never-sandboxed", label: "Never ask", description: "never ask, workspace-write sandbox" },
  { id: "full-access", label: "Full access", description: "never ask, no sandbox" },
];

const APPROVALS: ChoiceOption[] = ["untrusted", "on-request", "never"].map((id) => ({ id, label: id }));
const SANDBOXES: ChoiceOption[] = ["read-only", "workspace-write", "danger-full-access"].map((id) => ({ id, label: id }));

export function codexModeToPolicy(mode: string | undefined): { approval?: string; sandbox?: string } {
  switch (mode) {
    case undefined:
    case "":
      return {};
    case "read-only":
      return { approval: "on-request", sandbox: "read-only" };
    case "auto":
      return { approval: "on-request", sandbox: "workspace-write" };
    case "untrusted":
      return { approval: "untrusted", sandbox: "workspace-write" };
    case "never-sandboxed":
      return { approval: "never", sandbox: "workspace-write" };
    case "full-access":
      return { approval: "never", sandbox: "danger-full-access" };
    default: {
      const [approval, sandbox] = mode.split(":");
      return { approval: approval || undefined, sandbox: sandbox || undefined };
    }
  }
}

export function sandboxPolicy(sandbox: string): unknown {
  switch (sandbox) {
    case "danger-full-access":
      return { type: "dangerFullAccess" };
    case "read-only":
      return { type: "readOnly", networkAccess: false };
    case "external-sandbox":
      return { type: "externalSandbox", networkAccess: "restricted" };
    default:
      return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  }
}

const SETUP_TIMEOUT = 120_000;

/** Spawns synchronously so the caller owns the child before any await. */
function spawnAppServer(profile: AgentProfile, env: Record<string, string>, cwd: string): { child: ChildProcess; peer: JsonRpcPeer } {
  const child = spawnAgent(profile.command, [...profile.args, "app-server"], { cwd, env });
  const peer = new JsonRpcPeer(child, { omitJsonrpcField: true, label: profile.name });
  return { child, peer };
}

async function initializeAppServer(peer: JsonRpcPeer): Promise<void> {
  await peer.request(
    "initialize",
    {
      clientInfo: { name: "somnio", title: "Somnio", version: VERSION },
      capabilities: { experimentalApi: true, requestAttestation: false },
    },
    { timeoutMs: SETUP_TIMEOUT }
  );
  peer.notify("initialized");
}

async function listCodexModels(peer: JsonRpcPeer): Promise<{ models: ChoiceOption[]; efforts: ChoiceOption[] }> {
  const models: ChoiceOption[] = [];
  const efforts = new Map<string, ChoiceOption>();
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const res: any = await peer.request("model/list", { cursor, includeHidden: true, limit: 100 });
    for (const m of res?.data ?? []) {
      models.push({ id: m.model ?? m.id, label: m.displayName || m.model, description: m.description });
      for (const e of m.supportedReasoningEfforts ?? []) {
        const id = typeof e === "string" ? e : e.reasoningEffort ?? e.effort ?? e.id;
        if (id) efforts.set(id, { id, label: id, description: typeof e === "object" ? e.description : undefined });
      }
    }
    cursor = res?.nextCursor ?? null;
    if (!cursor) break;
  }
  return { models, efforts: [...efforts.values()] };
}

/** Maps Codex app-server notifications to transcript items. Exported for tests. */
export class CodexMapper {
  mainThreadId: string | null = null;
  private childSinks = new Map<string, Sink>();
  currentTurnId: string | null = null;
  /** Messages Somnio sent and already echoed, whose Codex userMessage items are skipped. */
  pendingEchoes = 0;
  private echoed = new Set<string>();

  constructor(private readonly ctx: DriverContext) {}

  sinkFor(threadId: string | undefined): Sink {
    if (!threadId || !this.mainThreadId || threadId === this.mainThreadId) return this.ctx;
    let s = this.childSinks.get(threadId);
    if (!s) {
      s = this.ctx.child(threadId, { title: "Subagent", nativeId: threadId });
      this.childSinks.set(threadId, s);
    }
    return s;
  }

  itemToTranscript(item: any): TranscriptItem | null {
    const at = item.startedAtMs ?? Date.now();
    switch (item.type) {
      case "userMessage": {
        const text = (item.content ?? []).map((c: any) => (c.type === "text" ? c.text : c.type === "mention" ? `@${c.name}` : "")).join("");
        return { type: "user", id: item.id, text, at };
      }
      case "agentMessage":
        return { type: "assistant", id: item.id, text: item.text ?? "", at };
      case "reasoning": {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join("\n\n");
        return text ? { type: "thinking", id: item.id, text, at } : null;
      }
      case "plan":
        return { type: "assistant", id: item.id, text: item.text ?? "", at };
      case "commandExecution":
        return {
          type: "tool",
          id: item.id,
          name: "shell",
          title: item.command ?? "command",
          kind: "execute",
          input: { command: item.command, cwd: item.cwd },
          output: item.aggregatedOutput ?? undefined,
          status: toolStatus(item.status),
          at,
        };
      case "fileChange":
        return {
          type: "tool",
          id: item.id,
          name: "apply_patch",
          title: `Edit ${(item.changes ?? []).map((c: any) => c.path).join(", ")}`,
          kind: "edit",
          input: item.changes,
          output: (item.changes ?? []).map((c: any) => c.diff).join("\n"),
          status: toolStatus(item.status),
          locations: (item.changes ?? []).map((c: any) => c.path),
          at,
        };
      case "mcpToolCall":
        return {
          type: "tool",
          id: item.id,
          name: `mcp__${item.server}__${item.tool}`,
          title: `${item.server} · ${item.tool}`,
          kind: "other",
          input: item.arguments,
          output: item.error ? toolOutputText(item.error) : item.result ? toolOutputText(item.result.content ?? item.result) : undefined,
          status: item.error ? "error" : toolStatus(item.status),
          at,
        };
      case "dynamicToolCall":
        return {
          type: "tool",
          id: item.id,
          name: item.tool,
          ...describeTool(item.tool, item.arguments),
          input: item.arguments,
          output: item.contentItems ? toolOutputText(item.contentItems) : undefined,
          status: item.success === false ? "error" : toolStatus(item.status),
          at,
        };
      case "webSearch":
        return { type: "tool", id: item.id, name: "web_search", title: `Search the web: ${item.query ?? ""}`, kind: "fetch", input: item, status: "done", at };
      case "collabAgentToolCall": {
        const child = (item.receiverThreadIds ?? [])[0];
        return {
          type: "tool",
          id: item.id,
          name: `agent.${item.tool}`,
          title: item.prompt ? `Subagent: ${String(item.prompt).slice(0, 80)}` : `Subagent ${item.tool}`,
          kind: "agent",
          input: { prompt: item.prompt, model: item.model },
          output: Object.values(item.agentsStates ?? {})
            .map((s: any) => s?.message)
            .filter(Boolean)
            .join("\n"),
          status: toolStatus(item.status),
          childSessionId: child ? this.sinkFor(child).sessionId : undefined,
          at,
        };
      }
      case "contextCompaction":
        return liveCompaction(undefined, { id: item.id, text: CODEX_COMPACTED, at });
      case "imageView":
        return { type: "tool", id: item.id, name: "view_image", title: `View ${item.path}`, kind: "read", status: "done", at };
      case "enteredReviewMode":
      case "exitedReviewMode":
        return { type: "notice", id: item.id, level: "info", text: item.type === "enteredReviewMode" ? "Review started" : "Review finished", at };
      default:
        return null;
    }
  }

  onNotification(method: string, p: any): void {
    const sink = this.sinkFor(p?.threadId);
    switch (method) {
      case "thread/started": {
        const t = p.thread;
        if (t?.parentThreadId && t.id !== this.mainThreadId) {
          const child = this.ctx.child(t.id, { title: t.preview || "Subagent", nativeId: t.id, model: t.model ?? undefined });
          this.childSinks.set(t.id, child);
          child.patchSummary({ status: "running" });
        }
        return;
      }
      case "turn/started":
        if (sink === this.ctx) this.currentTurnId = p.turn?.id ?? null;
        sink.patchSummary({ status: "running" });
        return;
      case "turn/completed": {
        if (sink === this.ctx) this.currentTurnId = null;
        const turn = p.turn ?? {};
        if (turn.status === "failed" && turn.error) {
          sink.upsert({ type: "notice", id: `err-turn-${turn.id}`, level: "error", text: turn.error.message ?? "Turn failed", at: Date.now() });
        }
        sink.upsert({ type: "result", id: `turn-${turn.id}`, isError: turn.status === "failed", text: turn.status === "interrupted" ? "Interrupted" : undefined, durationMs: turn.durationMs ?? undefined, at: Date.now() });
        sink.patchSummary({ status: "idle" });
        return;
      }
      case "item/started":
      case "item/completed": {
        const t = this.itemToTranscript(p.item);
        if (!t) return;
        if (t.type === "user") {
          // Somnio already echoed the user's message under the client id.
          if (method === "item/started" && p.item.clientId && sink.getItem(p.item.clientId)) return;
          // Codex doesn't carry Somnio's id, so a message Somnio sent comes back once more under Codex's id.
          if (this.echoed.has(t.id)) {
            if (method === "item/completed") this.echoed.delete(t.id);
            return;
          }
          if (sink === this.ctx && this.pendingEchoes > 0) {
            this.pendingEchoes--;
            if (method === "item/started") this.echoed.add(t.id);
            return;
          }
        }
        if ((t.type === "assistant" || t.type === "thinking") && method === "item/started" && !t.text) return;
        // A compaction is running until its item completes (an interrupted turn leaves it so).
        if (t.type === "notice" && t.compaction && method === "item/started") t.compacting = true;
        const prev = sink.getItem(t.id);
        if (t.type === "tool" && !t.output && prev?.type === "tool") t.output = prev.output;
        if ((t.type === "assistant" || t.type === "thinking") && !t.text && prev && (prev.type === "assistant" || prev.type === "thinking")) return;
        sink.upsert(t);
        return;
      }
      case "item/agentMessage/delta":
        sink.appendText(p.itemId, "assistant", p.delta ?? "");
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        sink.appendText(p.itemId, "thinking", p.delta ?? "");
        return;
      case "item/reasoning/summaryPartAdded":
        sink.appendText(p.itemId, "thinking", "\n\n");
        return;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        sink.appendText(p.itemId, "tool-output", p.delta ?? "");
        return;
      case "turn/plan/updated":
        sink.upsert({
          type: "plan",
          id: `plan:${sink.sessionId}`,
          entries: (p.plan ?? []).map((s: any) => ({ content: s.step, status: s.status === "inProgress" ? "in_progress" : s.status === "completed" ? "completed" : "pending" })),
          at: Date.now(),
        });
        return;
      case "thread/name/updated":
        if (p.name || p.threadName) sink.patchSummary({ title: p.name ?? p.threadName });
        return;
      case "error":
        if (!p.willRetry) sink.upsert({ type: "notice", id: p.turnId ? `err-turn-${p.turnId}` : `err-${Date.now()}`, level: "error", text: p.error?.message ?? "Codex error", at: Date.now() });
        else sink.upsert({ type: "notice", id: `retry-${p.turnId}`, level: "warning", text: `Retrying: ${p.error?.message ?? ""}`, at: Date.now() });
        return;
      case "warning":
        sink.upsert({ type: "notice", id: `warn-${Date.now()}`, level: "warning", text: p.message ?? JSON.stringify(p), at: Date.now() });
        return;
      case "thread/tokenUsage/updated": {
        // The last request's tokens are what the window holds now.
        const u = p.tokenUsage;
        const used = u?.last?.totalTokens;
        if (typeof used === "number") sink.patchSummary({ context: { used, max: typeof u.modelContextWindow === "number" && u.modelContextWindow > 0 ? u.modelContextWindow : undefined } });
        return;
      }
      case "model/rerouted":
        if (p.toModel ?? p.model) sink.patchSummary({ model: p.toModel ?? p.model });
        return;
      default:
        return;
    }
  }
}

function toolStatus(s: string | undefined): "pending" | "running" | "done" | "error" {
  switch (s) {
    case "completed":
      return "done";
    case "failed":
    case "declined":
      return "error";
    case "inProgress":
      return "running";
    default:
      return "running";
  }
}

class CodexSession implements DriverSession {
  private child?: ChildProcess;
  private peer?: JsonRpcPeer;
  private mapper: CodexMapper;
  private threadId: string | null = null;
  private model?: string;
  private effort?: string;
  /** The approval policy and sandbox the thread runs with: picked, else what Codex reports (its config, or a resumed thread's saved ones). */
  private approval?: string;
  private sandbox?: string;
  /** Set once the user picks an approval policy; until then turns take the thread's own. */
  private approvalPicked = false;
  /** Set once the user picks a sandbox mid-session; until then turns inherit the thread's full policy (writable roots, network). */
  private sandboxPicked = false;
  private extraConfig: Record<string, unknown> = {};
  private closed = false;

  constructor(private readonly ctx: DriverContext) {
    this.mapper = new CodexMapper(ctx);
    this.model = ctx.model || undefined;
    this.effort = ctx.effort || undefined;
    const pol = codexModeToPolicy(ctx.mode);
    this.approval = pol.approval;
    this.sandbox = pol.sandbox;
    this.approvalPicked = pickable(pol.approval);
  }

  async start(): Promise<void> {
    const { ctx } = this;
    if (this.closed) throw new Error(`${ctx.profile.name} was closed`);
    const { child, peer } = spawnAppServer(ctx.profile, ctx.env, ctx.cwd);
    this.child = child;
    this.peer = peer;
    const check = () => {
      if (this.closed) throw new Error(`${ctx.profile.name} was closed`);
      if (peer.isClosed) throw new Error(`${ctx.profile.name} exited while starting`);
    };
    peer.on("stderr", (t: string) => ctx.log(t.trimEnd()));
    peer.on("close", (err: Error) => {
      if (this.closed || this.peer !== peer) return;
      ctx.patchSummary({ status: "closed", live: false });
      if (err && this.threadId && !/SIGTERM|null/.test(err.message)) ctx.upsert({ type: "notice", id: `exit-${Date.now()}`, level: "warning", text: err.message, at: Date.now() });
    });
    peer.onNotification((m, p) => {
      if (!this.closed) this.mapper.onNotification(m, p);
    });
    peer.onRequest((m, p) => {
      if (this.closed) throw new Error("This session has ended");
      return this.onServerRequest(m, p);
    });
    await initializeAppServer(peer);
    check();

    const threadParams: Record<string, unknown> = { cwd: ctx.cwd };
    if (this.model) threadParams.model = this.model;
    if (this.approval && this.approvalPicked) threadParams.approvalPolicy = this.approval;
    if (this.sandbox) threadParams.sandbox = this.sandbox;
    // Harness system prompt: Codex's base instructions replaced, or developer instructions added to them.
    const sys = ctx.profile.harness?.systemPrompt?.trim();
    if (sys) threadParams[ctx.profile.harness?.systemPromptMode === "replace" ? "baseInstructions" : "developerInstructions"] = sys;
    // Somnio's session tools (nested sessions, messaging), added to the user's own MCP servers.
    const config: Record<string, unknown> = {};
    // Library servers: stdio as they are, streamable HTTP through codex's own client. Codex has no legacy SSE transport.
    for (const m of ctx.library?.servers ?? []) {
      if (m.transport === "sse") {
        ctx.log(`MCP server ${m.name} uses SSE, which Codex does not support; left out`);
        continue;
      }
      config[`mcp_servers.${m.name}`] = m.transport === "stdio" ? { command: m.command, args: m.args, env: m.env } : { url: m.url, http_headers: m.headers };
    }
    if (ctx.mcp) config[`mcp_servers.${ctx.mcp.name}`] = { command: ctx.mcp.stdio.command, args: ctx.mcp.stdio.args, env: ctx.mcp.stdio.env };
    if (Object.keys(config).length) threadParams.config = config;
    const opts = { timeoutMs: SETUP_TIMEOUT };
    let res: any;
    if (ctx.resumeNativeId) {
      res = ctx.fork
        ? await peer.request("thread/fork", { threadId: ctx.resumeNativeId, ...threadParams }, opts)
        : await peer.request("thread/resume", { threadId: ctx.resumeNativeId, ...threadParams, excludeTurns: true }, opts);
      if (ctx.fork && (!res?.thread?.id || res.thread.id === ctx.resumeNativeId)) throw new Error(`${ctx.profile.name} did not create a separate fork`);
    } else {
      res = await peer.request("thread/start", { ...threadParams, threadSource: "somnio" }, opts);
    }
    check();
    this.threadId = res.thread.id;
    this.mapper.mainThreadId = res.thread.id;
    this.model = res.model ?? this.model;
    // Effort goes with each turn: one picked for the session wins over the config's default that the thread reports.
    this.effort = ctx.effort || (res.reasoningEffort ?? this.effort);
    // What the thread runs with: a new thread Codex's config (or the pick), a resumed one its saved permissions.
    this.approval = approvalName(res.approvalPolicy) ?? this.approval;
    this.sandbox = res.sandbox?.type ? sandboxModeOf(res.sandbox.type) : this.sandbox;
    ctx.patchSummary({ nativeId: res.thread.id, model: this.model, effort: this.effort ?? undefined, mode: presetFor(this.approval, this.sandbox), status: "idle" });
    this.publishConfig();
    void this.loadModels();
  }

  private publishConfig(): void {
    const config: ConfigOption[] = [
      { id: "approval", label: "Approval policy", value: this.approval ?? "", options: APPROVALS },
      { id: "sandbox", label: "Sandbox", value: this.sandbox ?? "", options: SANDBOXES },
    ];
    this.ctx.setOptions({ modes: CODEX_MODES, config });
  }

  private async loadModels(): Promise<void> {
    try {
      const { models, efforts } = await listCodexModels(this.peer!);
      this.ctx.setOptions({ models, efforts });
    } catch (e) {
      this.ctx.log(`model/list failed: ${errorText(e)}`);
    }
    try {
      const res: any = await this.peer!.request("skills/list", { cwds: [this.ctx.cwd] });
      const skills = (res?.data ?? []).flatMap((d: any) => d.skills ?? []);
      if (skills.length) this.ctx.setOptions({ commands: skills.map((s: any) => ({ name: `$${s.name}`, description: s.description })) });
    } catch {
      /* optional */
    }
  }

  private async onServerRequest(method: string, p: any): Promise<unknown> {
    const sink = this.mapper.sinkFor(p?.threadId);
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "execCommandApproval": {
        const command = p.command ?? (Array.isArray(p.command) ? p.command.join(" ") : "");
        const options = [
          { id: "accept", label: "Allow once", kind: "allow_once" },
          { id: "acceptForSession", label: "Allow for this session", kind: "allow_always" },
        ];
        if (p.proposedExecpolicyAmendment) options.push({ id: "amend", label: "Always allow commands like this", kind: "allow_always" });
        options.push({ id: "decline", label: "Deny", kind: "reject_once" }, { id: "cancel", label: "Deny and stop", kind: "reject_always" });
        const res = await this.ctx.ask(
          {
            kind: "permission",
            request: { requestId: `${p.itemId ?? p.callId}:${p.approvalId ?? ""}`, title: p.reason ? `Run command? ${p.reason}` : "Run this command?", toolName: "shell", detail: `${command}${p.cwd ? `\n\nin ${p.cwd}` : ""}`, input: p, options },
          },
          sink
        );
        const id = res.kind === "permission" ? res.optionId : "cancel";
        if (method === "execCommandApproval") return { decision: id === "accept" ? "approved" : id === "acceptForSession" ? "approved_for_session" : id === "cancel" ? "abort" : "denied" };
        if (id === "amend") return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: p.proposedExecpolicyAmendment } } };
        return { decision: id };
      }
      case "item/fileChange/requestApproval":
      case "applyPatchApproval": {
        const tool = sink.getItem(p.itemId);
        const res = await this.ctx.ask(
          {
            kind: "permission",
            request: {
              requestId: `${p.itemId ?? p.callId}`,
              title: p.reason ? `Apply changes? ${p.reason}` : "Apply these file changes?",
              toolName: "apply_patch",
              detail: tool && tool.type === "tool" ? tool.output ?? tool.title : p.grantRoot ? `Grant write access to ${p.grantRoot}` : undefined,
              input: p,
              options: [
                { id: "accept", label: "Allow once", kind: "allow_once" },
                { id: "acceptForSession", label: "Allow for this session", kind: "allow_always" },
                { id: "decline", label: "Deny", kind: "reject_once" },
                { id: "cancel", label: "Deny and stop", kind: "reject_always" },
              ],
            },
          },
          sink
        );
        const id = res.kind === "permission" ? res.optionId : "cancel";
        if (method === "applyPatchApproval") return { decision: id === "accept" ? "approved" : id === "acceptForSession" ? "approved_for_session" : id === "cancel" ? "abort" : "denied" };
        return { decision: id };
      }
      case "item/permissions/requestApproval": {
        const res = await this.ctx.ask(
          {
            kind: "permission",
            request: {
              requestId: `${p.itemId}:perm`,
              title: p.reason ?? "Grant additional permissions?",
              detail: JSON.stringify(p.permissions, null, 2),
              input: p,
              options: [
                { id: "turn", label: "Allow for this turn", kind: "allow_once" },
                { id: "session", label: "Allow for this session", kind: "allow_always" },
                { id: "deny", label: "Deny", kind: "reject_once" },
              ],
            },
          },
          sink
        );
        if (res.kind !== "permission" || res.optionId === "deny") return { permissions: {}, scope: "turn" };
        return { permissions: p.permissions, scope: res.optionId };
      }
      case "item/tool/requestUserInput": {
        const questions = (p.questions ?? []).map((q: any) => ({
          id: q.id,
          header: q.header,
          question: q.question,
          options: (q.options ?? []).map((o: any) => ({ label: o.label, description: o.description })),
          allowsText: q.isOther || !q.options?.length,
        }));
        const res = await this.ctx.ask({ kind: "question", request: { requestId: `${p.itemId}:input`, questions } }, sink);
        const answers: Record<string, { answers: string[] }> = {};
        if (res.kind === "question") for (const [k, v] of Object.entries(res.answers)) answers[k] = { answers: v.split("\n").filter(Boolean) };
        return { answers };
      }
      case "mcpServer/elicitation/request": {
        const res = await this.ctx.ask(
          {
            kind: "question",
            request: { requestId: `elicit-${Date.now()}`, title: `${p.serverName} asks`, questions: [{ id: "response", question: p.message ?? "", options: [], allowsText: true }] },
          },
          sink
        );
        if (res.kind !== "question") return { action: "decline", content: null, _meta: null };
        let content: unknown = res.answers.response;
        try {
          content = JSON.parse(res.answers.response ?? "");
        } catch {
          content = { response: res.answers.response };
        }
        return { action: "accept", content, _meta: null };
      }
      default:
        throw Object.assign(new Error(`Somnio does not handle ${method}`), { code: -32601 });
    }
  }

  /** Images go as the app-server's image input (a local file by its path); it has no audio, video or file input. */
  media(): MediaSupport {
    return { image: true, imagePath: true };
  }

  async send(text: string, images?: ImageAttachment[]): Promise<void> {
    if (!this.peer || !this.threadId) throw new Error("Codex session is not ready");
    const input: any[] = [{ type: "text", text, text_elements: [] }];
    for (const img of images ?? []) input.push(codexImage(img));
    const params: Record<string, unknown> = { threadId: this.threadId, input };
    if (this.model) params.model = this.model;
    if (this.effort) params.effort = this.effort;
    if (this.approval && this.approvalPicked) params.approvalPolicy = this.approval;
    if (this.sandbox && this.sandboxPicked) params.sandboxPolicy = sandboxPolicy(this.sandbox);
    if (Object.keys(this.extraConfig).length) Object.assign(params, this.extraConfig);
    this.ctx.patchSummary({ status: "running" });
    this.mapper.pendingEchoes++;
    try {
      if (this.mapper.currentTurnId) {
        await this.peer.request("turn/steer", { threadId: this.threadId, input, expectedTurnId: this.mapper.currentTurnId }).catch(() => this.peer!.request("turn/start", params));
        return;
      }
      const res: any = await this.peer.request("turn/start", params);
      this.mapper.currentTurnId = res?.turn?.id ?? this.mapper.currentTurnId;
    } catch (e) {
      // Codex never took the message, so no item of it will come back.
      this.mapper.pendingEchoes = Math.max(0, this.mapper.pendingEchoes - 1);
      throw e;
    }
  }

  /** turn/steer adds the input to the running turn; with no turn running it starts one. */
  async steer(text: string, images?: ImageAttachment[]): Promise<void> {
    await this.send(text, images);
  }

  async interrupt(): Promise<void> {
    if (!this.peer || !this.threadId || !this.mapper.currentTurnId) return;
    await this.peer.request("turn/interrupt", { threadId: this.threadId, turnId: this.mapper.currentTurnId });
  }

  async setModel(model: string): Promise<void> {
    this.model = model || undefined;
    this.ctx.patchSummary({ model });
  }

  async setMode(mode: string): Promise<void> {
    const pol = codexModeToPolicy(mode);
    this.approval = pol.approval ?? this.approval;
    this.sandbox = pol.sandbox ?? this.sandbox;
    if (pickable(pol.approval)) this.approvalPicked = true;
    if (pol.sandbox) this.sandboxPicked = true;
    this.ctx.patchSummary({ mode });
    this.publishConfig();
  }

  async setEffort(effort: string): Promise<void> {
    this.effort = effort || undefined;
    this.ctx.patchSummary({ effort });
  }

  async setConfig(configId: string, value: string): Promise<void> {
    if (configId === "approval") {
      this.approval = value;
      this.approvalPicked = pickable(value);
    } else if (configId === "sandbox") {
      this.sandbox = value;
      this.sandboxPicked = true;
    }
    else {
      let parsed: unknown = value;
      try {
        parsed = JSON.parse(value);
      } catch {
        /* string */
      }
      this.extraConfig[configId] = parsed;
    }
    this.ctx.patchSummary({ mode: presetFor(this.approval, this.sandbox) });
    this.publishConfig();
  }

  async close(): Promise<void> {
    this.closed = true;
    killTree(this.child);
  }
}

/** A reported sandbox policy's type ("workspaceWrite", or a rollout's "workspace-write") as a sandbox mode. */
export function sandboxModeOf(type: string): string {
  switch (type) {
    case "dangerFullAccess":
    case "danger-full-access":
      return "danger-full-access";
    case "readOnly":
    case "read-only":
      return "read-only";
    case "externalSandbox":
    case "external-sandbox":
      return "external-sandbox";
    default:
      return "workspace-write";
  }
}

/** Whether an approval policy can be sent by name ("granular" is only reported: its categories aren't in the name). */
function pickable(approval: string | undefined): boolean {
  return !!approval && approval !== "granular";
}

/** A reported approval policy by name: "on-request", or "granular" for Codex's per-category one. */
export function approvalName(policy: unknown): string | undefined {
  if (typeof policy === "string" && policy) return policy;
  if (policy && typeof policy === "object" && "granular" in policy) return "granular";
  return undefined;
}

/** The permission mode a Codex rollout's turn_context ran with (approval_policy, sandbox_policy), if it names one. */
export function rolloutMode(turnContext: any): string | undefined {
  const approval = approvalName(turnContext?.approval_policy);
  const type = turnContext?.sandbox_policy?.type;
  return presetFor(approval, typeof type === "string" && type ? sandboxModeOf(type) : undefined);
}

export function presetFor(approval?: string, sandbox?: string): string | undefined {
  if (!approval && !sandbox) return undefined;
  for (const m of CODEX_MODES) {
    const p = codexModeToPolicy(m.id);
    if (p.approval === approval && p.sandbox === sandbox) return m.id;
  }
  return `${approval ?? ""}:${sandbox ?? ""}`;
}

export const codexDriver: Driver = {
  create: (ctx) => new CodexSession(ctx),
  async listModels(profile, env, cwd) {
    const { child, peer } = spawnAppServer(profile, env, cwd);
    try {
      await initializeAppServer(peer);
      return (await listCodexModels(peer)).models;
    } finally {
      killTree(child);
    }
  },
  /** Codex's effective config for this folder (config/read), with the catalog's default model and effort as fallback. */
  async defaults(profile, env, cwd) {
    const { child, peer } = spawnAppServer(profile, env, cwd);
    try {
      await initializeAppServer(peer);
      const [cfg, list]: any[] = await Promise.all([
        peer.request("config/read", { cwd }, { timeoutMs: 20_000 }).catch(() => null),
        peer.request("model/list", { cursor: null, includeHidden: true, limit: 100 }, { timeoutMs: 20_000 }).catch(() => null),
      ]);
      return codexDefaults(cfg?.config, list?.data);
    } finally {
      killTree(child);
    }
  },
};

/** Exported for tests. config: config/read's effective config; models: model/list rows. */
export function codexDefaults(config: any, models: any[] | undefined): AgentDefaults {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const rows = Array.isArray(models) ? models : [];
  const model = str(config?.model) ?? str(rows.find((m) => m?.isDefault)?.model);
  const row = rows.find((m) => m?.model === model || m?.id === model);
  const effort = str(config?.model_reasoning_effort) ?? str(row?.defaultReasoningEffort);
  // Codex's own defaults when nothing is configured: ask on request, write inside the workspace.
  const approval = str(config?.approval_policy) ?? (config?.approval_policy == null ? "on-request" : undefined);
  const sandbox = str(config?.sandbox_mode) ?? "workspace-write";
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(approval ? { mode: presetFor(approval, sandbox) } : {}) };
}

/** An image as app-server input: a local file by its path (Codex reads it), else its data as a data URL. */
export function codexImage(img: ImageAttachment): Record<string, unknown> {
  if (!img.data && img.path) return { type: "localImage", path: img.path };
  return { type: "image", url: `data:${img.mediaType};base64,${img.data}` };
}
