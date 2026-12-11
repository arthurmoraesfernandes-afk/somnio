import type { ChildProcess } from "node:child_process";

import { cloudKind, type PlanEntry, type SessionCloud, type TranscriptItem } from "@somnio/protocol";

import { killTree, resolveCommand, spawnAgent } from "../proc.js";
import { type Driver, type DriverContext, type DriverSession, type TerminalHandle } from "./types.js";

/**
 * Cloud sessions: the conversation runs on the vendor's own cloud, started and steered through the
 * vendor's CLI, signed in with the user's own account. Somnio adds nothing the CLI doesn't do.
 *
 * - Claude Code: `claude --cloud "<task>"` creates the session (interactive only, so it runs in the
 *   session's terminal, where Somnio reads the session id from the CLI's screen); later messages go
 *   through `claude -p --cloud <id> --output-format json`. Claude Code offers no way to read a cloud
 *   transcript back, so the reply is read on its page (or pulled down with --teleport).
 * - Codex: `codex exec --cloud --json` (and `codex exec resume --cloud <id>`) streams the cloud
 *   run's events, which become the transcript.
 * - Any other CLI with a cloud mode that is interactive only (Antigravity's --remote-agent): its
 *   profile's `cloud` arguments (instead of its usual ones) run in the session's terminal and
 *   messages are typed into it.
 * Claude Code and Codex keep the profile's own arguments in front of the cloud ones.
 */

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

