import { describe, expect, it } from "vitest";

import { ClaudeMapper } from "../src/drivers/claude.js";
import type { Sink } from "../src/drivers/types.js";
import { argsToFlagMap } from "../src/drivers/types.js";
import type { TranscriptItem } from "@somnio/protocol";

function fakeCtx() {
  const sessions = new Map<string, { items: TranscriptItem[]; summary: any }>();
  const make = (id: string): Sink => {
    sessions.set(id, { items: [], summary: {} });
    const s = sessions.get(id)!;
    return {
      sessionId: id,
      upsert: (item) => {
        const i = s.items.findIndex((x) => x.id === item.id);
        if (i >= 0) s.items[i] = item;
        else s.items.push(item);
      },
      appendText: (itemId, kind, text) => {
        const cur = s.items.find((x) => x.id === itemId) as any;
        if (cur) cur.text = (cur.text ?? "") + text;
        else s.items.push({ type: kind as "assistant", id: itemId, text });
      },
      patchSummary: (p) => Object.assign(s.summary, p),
      getItem: (id2) => s.items.find((x) => x.id === id2),
    };
  };
  const root = make("root");
  const ctx = { ...root, sessionId: "root", setOptions: () => undefined, child: (key: string) => (sessions.has(`root~${key}`) ? { ...make(`root~${key}`) } : make(`root~${key}`)) };
  // keep child sinks stable
  const childSinks = new Map<string, Sink>();
  ctx.child = (key: string) => {
    if (!childSinks.has(key)) childSinks.set(key, make(`root~${key}`));
    return childSinks.get(key)!;
  };
  return { ctx, sessions };
}

