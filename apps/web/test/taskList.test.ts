import { describe, expect, it } from "vitest";

import type { TaskEntry } from "@somnio/protocol";

import { FOLDED_ROWS, foldedWindow } from "../src/components/TaskList";

const list = (...s: TaskEntry["status"][]): TaskEntry[] => s.map((status, i) => ({ content: `t${i}`, status }));

describe("foldedWindow", () => {
  it("shows a short list whole", () => {
    expect(foldedWindow(list("completed", "pending"))).toEqual([0, 2]);
  });
  it("starts at the last finished step before the first unfinished one", () => {
    expect(foldedWindow(list("completed", "completed", "completed", "in_progress", "pending", "pending", "pending", "pending"))).toEqual([2, 2 + FOLDED_ROWS]);
  });
  it("starts at the top when nothing is finished, and ends at the bottom when everything is", () => {
    expect(foldedWindow(list("pending", "pending", "pending", "pending", "pending", "pending"))).toEqual([0, FOLDED_ROWS]);
    expect(foldedWindow(list("completed", "completed", "completed", "completed", "completed", "completed"))).toEqual([6 - FOLDED_ROWS, 6]);
    expect(foldedWindow(list("completed", "completed", "completed", "completed", "completed", "pending"))).toEqual([6 - FOLDED_ROWS, 6]);
  });
});

describe("recapEntries", () => {
  it("lists done, then current, then next", async () => {
    const { recapEntries } = await import("../src/components/TaskList");
    expect(recapEntries({ text: "t", at: 1, done: ["a"], current: "b", next: ["c", "d"] })).toEqual([
      { content: "a", status: "completed" },
      { content: "b", status: "in_progress" },
      { content: "c", status: "pending" },
      { content: "d", status: "pending" },
    ]);
    expect(recapEntries({ text: "t", at: 1 })).toEqual([]);
    expect(recapEntries(undefined)).toEqual([]);
  });
});
