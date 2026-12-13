import { afterEach, describe, expect, it, vi } from "vitest";

import { ago, clockNow, subscribe } from "../src/ago";

describe("ago", () => {
  const now = new Date(2026, 11, 13, 15, 0, 0).getTime();
  const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo, d, h, mi).getTime();
  it("says when a turn began relative to now", () => {
    expect(ago(now - 20_000, now)).toBe("just now");
    expect(ago(now + 5_000, now)).toBe("just now");
    expect(ago(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(ago(now - 59 * 60_000, now)).toBe("59 min ago");
    expect(ago(at(2026, 11, 13, 13, 0), now)).toBe("2 h ago");
    expect(ago(at(2026, 11, 12, 9, 0), now)).toBe("yesterday");
    expect(ago(at(2026, 11, 10, 9, 0), now)).toBe("3 days ago");
    expect(ago(at(2026, 10, 2, 9, 0), now)).toBe(new Date(2026, 10, 2).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
    expect(ago(at(2025, 10, 2, 9, 0), now)).toBe(new Date(2025, 10, 2).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }));
  });
  it("counts hours across midnight for a recent turn, and says yesterday past half a day", () => {
    const early = at(2026, 11, 13, 1, 0);
    expect(ago(at(2026, 11, 12, 23, 0), early)).toBe("2 h ago");
    expect(ago(at(2026, 11, 12, 10, 0), early)).toBe("yesterday");
  });
  it("moves on as time passes", () => {
    const t = now - 30_000;
    expect(ago(t, now)).toBe("just now");
    expect(ago(t, now + 10 * 60_000)).toBe("10 min ago");
    expect(ago(t, now + 3 * 3_600_000)).toBe("3 h ago");
  });
});

describe("the shared clock", () => {
  afterEach(() => vi.useRealTimers());
  it("ticks every 30 seconds while something reads it, and stops when the last reader goes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 13, 15, 0, 0));
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribe(a);
    const offB = subscribe(b);
    const t0 = clockNow();
    expect(t0).toBe(Date.now());
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(clockNow()).toBe(t0 + 30_000);
    offA();
    vi.advanceTimersByTime(30_000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    offB();
    expect(vi.getTimerCount()).toBe(0);
    // A reader that comes back much later starts from the time then, not the last tick.
    vi.advanceTimersByTime(3_600_000);
    const offC = subscribe(() => {});
    expect(clockNow()).toBe(Date.now());
    offC();
  });
});