describe("Claude mapper", () => {
  it("streams text, routes subagent messages to a child session, and closes it on result", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    m.handle({ type: "system", subtype: "init", session_id: "native-1", model: "claude-opus-5-5", permissionMode: "default", slash_commands: ["compact"] });
    expect(sessions.get("root")!.summary).toMatchObject({ nativeId: "native-1", model: "claude-opus-5-5", mode: "default" });
    m.handle({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg1" } } });
    m.handle({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } });
    m.handle({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } } });
    expect(sessions.get("root")!.items[0]).toMatchObject({ id: "msg1:0", text: "Hello" });
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "msg1", content: [{ type: "text", text: "Hello" }, { type: "tool_use", id: "tu1", name: "Task", input: { description: "Explore", prompt: "look around" } }] } });
    const tool = sessions.get("root")!.items.find((i) => i.type === "tool") as any;
    expect(tool).toMatchObject({ kind: "agent", childSessionId: "root~tu1", status: "running" });
    m.handle({ type: "assistant", parent_tool_use_id: "tu1", message: { id: "msg2", content: [{ type: "text", text: "child text" }] } });
    const child = sessions.get("root~tu1")!;
    expect(child.items.map((i) => i.type)).toEqual(["user", "assistant"]);
    m.handle({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "done!" }] } });
    expect(sessions.get("root")!.items.find((i) => i.type === "tool")).toMatchObject({ status: "done", output: "done!" });
    expect(child.summary.status).toBe("closed");
    m.handle({ type: "result", subtype: "success", uuid: "r1", total_cost_usd: 0.01, duration_ms: 1000, num_turns: 2, is_error: false });
    expect(sessions.get("root")!.summary.status).toBe("idle");
  });

  it("labels the calls a tool_use_summary covers, keeping their results", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/p/a.txt" } }, { type: "tool_use", id: "b", name: "Read", input: { file_path: "/p/b.txt" } }] } });
    m.handle({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "1" }, { type: "tool_result", tool_use_id: "b", content: "2" }] } });
    m.handle({ type: "tool_use_summary", summary: " Read a.txt and\nb.txt ", preceding_tool_use_ids: ["a", "b", "unknown"] });
    const tools = sessions.get("root")!.items.filter((i) => i.type === "tool") as any[];
    expect(tools.map((t) => [t.summary, t.status, t.output])).toEqual([
      ["Read a.txt and b.txt", "done", "1"],
      ["Read a.txt and b.txt", "done", "2"],
    ]);
  });

  it("prices each turn as the change in the SDK's running total", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    const results = () => sessions.get("root")!.items.filter((i) => i.type === "result") as any[];
    m.handle({ type: "result", subtype: "success", uuid: "r1", total_cost_usd: 0.05, is_error: false });
    m.handle({ type: "result", subtype: "success", uuid: "r2", total_cost_usd: 0.08, is_error: false });
    // A lower total: the running total restarted (/clear), so it is this turn's own price.
    m.handle({ type: "result", subtype: "success", uuid: "r3", total_cost_usd: 0.02, is_error: false });
    expect(results().map((r) => [r.costUsd && Number(r.costUsd.toFixed(4)), r.sessionCostUsd])).toEqual([
      [0.05, 0.05],
      [0.03, 0.08],
      [0.02, 0.02],
    ]);
  });

  it("treats a zero total as a reset baseline", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    for (const [uuid, total] of [["r1", 0.05], ["r2", 0], ["r3", 0.08]] as const) m.handle({ type: "result", subtype: "success", uuid, total_cost_usd: total, is_error: false });
    const r = sessions.get("root")!.items.filter((i) => i.type === "result") as any[];
    expect(r[2].costUsd).toBeCloseTo(0.08);
    // A resumed session whose first total is zero prices the next turn in full.
    const fresh = fakeCtx();
    const m2 = new ClaudeMapper(fresh.ctx as any, true);
    m2.handle({ type: "result", subtype: "success", uuid: "a", total_cost_usd: 0, is_error: false });
    m2.handle({ type: "result", subtype: "success", uuid: "b", total_cost_usd: 0.04, is_error: false });
    const r2 = fresh.sessions.get("root")!.items.filter((i) => i.type === "result") as any[];
    expect(r2[1].costUsd).toBeCloseTo(0.04);
  });

  it("leaves a resumed session's first turn unpriced, since its total carries earlier turns", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any, true);
    m.handle({ type: "result", subtype: "success", uuid: "r1", total_cost_usd: 1.5, is_error: false });
    m.handle({ type: "result", subtype: "success", uuid: "r2", total_cost_usd: 1.6, is_error: false });
    const [a, b] = sessions.get("root")!.items.filter((i) => i.type === "result") as any[];
    expect(a.costUsd).toBeUndefined();
    expect(a.sessionCostUsd).toBe(1.5);
    expect(b.costUsd).toBeCloseTo(0.1);
  });

  it("keeps a background subagent working until its task ends, with its model and window use", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "tu9", name: "Agent", input: { description: "List files", prompt: "ls" } }] } });
    m.handle({ type: "system", subtype: "task_started", task_id: "t9", tool_use_id: "tu9" });
    m.handle({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tu9", content: "launched" }] }, tool_use_result: { isAsync: true, status: "async_launched", resolvedModel: "claude-haiku-5-5" } });
    const child = sessions.get("root~tu9")!;
    expect(child.summary).toMatchObject({ status: "running", model: "claude-haiku-5-5", nativeId: "agent-t9" });
    m.handle({ type: "assistant", parent_tool_use_id: "tu9", message: { id: "c1", model: "claude-haiku-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 20000, output_tokens: 90 }, content: [{ type: "text", text: "empty folder" }] } });
    expect(child.summary.context).toEqual({ used: 20100 });
    // Task events for other tools (a background shell) are not subagents.
    m.handle({ type: "system", subtype: "task_updated", task_id: "other", patch: { status: "completed" } });
    expect(child.summary.status).toBe("running");
    m.handle({ type: "system", subtype: "task_notification", task_id: "t9", tool_use_id: "tu9", status: "completed", summary: "Folder is empty.", summary_is_report: true });
    expect(child.summary.status).toBe("closed");
    expect(child.items.filter((i) => i.type === "assistant").map((i) => (i as any).text)).toEqual(["empty folder", "Folder is empty."]);
    // The same report again (or one equal to its last reply) adds nothing.
    m.handle({ type: "system", subtype: "task_notification", task_id: "t9", tool_use_id: "tu9", status: "completed", summary: "Folder is empty." });
    expect(child.items.filter((i) => i.type === "assistant")).toHaveLength(2);
  });

  it("keeps a turn running when init arrives after the prompt", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    m.turnOpen = true;
    ctx.patchSummary({ status: "running" });
    m.handle({ type: "system", subtype: "init", session_id: "native-1", model: "claude-opus-5-5", permissionMode: "default" });
    expect(sessions.get("root")!.summary).toMatchObject({ nativeId: "native-1", status: "running" });
    m.handle({ type: "result", subtype: "success", uuid: "r1", is_error: false });
    expect(sessions.get("root")!.summary.status).toBe("idle");
    m.handle({ type: "system", subtype: "init", session_id: "native-1" });
    expect(sessions.get("root")!.summary.status).toBe("idle");
  });

  it("keeps one reply when the final message numbers its blocks differently from the stream", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    const ev = (event: any) => m.handle({ type: "stream_event", parent_tool_use_id: null, event });
    ev({ type: "message_start", message: { id: "m1" } });
    ev({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } });
    ev({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Dreams " } });
    ev({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "are theater." } });
    // The finished message leaves the thinking block out, so its text sits at index 0.
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "Dreams are theater." }] } });
    const items = sessions.get("root")!.items;
    expect(items.filter((i) => i.type === "assistant")).toEqual([{ type: "assistant", id: "m1:1", text: "Dreams are theater.", at: expect.any(Number) }]);
    expect(items.filter((i) => i.type === "thinking")).toHaveLength(1);
  });

  it("matches final blocks to streamed items one to one, by kind", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    const ev = (event: any) => m.handle({ type: "stream_event", parent_tool_use_id: null, event });
    ev({ type: "message_start", message: { id: "m2" } });
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Same" } });
    ev({ type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "t" } });
    ev({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Sa" } });
    // One message per block, a block whose stream was cut short, repeats, and a block never streamed.
    const final = (text: string) => m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m2", content: [{ type: "text", text }] } });
    final("Same");
    final("Same"); // sent again before the next block: lands where it was
    final("Same too");
    final("Extra");
    final("Extra");
    const texts = sessions.get("root")!.items.filter((i) => i.type === "assistant").map((i: any) => [i.id, i.text]);
    expect(texts).toEqual([
      ["m2:0", "Same"],
      ["m2:2", "Same too"],
      ["m2:final:0", "Extra"],
    ]);
    expect(sessions.get("root")!.items.find((i) => i.type === "thinking")).toMatchObject({ id: "m2:1", text: "t" });
  });

  it("keeps two identical blocks of one final message apart", () => {
    const { ctx, sessions } = fakeCtx();
    const m = new ClaudeMapper(ctx as any);
    m.handle({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m3" } } });
    m.handle({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Same" } } });
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m3", content: [{ type: "text", text: "Same" }, { type: "text", text: "Same" }] } });
    expect(sessions.get("root")!.items.filter((i) => i.type === "assistant").map((i) => i.id)).toEqual(["m3:0", "m3:final:0"]);
  });

  it("turns CLI-style args into SDK flags", () => {
    expect(argsToFlagMap(["--add-dir", "/x", "--verbose", "--max-turns=3"])).toEqual({ "add-dir": "/x", verbose: null, "max-turns": "3" });
  });
});
