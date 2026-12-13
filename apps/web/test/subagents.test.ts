import { describe, expect, it } from "vitest";

import type { SubagentInfo } from "@somnio/protocol";

import { treeOrder } from "../src/subagentTree";

const row = (id: string, extra: Partial<SubagentInfo> = {}): SubagentInfo => ({ id, agentId: "a", title: id, kind: "subagent", status: "closed", startedAt: 0, lastAt: 0, tools: 0, ...extra });

describe("subagents tree", () => {
  it("puts each row under its parent, siblings working first then newest", () => {
    const list = [
      row("old", { lastAt: 1 }),
      row("new", { lastAt: 5, kind: "teammate" }),
      row("busy", { lastAt: 0, status: "running" }),
      row("kid", { under: "new", lastAt: 2 }),
      row("grandkid", { under: "kid" }),
    ];
    expect(treeOrder(list).map((r) => [r.id, r.depth])).toEqual([["busy", 0], ["new", 0], ["kid", 1], ["grandkid", 2], ["old", 0]]);
  });

  it("lists a row whose parent was capped away at the top level", () => {
    expect(treeOrder([row("orphan", { under: "gone" })]).map((r) => [r.id, r.depth])).toEqual([["orphan", 0]]);
  });
});

describe("what the Subagents button lists", () => {
  const s = (extra: object) => ({ kind: "subagent" as const, parentId: "p", ...extra });
  it("takes the vendor's subagents and teammates of that session only", async () => {
    const { isSubagentOf } = await import("../src/subagentTree");
    expect(isSubagentOf(s({}), "p")).toBe(true);
    expect(isSubagentOf(s({ parentId: "other" }), "p")).toBe(false);
    expect(isSubagentOf({ kind: "top", parentId: undefined }, "p")).toBe(false);
    expect(isSubagentOf(s({ role: "worker" }), "p")).toBe(false);
    expect(isSubagentOf(s({ side: true }), "p")).toBe(false);
    expect(isSubagentOf(undefined, "p")).toBe(false);
  });
});

describe("nested session groups", () => {
  it("counts subagents and teammates, not the nested sessions that group them", async () => {
    const { isAgentRow } = await import("../src/subagentTree");
    const list = [row("n", { kind: "nested" }), row("s", { under: "n" }), row("t", { kind: "teammate" })];
    expect(list.filter(isAgentRow).map((r) => r.id)).toEqual(["s", "t"]);
    expect(treeOrder(list).map((r) => [r.id, r.depth])).toEqual([["n", 0], ["s", 1], ["t", 0]]);
  });
});
