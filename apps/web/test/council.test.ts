import { describe, expect, it } from "vitest";

import { shownSummary } from "../src/council";

describe("council summary", () => {
  it("drops the verdict lines and a dissent shown on its own", () => {
    expect(shownSummary("Go.\n\nDISSENT:\nB disagrees.\nVERDICT: PASS\nSCORE: 9", "B disagrees.")).toBe("Go.");
    expect(shownSummary("Fix x.\nVERDICT: FAIL\nSCORE: 2")).toBe("Fix x.");
    expect(shownSummary("No verdict here")).toBe("No verdict here");
    expect(shownSummary("Ship it.\n**VERDICT:** PASS\n**SCORE:** 9")).toBe("Ship it.");
  });
});
