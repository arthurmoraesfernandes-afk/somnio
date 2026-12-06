import { describe, expect, it } from "vitest";

import { compareSessions, groupOf, groupRows } from "../src/listView";

const row = (id: string, extra: object = {}) => ({ id, agentId: "claude", title: id, cwd: "/p", origin: "somnio", kind: "top", status: "history", createdAt: 0, updatedAt: 0, ...extra }) as any;

describe("session list view", () => {
  it("sorts pinned first, then by the chosen order, newest activity breaking ties", () => {
    const list = [row("b", { createdAt: 3, updatedAt: 1 }), row("a", { createdAt: 1, updatedAt: 5 }), row("c", { createdAt: 2, updatedAt: 2, pinned: true })];
    expect([...list].sort(compareSessions("recent")).map((s) => s.id)).toEqual(["c", "a", "b"]);
    expect([...list].sort(compareSessions("created")).map((s) => s.id)).toEqual(["c", "b", "a"]);
    expect([...list].sort(compareSessions("name")).map((s) => s.id)).toEqual(["c", "a", "b"]);
  });

  it("groups by status in a fixed order", () => {
    const rows = [row("x"), row("y", { status: "running" }), row("z", { status: "idle", live: true }), row("w", { status: "awaiting" })].map((s) => ({ s }));
    expect(groupRows(rows, "status", (id) => id).map((g) => [g.key, g.rows.map((r) => r.s.id)])).toEqual([
      ["Needs you", ["w"]],
      ["Working", ["y"]],
      ["Idle", ["z"]],
      ["Closed", ["x"]],
    ]);
    expect(groupRows(rows, "none", (id) => id)).toHaveLength(1);
  });

  it("names agent, source and folder groups", () => {
    expect(groupOf(row("a"), "agent", () => "Claude")).toBe("Claude");
    expect(groupOf(row("a", { origin: "desktop" }), "source", () => "")).toBe("Desktop app");
    expect(groupOf(row("a", { cwd: "" }), "folder", () => "")).toBe("—");
  });
});
