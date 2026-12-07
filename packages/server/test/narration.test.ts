import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { ClaudeMapper, claudeExtraArgs, versionHasThinkingDisplay } from "../src/drivers/claude.js";
import { isNarrationSignature, narrationIndexes } from "../src/drivers/narration.js";
import { claudeHistory } from "../src/history/claude.js";
import { scanHistory } from "../src/history/common.js";
import type { TranscriptItem } from "@somnio/protocol";

/** A protobuf length-delimited field. */
function ld(num: number, body: Uint8Array): Uint8Array {
  const head: number[] = [num * 8 + 2];
  let n = body.length;
  while (n > 127) (head.push((n % 128) | 128), (n = Math.floor(n / 128)));
  head.push(n);
  return Uint8Array.from([...head, ...body]);
}
const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
/** A signature shaped like the server's: noise fields around 2 > 1 > 8 = kind. */
function signature(kind: string): string {
  const inner = cat(Uint8Array.from([0x08, 0x96, 0x01]), ld(3, new Uint8Array(40).fill(7)), ld(8, Buffer.from(kind)));
  return Buffer.from(cat(ld(1, new Uint8Array(200).fill(1)), Uint8Array.from([0x11, 1, 2, 3, 4, 5, 6, 7, 8]), ld(2, ld(1, inner)))).toString("base64");
}

describe("progress updates between tool calls", () => {
  it("reads the narration tag from a thinking signature", () => {
    expect(isNarrationSignature(signature("narration"))).toBe(true);
    expect(isNarrationSignature(signature("summary"))).toBe(false);
    expect(isNarrationSignature("not base64 protobuf!!")).toBe(false);
    expect(isNarrationSignature(Buffer.from([0x12, 0xff, 0xff]).toString("base64"))).toBe(false);
    expect(isNarrationSignature(undefined)).toBe(false);
    expect([...narrationIndexes([{ type: "thinking", signature: signature("narration") }, { type: "text" }], [1])].sort()).toEqual([0, 1]);
  });

  it("shows a narration block as reply text, live and from the CLI's own index list", () => {
    const items: TranscriptItem[] = [];
    const sink: any = {
      sessionId: "root",
      upsert: (it: TranscriptItem) => {
        const i = items.findIndex((x) => x.id === it.id);
        if (i >= 0) items[i] = it;
        else items.push(it);
      },
      appendText: (id: string, kind: any, text: string) => {
        const cur = items.find((x) => x.id === id) as any;
        if (cur) cur.text += text;
        else items.push({ type: kind, id, text, at: 0 } as any);
      },
      patchSummary: () => undefined,
      getItem: (id: string) => items.find((x) => x.id === id),
      setOptions: () => undefined,
      child: () => sink,
    };
    const m = new ClaudeMapper(sink);
    const ev = (event: any) => m.handle({ type: "stream_event", parent_tool_use_id: null, event });
    ev({ type: "message_start", message: { id: "m1" } });
    ev({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Weighing options." } });
    ev({ type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "Found it. Editing auth.py." } });
    // One frame per block, as the SDK sends them: reasoning, then the tagged progress update, then the call.
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "thinking", thinking: "Weighing options.", signature: signature("summary") }] } });
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "thinking", thinking: "Found it. Editing auth.py.", signature: signature("narration") }] } });
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }] } });
    expect(items.map((i) => [i.type, i.id])).toEqual([
      ["thinking", "m1:0"],
      ["assistant", "m1:1"],
      ["tool", "t1"],
    ]);
    // An unrecognized signature still counts when the CLI lists the block.
    m.handle({ type: "assistant", parent_tool_use_id: null, narration_block_indexes: [0], message: { id: "m2", content: [{ type: "thinking", thinking: "Next, the tests.", signature: "x" }] } });
    expect(items.at(-1)).toMatchObject({ type: "assistant", text: "Next, the tests." });
    // Empty (omitted) blocks still show nothing.
    m.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m3", content: [{ type: "thinking", thinking: "", signature: signature("narration") }] } });
    expect(items).toHaveLength(4);
  });

  it("reads narration blocks in history as reply text", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-narr-"));
    fs.mkdirSync(path.join(root, "C--p"));
    const at = "2026-12-01T10:00:00.000Z";
    const lines = [
      { type: "user", sessionId: "n1", uuid: "u1", entrypoint: "cli", cwd: "C:\\p", timestamp: at, message: { role: "user", content: "fix it" } },
      { type: "assistant", sessionId: "n1", uuid: "a1", timestamp: at, message: { id: "m", role: "assistant", content: [{ type: "thinking", thinking: "private", signature: signature("summary") }] } },
      { type: "assistant", sessionId: "n1", uuid: "a2", timestamp: at, message: { id: "m", role: "assistant", content: [{ type: "thinking", thinking: "Checking the config next.", signature: signature("narration") }] } },
    ];
    fs.writeFileSync(path.join(root, "C--p", "n1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const entries = await scanHistory(claudeHistory, root, "claude");
    const items = await claudeHistory.load(entries.find((e) => e.id === "h:claude:n1")!);
    expect(items.map((i) => [i.type, (i as any).text])).toEqual([
      ["user", "fix it"],
      ["thinking", "private"],
      ["assistant", "Checking the config next."],
    ]);
  });
});

describe("Claude thinking display", () => {
  it("asks for summarized thinking unless the args pick a display or turn thinking off", () => {
    expect(claudeExtraArgs([])).toEqual({ "thinking-display": "summarized" });
    expect(claudeExtraArgs(["--thinking-display", "omitted"])).toEqual({ "thinking-display": "omitted" });
    expect(claudeExtraArgs(["--thinking=disabled"])).toEqual({ thinking: "disabled" });
    expect(claudeExtraArgs(["--add-dir", "/x"])).toEqual({ "add-dir": "/x", "thinking-display": "summarized" });
    expect(claudeExtraArgs([], false)).toEqual({});
  });

  it("only sends the flag to CLIs that know it (2.1.94 and later)", () => {
    expect(versionHasThinkingDisplay("2.1.337 (Claude Code)")).toBe(true);
    expect(versionHasThinkingDisplay("2.1.94")).toBe(true);
    expect(versionHasThinkingDisplay("2.2.0")).toBe(true);
    expect(versionHasThinkingDisplay("2.1.92 (Claude Code)")).toBe(false);
    expect(versionHasThinkingDisplay("1.9.999")).toBe(false);
    expect(versionHasThinkingDisplay("unknown")).toBe(false);
  });
});
