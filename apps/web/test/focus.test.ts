import { describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { focusRows, focusStart, sessionView, type FocusRow } from "../src/focus";

const U = (id: string, text = id): TranscriptItem => ({ type: "user", id, text });
const A = (id: string, text = id): TranscriptItem => ({ type: "assistant", id, text });
const T = (id: string): TranscriptItem => ({ type: "tool", id, name: "Bash", title: id, status: "done" });
const shape = (rows: FocusRow[]) => rows.map((r) => (r.turn ? `turn(${r.turn.text}|${r.turn.folded.map((f) => f.id).join(",")}|${r.turn.sources.map((s) => s.id).join(",")})` : r.it.id));

describe("Focus view", () => {
  it("is the default for nested sessions and subagents only, and the person's pick wins", () => {
    expect(sessionView({ kind: "top" }, { transcriptView: "thinking" })).toBe("thinking");
    expect(sessionView({ kind: "top", nestedUnder: "p" })).toBe("focus");
    expect(sessionView({ kind: "subagent" })).toBe("focus");
    expect(sessionView({ kind: "top", nestedUnder: "p", side: true })).toBe("normal");
    expect(sessionView({ kind: "top", nestedUnder: "p", view: "verbose" })).toBe("verbose");
    expect(sessionView({ kind: "top", view: "focus" })).toBe("focus");
  });

  it("shows a finished turn as its Final Message with every call folded under it", () => {
    const items: TranscriptItem[] = [U("u1"), A("a1"), T("t1"), A("a2"), T("t2"), A("a3"), { type: "final", id: "f", turn: "u1", text: "All of it", sources: ["a1", "a2", "a3"], by: "helper" }];
    expect(shape(focusRows(items, -1))).toEqual(["u1", "turn(All of it|t1,t2|a1,a2,a3)"]);
  });

  it("falls back to the turn's last message without a Final Message, and never leaves a turn empty", () => {
    expect(shape(focusRows([U("u1"), A("a1"), T("t1"), A("a2")], -1))).toEqual(["u1", "turn(a2|t1|a1,a2)"]);
    expect(shape(focusRows([U("u1"), T("t1")], -1))).toEqual(["u1", "turn(|t1|)"]);
    // A Final Message the turn outgrew by more than a closing line gives way.
    const outgrown: TranscriptItem[] = [U("u1"), A("a1"), A("a2"), { type: "final", id: "f", turn: "u1", text: "old", sources: ["a1"], by: "agent" }, T("t"), A("a3")];
    expect(shape(focusRows(outgrown, -1))).toEqual(["u1", "turn(a3|t|a1,a2,a3)"]);
    const closing: TranscriptItem[] = [U("u1"), A("a1"), { type: "final", id: "f", turn: "u1", text: "made", sources: ["a1"], by: "agent" }, A("a2")];
    expect(shape(focusRows(closing, -1))).toEqual(["u1", "turn(made||a1,a2)"]);
  });

  it("leaves the turns opened before Focus was turned on as they were", () => {
    const at = (id: string, t?: number): TranscriptItem => ({ type: "user", id, text: id, ...(t !== undefined ? { at: t } : {}) });
    const items: TranscriptItem[] = [A("pre"), at("u0"), A("a0"), at("u1", 100), A("a1"), T("t1"), A("a2"), { type: "final", id: "f1", turn: "u1", text: "F1", sources: ["a1", "a2"], by: "helper" }, at("u2", 200), A("b1"), T("t2"), A("b2")];
    expect(shape(focusRows(items, -1, 150))).toEqual(["pre", "u0", "a0", "u1", "a1", "t1", "a2", "f1", "u2", "turn(b2|t2|b1,b2)"]);
    // Turned on at the very moment a prompt went: that turn is in Focus.
    expect(shape(focusRows(items, -1, 200)).at(-1)).toBe("turn(b2|t2|b1,b2)");
    // Turned on while a turn ran: the running turn keeps every row, the next one starts in Focus.
    expect(shape(focusRows(items, 8, 250))).toEqual(["pre", "u0", "a0", "u1", "a1", "t1", "a2", "f1", "u2", "b1", "t2", "b2"]);
    // Once a turn is in Focus, later ones are too, even without a time (or with a clock behind).
    const later: TranscriptItem[] = [...items, at("u3"), A("c1"), A("c2"), at("u4", 190), A("d1")];
    expect(shape(focusRows(later, -1, 150)).slice(-4)).toEqual(["u3", "turn(c2||c1,c2)", "u4", "turn(d1||d1)"]);
    expect(focusStart(later, 150)).toBe(8);
    expect(focusStart(later, 999)).toBe(later.length);
    expect(focusStart(later)).toBe(0);
    // Without a start (Focus by default), every turn is in Focus.
    expect(shape(focusRows(items, -1))).toEqual(["turn(pre||pre)", "u0", "turn(a0||a0)", "u1", "turn(F1|t1|a1,a2)", "u2", "turn(b2|t2|b1,b2)"]);
  });

  it("shows the running turn's calls as they come and none of its interim messages", () => {
    const items: TranscriptItem[] = [U("u1"), A("a1"), U("u2"), A("b1"), T("t1"), A("b2"), T("t2")];
    expect(shape(focusRows(items, 2))).toEqual(["u1", "turn(a1||a1)", "u2", "t1", "t2"]);
  });

  it("keeps questions to the person, waiting requests, errors and the turn's result in view", () => {
    const q: TranscriptItem = { type: "question", id: "q", request: { requestId: "r", questions: [{ question: "Which one?", options: [] }] } as any };
    const p: TranscriptItem = { type: "permission", id: "p", request: { requestId: "r2", title: "Run", options: [] } as any };
    const e: TranscriptItem = { type: "notice", id: "e", level: "error", text: "boom" };
    const r: TranscriptItem = { type: "result", id: "r", costUsd: 0.1 };
    const rows = focusRows([U("u1"), A("a1"), T("t1"), q, p, e, A("a2"), r], -1);
    expect(shape(rows)).toEqual(["u1", "q", "p", "e", "turn(a2|t1|a1,a2)", "r"]);
    // A question while the turn runs stays in view too.
    expect(shape(focusRows([U("u1"), A("a1"), q], 0))).toEqual(["u1", "q"]);
  });

  it("files a Final Message made after later prompts under its own turn", () => {
    const items: TranscriptItem[] = [U("u1"), A("a1"), A("a2"), U("u2"), A("b1"), { type: "final", id: "f", turn: "u1", text: "first", sources: ["a1", "a2"], by: "helper" }];
    expect(shape(focusRows(items, -1))).toEqual(["u1", "turn(first||a1,a2)", "u2", "turn(b1||b1)"]);
  });
});
