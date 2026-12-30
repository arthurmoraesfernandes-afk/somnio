import { describe, expect, it, vi } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { focusRows } from "../src/focus";
import { askHandback, HANDBACK_MIN_WORDS, knownHandback, NONE_MS, wantsHandback } from "../src/handback";

describe("Focus handbacks", () => {
  it("asks once per turn and answer, shares a call in flight and remembers the result", async () => {
    let calls = 0;
    const call = async (p: { id: string; turn: string; text: string }) => {
      calls++;
      return { text: `short of ${p.turn}`, engine: "e" };
    };
    const [a, b] = await Promise.all([askHandback(call, "s", "u1", "long"), askHandback(call, "s", "u1", "long")]);
    expect(a).toEqual({ text: "short of u1", engine: "e" });
    expect(b).toEqual(a);
    expect(calls).toBe(1);
    expect(knownHandback("s", "u1", "long")).toEqual(a);
    // A new answer for the turn (a Final Message came) is asked for again.
    await askHandback(call, "s", "u1", "longer");
    expect(calls).toBe(2);
    // A failed call (no connection, the server busy) is not kept: the next showing asks again.
    const failing = async () => {
      calls++;
      throw new Error("down");
    };
    expect(await askHandback(failing, "s", "u2", "x")).toBeNull();
    expect(await askHandback(failing, "s", "u2", "x")).toBeNull();
    expect(calls).toBe(4);
  });

  it("keeps \"none to make\" for a while, then asks again", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let answer: { text: string; engine: string } | null = null;
      const call = async () => {
        calls++;
        return answer;
      };
      expect(await askHandback(call, "s", "u3", "x")).toBeNull();
      expect(await askHandback(call, "s", "u3", "x")).toBeNull();
      expect(calls).toBe(1);
      answer = { text: "short", engine: "e" };
      vi.advanceTimersByTime(NONE_MS + 1);
      expect(await askHandback(call, "s", "u3", "x")).toEqual(answer);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts Chinese and Japanese text by characters", () => {
    expect(wantsHandback("修".repeat(2 * HANDBACK_MIN_WORDS))).toBe(true);
    expect(wantsHandback("修".repeat(20))).toBe(false);
  });

  it("only wants handbacks for long answers, and Focus turns carry their prompt's id", () => {
    expect(wantsHandback("Done.")).toBe(false);
    expect(wantsHandback(Array.from({ length: HANDBACK_MIN_WORDS }, () => "w").join(" "))).toBe(true);
    const items: TranscriptItem[] = [
      { type: "user", id: "u1", text: "fix" },
      { type: "assistant", id: "a1", text: "Fixed." },
    ];
    const turn = focusRows(items, -1).find((r) => r.turn)?.turn;
    expect(turn?.id).toBe("u1");
  });
});
