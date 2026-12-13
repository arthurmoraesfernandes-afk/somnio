import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "@somnio/protocol";

import { addCompaction } from "../src/compaction.js";
import { eventRecords } from "../src/cloud-events.js";
import { ClaudeMapper } from "../src/drivers/claude.js";
import type { Sink } from "../src/drivers/types.js";
import { parseClaudeTranscript } from "../src/history/claude.js";
import { parseCodexRollout } from "../src/history/codex.js";
import { AcpMapper } from "../src/drivers/acp.js";
import { copilotItems } from "../src/history/copilot.js";
import { geminiItems } from "../src/history/gemini.js";
import { gooseItems } from "../src/history/goose.js";
import { kimiItems } from "../src/history/kimi.js";
import { parseOpencode } from "../src/history/opencode.js";
import { qwenItems } from "../src/history/qwen.js";

const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n1. Primary Request: fix the parser.";

const shown = (items: TranscriptItem[]) => items.map((i) => (i.type === "notice" ? `notice:${i.text}${i.detail ? `+${i.detail.slice(0, 12)}` : ""}` : i.type));

describe("compaction summaries", () => {
  it("Claude history: one marker that holds the summary, never a pasted message", async () => {
    const items = await parseClaudeTranscript([
      { type: "user", uuid: "u1", timestamp: "2026-12-13T10:00:00Z", message: { role: "user", content: "fix the parser" } },
      { type: "assistant", uuid: "a1", timestamp: "2026-12-13T10:00:01Z", message: { content: [{ type: "text", text: "On it." }] } },
      { type: "system", subtype: "compact_boundary", uuid: "b1", timestamp: "2026-12-13T10:05:00Z", content: "Conversation compacted" },
      { type: "user", uuid: "s1", isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: "2026-12-13T10:05:01Z", message: { role: "user", content: SUMMARY } },
      { type: "user", uuid: "u2", timestamp: "2026-12-13T10:06:00Z", message: { role: "user", content: "continue" } },
    ]);
    expect(shown(items)).toEqual(["user", "assistant", "notice:Conversation compacted+This session", "user"]);
    expect(items[2]).toMatchObject({ id: "b1", compaction: true, detail: SUMMARY });
  });

  it("Claude cloud events: an unflagged summary is recognised by its opening line", async () => {
    const records = eventRecords([
      { type: "user", uuid: "u1", created_at: "2026-12-13T10:00:00Z", message: { role: "user", content: "hello" } },
      { type: "system", subtype: "compact_boundary", uuid: "b1", created_at: "2026-12-13T10:05:00Z" },
      { user: { uuid: "s1", internal_anthropic_catchall: { isSynthetic: true, message: { role: "user", content: [{ type: "text", text: SUMMARY }] } } }, created_at: "2026-12-13T10:05:01Z" },
    ]);
    const items = await parseClaudeTranscript(records, undefined, true);
    expect(shown(items)).toEqual(["user", "notice:Conversation compacted+This session"]);
  });

  it("a summary with no marker before it still becomes the marker", async () => {
    const items = await parseClaudeTranscript([{ type: "user", uuid: "s1", isCompactSummary: true, message: { role: "user", content: SUMMARY } }]);
    expect(items).toEqual([expect.objectContaining({ type: "notice", id: "s1", text: "Conversation compacted", compaction: true, detail: SUMMARY })]);
  });

  it("two compactions stay two markers", () => {
    const items: TranscriptItem[] = [];
    addCompaction(items, { id: "b1", text: "Conversation compacted" });
    addCompaction(items, { id: "s1", text: "Conversation compacted", summary: "first" });
    addCompaction(items, { id: "s2", text: "Conversation compacted", summary: "second" });
    expect(items.map((i) => (i as any).detail)).toEqual(["first", "second"]);
    items.push({ type: "user", id: "u", text: "go" });
    addCompaction(items, { id: "b3", text: "Conversation compacted" });
    expect(items).toHaveLength(4);
    // A marker with no summary yet, then another: two compactions.
    const bare: TranscriptItem[] = [];
    addCompaction(bare, { id: "b1", text: "Conversation compacted" });
    addCompaction(bare, { id: "b2", text: "Conversation compacted" });
    expect(bare.map((i) => i.id)).toEqual(["b1", "b2"]);
  });

  it("Codex history: the compacted record's summary merges with context_compacted, in either order", async () => {
    const ts = "2026-12-13T10:00:00Z";
    for (const order of [0, 1]) {
      const parts = [
        { timestamp: ts, type: "compacted", payload: { message: "Summary of earlier work", replacement_history: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Summary of earlier work" }] }] } },
        { timestamp: ts, type: "event_msg", payload: { type: "context_compacted" } },
      ];
      const items = await parseCodexRollout([
        { timestamp: ts, type: "event_msg", payload: { type: "user_message", message: "list files" } },
        ...(order ? parts.reverse() : parts),
        { timestamp: ts, type: "event_msg", payload: { type: "agent_message", message: "done" } },
      ]);
      expect(shown(items)).toEqual(["user", "notice:Context compacted+Summary of e", "assistant"]);
    }
    // A remote compaction leaves the record's message empty: still one marker, in either order.
    for (const order of [0, 1]) {
      const parts = [
        { timestamp: ts, type: "compacted", payload: { message: "", replacement_history: [] } },
        { timestamp: ts, type: "event_msg", payload: { type: "context_compacted" } },
      ];
      const items = await parseCodexRollout([{ timestamp: ts, type: "event_msg", payload: { type: "user_message", message: "hi" } }, ...(order ? parts.reverse() : parts)]);
      expect(shown(items)).toEqual(["user", "notice:Context compacted"]);
    }
    // Two compactions with a message between them stay two.
    const two = await parseCodexRollout([
      { timestamp: ts, type: "compacted", payload: { message: "" } },
      { timestamp: ts, type: "event_msg", payload: { type: "context_compacted" } },
      { timestamp: ts, type: "event_msg", payload: { type: "agent_message", message: "ok" } },
      { timestamp: ts, type: "compacted", payload: { message: "" } },
      { timestamp: ts, type: "event_msg", payload: { type: "context_compacted" } },
    ]);
    expect(shown(two)).toEqual(["notice:Context compacted", "assistant", "notice:Context compacted"]);
  });

  it("Claude live: the summary message opens the marker the boundary upserted", () => {
    const items: TranscriptItem[] = [];
    const sink: Sink = {
      sessionId: "root",
      upsert: (item) => {
        const i = items.findIndex((x) => x.id === item.id);
        if (i >= 0) items[i] = item;
        else items.push(item);
      },
      appendText: () => undefined,
      patchSummary: () => undefined,
      getItem: (id) => items.find((x) => x.id === id),
    };
    const m = new ClaudeMapper({ ...sink, setOptions: () => undefined, child: () => sink });
    m.handle({ type: "system", subtype: "compact_boundary", uuid: "b1", compact_metadata: { trigger: "auto", pre_tokens: 1 } });
    m.handle({ type: "user", uuid: "s1", parent_tool_use_id: null, isSynthetic: true, message: { role: "user", content: SUMMARY } });
    expect(items).toEqual([expect.objectContaining({ type: "notice", id: "b1", compaction: true, detail: SUMMARY })]);
  });

  it("Gemini history: the state snapshot and its acknowledgement become the marker", () => {
    const items = geminiItems({
      messages: [
        { id: "u1", type: "user", content: [{ text: "fix it" }] },
        { id: "g1", type: "gemini", content: [{ text: "Working." }] },
        { id: "s1", type: "user", content: [{ text: "<state_snapshot>\n<overall_goal>fix it</overall_goal>\n</state_snapshot>" }] },
        { id: "g2", type: "gemini", content: [{ text: "Got it. Thanks for the additional context!" }] },
        { id: "u2", type: "user", content: [{ text: "next" }] },
      ],
      meta: {},
    });
    expect(shown(items)).toEqual(["user", "assistant", "notice:Context compacted+<state_snaps", "user"]);
  });

  it("Qwen history: chat_compression carries the summary", () => {
    const items = qwenItems([
      { type: "system", subtype: "chat_compression", uuid: "c1", timestamp: "2026-12-13T10:00:00Z", systemPayload: { info: {}, compressedHistory: [{ role: "user", parts: [{ text: "Summary so far" }] }, { role: "model", parts: [{ text: "Got it." }] }] } },
    ]);
    expect(shown(items)).toEqual(["notice:Context compacted+Summary so f"]);
  });

  it("OpenCode history: the compaction request and its summary reply are one marker", () => {
    const msg = (id: string, data: any) => ({ id, data: JSON.stringify(data) });
    const part = (id: string, message_id: string, data: any) => ({ id, message_id, data: JSON.stringify(data) });
    const items = parseOpencode(
      [msg("m1", { role: "user" }), msg("m2", { role: "assistant" }), msg("m3", { role: "user" }), msg("m4", { role: "assistant", mode: "compaction", summary: true }), msg("m5", { role: "user" })],
      [part("p1", "m1", { type: "text", text: "hi" }), part("p2", "m2", { type: "text", text: "hello" }), part("p3", "m3", { type: "compaction", auto: true }), part("p4", "m4", { type: "text", text: "We fixed the parser." }), part("p5", "m5", { type: "text", text: "go on" })]
    );
    expect(shown(items)).toEqual(["user", "assistant", "notice:Context compacted+We fixed the", "user"]);
  });

  it("Kimi history: apply_compaction carries the summary, in either form", () => {
    expect(shown(kimiItems([{ type: "context.apply_compaction", summary: "Display summary", time: 1 }]))).toEqual(["notice:Context compacted+Display summ"]);
    expect(shown(kimiItems([{ type: "context.apply_compaction", summary: { role: "user", content: [{ type: "text", text: "Legacy summary" }] } }]))).toEqual(["notice:Context compacted+Legacy summa"]);
  });

  it("Copilot history: compaction_complete carries summaryContent", () => {
    const items = copilotItems([
      { type: "session.compaction_start", data: {}, timestamp: "2026-12-13T10:00:00Z" },
      { type: "session.compaction_complete", data: { success: true, summaryContent: "Copilot summary" }, timestamp: "2026-12-13T10:00:01Z" },
    ]);
    expect(shown(items)).toEqual(["notice:Context compacted+Copilot summ"]);
  });

  it("Goose history: the hidden summary message becomes the marker", () => {
    const items = gooseItems([
      { id: 1, role: "user", content_json: JSON.stringify([{ type: "text", text: "Summary for the agent" }]), metadata_json: JSON.stringify({ userVisible: false, agentVisible: true, compactionSummary: true }), created_timestamp: 1 },
      { id: 2, role: "assistant", content_json: JSON.stringify([{ type: "text", text: "Your context was compacted" }]), metadata_json: JSON.stringify({ userVisible: false, agentVisible: true }), created_timestamp: 2 },
    ]);
    expect(shown(items)).toEqual(["notice:Context compacted+Summary for "]);
  });

  it("ACP live: compaction_update and summary chunks build one marker by its id", () => {
    const items: TranscriptItem[] = [];
    const ctx = {
      sessionId: "root",
      upsert: (item: TranscriptItem) => {
        const i = items.findIndex((x) => x.id === item.id);
        if (i >= 0) items[i] = item;
        else items.push(item);
      },
      appendText: () => undefined,
      patchSummary: () => undefined,
      getItem: (id: string) => items.find((x) => x.id === id),
      setOptions: () => undefined,
      child: () => ctx,
    };
    const m = new AcpMapper(ctx as never);
    m.onUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
    m.onUpdate({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "Part one, " } });
    m.onUpdate({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "part two." } });
    m.onUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
    expect(items).toEqual([expect.objectContaining({ type: "notice", id: "compact-c1", compaction: true, detail: "Part one, part two." })]);
    m.onUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: [{ type: "text", text: "Final summary" }] });
    expect(items).toEqual([expect.objectContaining({ detail: "Final summary" })]);
    m.onUpdate({ sessionUpdate: "compaction_update", compactionId: "c2", status: "in_progress" });
    m.onUpdate({ sessionUpdate: "compaction_update", compactionId: "c2", status: "cancelled" });
    expect(items[1]).toEqual(expect.not.objectContaining({ compaction: true }));
  });
});
