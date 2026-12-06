import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { CreateSessionParams, SessionSummary } from "@somnio/protocol";

import { nextFire, Scheduler } from "../src/scheduler.js";

function setup(now: { t: number }) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-tasks-")), "tasks.json");
  const started: CreateSessionParams[] = [];
  const changes: number[] = [];
  const start = async (p: CreateSessionParams) => {
    started.push(p);
    return { id: `s${started.length}` } as SessionSummary;
  };
  const make = () => new Scheduler(file, start, (t) => changes.push(t.length), () => now.t);
  return { file, started, changes, make };
}

describe("scheduler", () => {
  it("computes the next fire time and rejects bad expressions", () => {
    const base = new Date(2026, 11, 7, 8, 30).getTime(); // a Monday, local time
    expect(nextFire("0 9 * * 1-5", base)).toBe(new Date(2026, 11, 7, 9, 0).getTime());
    expect(nextFire("@hourly", base)).toBe(new Date(2026, 11, 7, 9, 0).getTime());
    expect(() => nextFire("not a cron", base)).toThrow();
  });

  it("saves, runs and deletes tasks", async () => {
    const now = { t: new Date(2026, 11, 7, 8, 0).getTime() };
    const { started, make, file } = setup(now);
    const s = make();
    expect(() => s.save({ cron: "nope", agentId: "claude", cwd: "/x", prompt: "hi" })).toThrow();
    expect(() => s.save({ cron: "@daily", agentId: "claude", cwd: "/x", prompt: "  " })).toThrow(/prompt/);
    const t = s.save({ cron: "0 9 * * *", agentId: "claude", cwd: "/x", prompt: "Summarize yesterday's commits", name: "Digest", worktree: true });
    expect(t.enabled).toBe(true);
    expect(t.nextRun).toBe(new Date(2026, 11, 7, 9, 0).getTime());
    const run = await s.run(t.id);
    expect(run.id).toBe("s1");
    expect(started[0]).toMatchObject({ agentId: "claude", cwd: "/x", prompt: "Summarize yesterday's commits", title: "Digest", worktree: true, task: t.id });
    expect(s.list()[0]).toMatchObject({ lastRun: now.t, lastSessionId: "s1" });
    // Persisted across restarts.
    expect(make().list()[0]?.lastSessionId).toBe("s1");
    s.save({ ...t, enabled: false });
    expect(s.list()[0]?.nextRun).toBeUndefined();
    s.delete(t.id);
    expect(s.list()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).tasks).toEqual([]);
    s.stop();
  });

  it("runs a missed task once at startup, not a disabled one", async () => {
    const now = { t: new Date(2026, 11, 7, 8, 0).getTime() };
    const { started, make } = setup(now);
    const a = make();
    a.save({ cron: "0 9 * * *", agentId: "claude", cwd: "/x", prompt: "missed" });
    a.save({ cron: "0 9 * * *", agentId: "claude", cwd: "/x", prompt: "off", enabled: false });
    a.stop();
    now.t = new Date(2026, 11, 9, 12, 0).getTime(); // two days later
    const b = make();
    b.begin();
    await new Promise((r) => setTimeout(r, 20));
    expect(started.map((p) => p.prompt)).toEqual(["missed"]);
    expect(b.list()[0]?.nextRun).toBe(new Date(2026, 11, 10, 9, 0).getTime());
    b.stop();
  });

  it("does not fire a rescheduled task for the past", async () => {
    const now = { t: new Date(2026, 11, 7, 8, 0).getTime() };
    const { started, make } = setup(now);
    const a = make();
    const t = a.save({ cron: "0 9 * * *", agentId: "claude", cwd: "/x", prompt: "p" });
    await a.run(t.id);
    now.t = new Date(2026, 11, 9, 12, 0).getTime();
    a.save({ ...t, cron: "0 7 * * *" });
    a.stop();
    const b = make();
    b.begin();
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toHaveLength(1);
    expect(b.list()[0]?.lastSessionId).toBe("s1");
    b.stop();
  });

  it("records a failed start", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-tasks-")), "tasks.json");
    const s = new Scheduler(file, async () => {
      throw new Error("Unknown agent");
    }, () => undefined);
    const t = s.save({ cron: "@daily", agentId: "gone", cwd: "/x", prompt: "p" });
    await expect(s.run(t.id)).rejects.toThrow(/Unknown agent/);
    expect(s.list()[0]).toMatchObject({ lastError: "Unknown agent", lastSessionId: undefined });
    s.stop();
  });
});