/** A profile's cloud arguments with the first message and environment filled in; a flag whose value is empty goes too. */
export function cloudArgs(template: string[], prompt: string, env: string | undefined): string[] {
  const out: string[] = [];
  for (const a of template) {
    const empty = (a.includes("{prompt}") && !prompt) || (a.includes("{env}") && !env);
    if (empty) {
      if (out.length && out[out.length - 1]!.startsWith("-")) out.pop();
      continue;
    }
    out.push(a.replaceAll("{prompt}", prompt).replaceAll("{env}", env ?? ""));
  }
  return out;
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

const TAIL = 64 * 1024;

class CloudSession implements DriverSession {
  private cloud: SessionCloud;
  private nativeId: string | undefined;
  private term: TerminalHandle | undefined;
  private child: ChildProcess | undefined;
  private screen = "";
  private runs = 0;
  private closed = false;
  private readonly kind: ReturnType<typeof cloudKind>;

  constructor(private readonly ctx: DriverContext) {
    this.cloud = { ...(ctx.cloud ?? {}) };
    delete this.cloud.terminal;
    this.nativeId = ctx.resumeNativeId;
    this.kind = cloudKind(ctx.profile);
  }

  async start(): Promise<void> {
    if (!this.kind) throw Object.assign(new Error(`${this.ctx.profile.name} has no cloud mode`), { bare: true });
    if (!resolveCommand(this.ctx.profile.command, this.ctx.env)) throw Object.assign(new Error(`${this.ctx.profile.command || this.ctx.profile.name} is not installed or not on PATH`), { bare: true });
    this.ctx.patchSummary({ cloud: { ...this.cloud }, status: "idle" });
  }

  refuseSend(): string | undefined {
    if (this.kind === "claude" && this.term && !this.nativeId) return "The cloud session is still starting";
    if ((this.kind === "codex" || this.kind === "claude") && this.child) return "A turn is already running";
    return undefined;
  }

  private setCloud(patch: Partial<SessionCloud>): void {
    this.cloud = { ...this.cloud, ...patch };
    for (const k of Object.keys(this.cloud) as (keyof SessionCloud)[]) if (this.cloud[k] === undefined) delete this.cloud[k];
    this.ctx.patchSummary({ cloud: { ...this.cloud } });
  }

  private notice(level: "info" | "warning" | "error", text: string): void {
    this.ctx.upsert({ type: "notice", id: `cloud-${Date.now().toString(36)}-${++this.runs}`, level, text, at: Date.now() });
  }

  private async openTerminal(args: string[], onData?: (text: string) => void, onExit?: (code: number) => void): Promise<void> {
    if (!this.ctx.terminal) throw new Error("Terminals are unavailable here");
    this.screen = "";
    const term = await this.ctx.terminal(
      { command: this.ctx.profile.command, args },
      {
        onData: (d) => {
          this.screen = (this.screen + screenText(d)).slice(-TAIL);
          onData?.(this.screen);
        },
        onExit: (code) => {
          if (this.term !== term) return;
          this.term = undefined;
          if (!this.closed) this.setCloud({ terminal: undefined });
          onExit?.(code);
        },
      },
    );
    this.term = term;
    this.setCloud({ terminal: term.id });
  }

  async send(text: string): Promise<void> {
    if (this.kind === "claude") return this.nativeId ? this.claudeMessage(text) : this.claudeCreate(text);
    if (this.kind === "codex") return this.codexTurn(text);
    return this.terminalSend(text);
  }

  private async claudeCreate(text: string): Promise<void> {
    // --cloud's value may also name an existing session; the = form keeps a task that starts with "-" a task.
    const args = [...this.ctx.profile.args, `--cloud=${text}`];
    // --environment takes only self-hosted environments (ccpool_...); Anthropic's own run the default one.
    if (this.cloud.env?.startsWith("ccpool_")) args.push("--environment", this.cloud.env);
    await this.openTerminal(
      args,
      (screen) => {
        if (this.nativeId) return;
        const found = claudeCloudSession(screen);
        if (!found) return;
        this.nativeId = found.id;
        this.ctx.patchSummary({ nativeId: found.id, status: "idle" });
        this.setCloud({ url: found.url ?? `https://claude.ai/code/${found.id}` });
      },
      () => {
        if (this.closed) return;
        if (!this.nativeId) {
          const tail = this.screen.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-6).join("\n");
          this.notice("error", `Claude Code didn't start a cloud session${tail ? `\n${tail}` : ""}`);
        }
        this.ctx.patchSummary({ status: "idle" });
      },
    );
  }

  private async claudeMessage(text: string): Promise<void> {
    const out = await this.run([...this.ctx.profile.args, "-p", "--cloud", this.nativeId!, "--output-format", "json"], text);
    let res: { ok?: boolean; url?: string; error?: string } | undefined;
    for (const line of out.stdout.split(/\r?\n/).reverse()) {
      try {
        res = JSON.parse(line);
        break;
      } catch {
        // Not the JSON line.
      }
    }
    this.ctx.patchSummary({ status: "idle" });
    if (!res?.ok) throw new Error(res?.error || out.stderr.trim().split(/\r?\n/).pop() || `claude exited with code ${out.code}`);
    if (res.url && !this.cloud.url) this.setCloud({ url: res.url.replace(/[?#].*$/, "") });
  }

  /** Run the CLI to completion with text on stdin. */
  private run(args: string[], input: string, onLine?: (line: string) => void): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawnAgent(this.ctx.profile.command, args, { cwd: this.ctx.cwd, env: this.ctx.env });
      this.child = child;
      let stdout = "";
      let stderr = "";
      let pending = "";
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
        if (this.child === child) this.child = undefined;
        reject(e);
      });
      child.on("close", (code) => {
        if (this.child === child) this.child = undefined;
        if (onLine && pending.trim()) onLine(pending);
        resolve({ code, stdout, stderr });
      });
      child.stdin!.on("error", () => undefined);
      child.stdin!.end(input);
    });
  }

  private async codexTurn(text: string): Promise<void> {
    const run = ++this.runs;
    const args = [...this.ctx.profile.args, "exec"];
    if (this.nativeId) args.push("resume");
    args.push("--cloud", "--json");
    if (this.cloud.env && !this.nativeId) args.push("--env", this.cloud.env);
    if (this.ctx.model) args.push("-m", this.ctx.model);
    if (this.ctx.effort) args.push("-c", `model_reasoning_effort="${this.ctx.effort}"`);
    if (this.nativeId) args.push(this.nativeId);
    args.push("-");
    let ended = false;
    let failure: string | undefined;
    // Codex numbers items per process, so each run gets its own prefix.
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
      switch (ev.type) {
        case "thread.started":
          if (typeof ev.thread_id === "string" && ev.thread_id !== this.nativeId) {
            this.nativeId = ev.thread_id;
            this.ctx.patchSummary({ nativeId: ev.thread_id });
          }
          break;
        case "item.started":
        case "item.updated":
        case "item.completed": {
          const item = ev.item && codexExecItem(ev.item, `${prefix}-${ev.item.id}`, ev.type === "item.completed");
          if (item) this.ctx.upsert(item);
          break;
        }
        case "turn.completed":
          ended = true;
          break;
        case "turn.failed":
          ended = true;
          failure = String(ev.error?.message ?? "The cloud turn failed");
          break;
        case "error":
          this.ctx.log(String(ev.message ?? line));
          break;
      }
    });
    this.ctx.patchSummary({ status: "idle" });
    if (this.closed) return;
    if (failure) throw new Error(failure);
    if (!ended && out.code !== 0) throw new Error(out.stderr.trim().split(/\r?\n/).filter((l) => !/^\s*(WARNING|Reading additional input)/.test(l)).slice(-4).join("\n") || `codex exited with code ${out.code}`);
  }

  private async terminalSend(text: string): Promise<void> {
    if (this.term) {
      // The CLI's own screen takes the message as if typed.
      this.term.write(text.replace(/\r?\n/g, " ") + "\r");
      this.ctx.patchSummary({ status: "idle" });
      return;
    }
    await this.openTerminal(cloudArgs(this.ctx.profile.cloud ?? [], text, this.cloud.env), undefined, () => {
      if (!this.closed) this.ctx.patchSummary({ status: "idle" });
    });
    this.ctx.patchSummary({ status: "idle" });
  }

  async interrupt(): Promise<void> {
    if (this.child) killTree(this.child);
    else if (this.term) this.term.write("\u0003");
    this.ctx.patchSummary({ status: "idle" });
  }

  async setModel(): Promise<void> {}
  async setMode(): Promise<void> {}
  async setEffort(): Promise<void> {}
  async setConfig(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
    if (this.child) killTree(this.child);
    // A cloud session that is still starting keeps its terminal: closing it would cancel the start.
    if (this.term && (this.kind !== "claude" || this.nativeId)) this.term.close();
  }
}

export const cloudDriver: Driver = {
  create: (ctx) => new CloudSession(ctx),
};
