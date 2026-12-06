import { describe, expect, it } from "vitest";

import { promptTitle } from "../src/toolinfo.js";

describe("promptTitle", () => {
  it("titles a session by the prompt's first non-blank line", () => {
    expect(promptTitle("\n  Here is the failing log, why?\n\nERROR a\nERROR b")).toBe("Here is the failing log, why?");
    expect(promptTitle("Fix\r\nmore")).toBe("Fix");
    expect(promptTitle("<ctx>x</ctx>\nHi")).toBe("x");
    expect(promptTitle("a".repeat(100))).toHaveLength(80);
    expect(promptTitle("   ")).toBe("");
  });
});
