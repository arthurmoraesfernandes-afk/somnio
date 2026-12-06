import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { Cron } from "croner";

import type { CreateSessionParams, ScheduledTask, SessionSummary } from "@somnio/protocol";

import { writeAtomic } from "./store.js";

/** Longest single timer: setTimeout overflows past ~24.8 days, so long waits re-arm. */
const MAX_WAIT = 24 * 3600_000;

/** Next fire time strictly after `after`, or undefined when the expression never fires again. Throws on a bad expression. */
export function nextFire(cron: string, after: number): number | undefined {
  const job = new Cron(cron.trim(), { paused: true });
  const next = job.nextRun(new Date(after));
  job.stop();
  return next ? next.getTime() : undefined;
}

/**
 * Scheduled prompts. Each firing starts a new session (optionally in its own worktree) with the
 * task's agent, folder, model, mode and prompt. A run missed while Somnio was closed runs once
 * at startup; older misses are not replayed one by one.
 */
export class Scheduler {
  private tasks: ScheduledTask[] = [];
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Set<string>();

  constructor(
    private readonly file: string,
    private readonly start: (p: CreateSessionParams) => Promise<SessionSummary>,
    private readonly changed: (tasks: ScheduledTask[]) => void,
    private readonly now: () => number = Date.now,
  ) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(raw?.tasks)) this.tasks = raw.tasks;
    } catch {
      this.tasks = [];
    }
  }

  static at(dataDir: string, start: (p: CreateSessionParams) => Promise<SessionSummary>, changed: (tasks: ScheduledTask[]) => void): Scheduler {
    return new Scheduler(path.join(dataDir, "tasks.json"), start, changed);
  }

  list(): ScheduledTask[] {
    return this.tasks.map((t) => ({ ...t, nextRun: t.enabled ? this.safeNext(t, this.now()) : undefined }));
  }

  /** Arm every task; fire once now those that missed a run while Somnio was closed. */
  begin(): void {
    const now = this.now();
    for (const t of this.tasks) {
      if (!t.enabled) continue;
      // Counted from the last run, or from when this schedule was set if that is later.
      const due = this.safeNext(t, Math.max(t.lastRun ?? 0, t.createdAt ?? 0));
      if (due !== undefined && due <= now) void this.fire(t.id);
      else this.arm(t);
    }
  }

  save(p: Partial<ScheduledTask> & Pick<ScheduledTask, "cron" | "agentId" | "cwd" | "prompt">): ScheduledTask {
    const cron = String(p.cron ?? "").trim();
    nextFire(cron, this.now()); // validates
    if (!String(p.prompt ?? "").trim()) throw new Error("A task needs a prompt");
    if (!p.agentId) throw new Error("A task needs an agent");
    const prev = p.id ? this.tasks.find((t) => t.id === p.id) : undefined;
    if (p.id && !prev) throw new Error("Unknown task");
    const task: ScheduledTask = {
      id: prev?.id ?? `task_${randomUUID().slice(0, 8)}`,
      name: p.name?.trim() || undefined,
      enabled: p.enabled ?? prev?.enabled ?? true,
      cron,
      agentId: String(p.agentId),
      cwd: String(p.cwd ?? ""),
      prompt: String(p.prompt),
      model: p.model || undefined,
      mode: p.mode || undefined,
      effort: p.effort || undefined,
      worktree: p.worktree || undefined,
      // A rescheduled task counts from now, so a new expression does not fire for the past.
      createdAt: prev && prev.cron === cron ? prev.createdAt : this.now(),
      lastRun: prev?.lastRun,
      lastSessionId: prev?.lastSessionId,
      lastError: prev?.lastError,
    };
    this.tasks = prev ? this.tasks.map((t) => (t.id === task.id ? task : t)) : [...this.tasks, task];
    this.persist();
    this.arm(task);
    return this.list().find((t) => t.id === task.id)!;
  }

  delete(id: string): void {
    this.disarm(id);
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.persist();
  }

  /** Start the task's session now. Scheduled firings and manual runs share this path. */
  async run(id: string): Promise<SessionSummary> {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new Error("Unknown task");
    this.running.add(id);
    try {
      const s = await this.start({ agentId: t.agentId, cwd: t.cwd, prompt: t.prompt, model: t.model, mode: t.mode, effort: t.effort, worktree: t.worktree, title: t.name, task: t.id });
      this.update(id, { lastRun: this.now(), lastSessionId: s.id, lastError: undefined });
      return s;
    } catch (e) {
      this.update(id, { lastRun: this.now(), lastSessionId: undefined, lastError: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      this.running.delete(id);
    }
  }

  stop(): void {
    for (const id of [...this.timers.keys()]) this.disarm(id);
  }

  private async fire(id: string): Promise<void> {
    this.disarm(id);
    const t = this.tasks.find((x) => x.id === id);
    if (!t?.enabled) return;
    // A run still starting is not stacked with another.
    if (!this.running.has(id)) await this.run(id).catch(() => undefined);
    const cur = this.tasks.find((x) => x.id === id);
    if (cur) this.arm(cur);
  }

  private update(id: string, patch: Partial<ScheduledTask>): void {
    this.tasks = this.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    this.persist();
  }

  private safeNext(t: ScheduledTask, after: number): number | undefined {
    try {
      return nextFire(t.cron, after);
    } catch {
      return undefined;
    }
  }

  private arm(t: ScheduledTask): void {
    this.disarm(t.id);
    if (!t.enabled) return;
    const next = this.safeNext(t, this.now());
    if (next === undefined) return;
    const wait = Math.max(0, next - this.now());
    const timer = setTimeout(() => {
      if (wait > MAX_WAIT) {
        const cur = this.tasks.find((x) => x.id === t.id);
        if (cur) this.arm(cur);
      } else void this.fire(t.id);
    }, Math.min(wait, MAX_WAIT));
    timer.unref?.();
    this.timers.set(t.id, timer);
  }

  private disarm(id: string): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }

  private persist(): void {
    writeAtomic(this.file, JSON.stringify({ tasks: this.tasks }, null, 2));
    this.changed(this.list());
  }
}
