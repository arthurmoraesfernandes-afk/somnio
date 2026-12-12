import { describe, expect, it } from "vitest";

import { promptTitle } from "../src/toolinfo.js";

describe("promptTitle", () => {
  it("titles a session by the prompt's first non-blank line", () => {
    expect(promptTitle("\n  Here is the failing log, why?\n\nERROR a\nERROR b")).toBe("Here is the failing log, why?");
    expect(promptTitle("Fix\r\nmore")).toBe("Fix");
    expect(promptTitle("<ctx>x</ctx>\nHi")).toBe("x");
    // Text Somnio wrapped around the prompt is never the title, even cut short.
    expect(promptTitle('<somnio-session-context parent_session="s_1" parent_agent="A">\nYou are a nested session that Somnio started.\n</somnio-session-context>\n\nTask (from the session that started this one):\nProbe access\nDetails')).toBe("Probe access");
    expect(promptTitle("Probe access\n\n<somnio-note>\nYou were started from Somnio\n</somnio-note>\n\n<somnio-team>\nYou are a thread\n</somnio-team>")).toBe("Probe access");
    expect(promptTitle('<somnio-session-context parent_session="s_1">\nYou are a nested session that Somnio')).toBe("");
    expect(promptTitle("a".repeat(100))).toHaveLength(80);
    expect(promptTitle("   ")).toBe("");
  });
});
