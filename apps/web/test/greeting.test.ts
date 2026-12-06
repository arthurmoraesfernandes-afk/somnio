import { describe, expect, it } from "vitest";

import { greeting, greetings } from "../src/greeting";

describe("greeting", () => {
  it("uses the name when known and never leaves a placeholder", () => {
    for (const h of [3, 8, 14, 20]) {
      expect(greetings("Ada", h).some((g) => g.includes("Ada"))).toBe(true);
      expect(greetings(undefined, h).every((g) => !g.includes("{n}"))).toBe(true);
      expect(greetings("Ada", h).every((g) => !g.includes("{n}"))).toBe(true);
    }
  });

  it("picks by time of day", () => {
    expect(greetings("Ada", 8)).toContain("Good morning, Ada.");
    expect(greetings("Ada", 8)).not.toContain("Good evening, Ada.");
    expect(greeting(undefined, new Date(2026, 0, 1, 9), 0.9999)).toBeTruthy();
  });
});
