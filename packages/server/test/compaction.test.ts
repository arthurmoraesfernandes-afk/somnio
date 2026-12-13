import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "@somnio/protocol";

import { addCompaction } from "../src/compaction.js";
import { eventRecords } from "../src/cloud-events.js";
import { ClaudeMapper } from "../src/drivers/claude.js";
import type { Sink } from "../src/drivers/types.js";
import { parseClaudeTranscript } from "../src/history/claude.js";
import { parseCodexRollout } from "../src/history/codex.js";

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
});
