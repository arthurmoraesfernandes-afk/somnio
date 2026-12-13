import { describe, expect, it } from "vitest";

import { ago } from "../src/ago";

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
    expect(ago(at(2026, 10, 2, 9, 0), now)).toMatch(/2/);
    expect(ago(at(2025, 10, 2, 9, 0), now)).toMatch(/2025/);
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
