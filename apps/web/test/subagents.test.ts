import { describe, expect, it } from "vitest";

import type { SubagentInfo } from "@somnio/protocol";

import { treeOrder } from "../src/subagentTree";

const row = (id: string, extra: Partial<SubagentInfo> = {}): SubagentInfo => ({ id, agentId: "a", title: id, kind: "subagent", status: "closed", startedAt: 0, lastAt: 0, tools: 0, ...extra });

describe("subagents tree", () => {
  it("puts each row under its parent, siblings working first then newest", () => {
    const list = [
      row("old", { lastAt: 1 }),
      row("new", { lastAt: 5, kind: "nested" }),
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
