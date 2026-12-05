import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { qwenHistory, qwenItems } from "../src/history/qwen.js";

const line = (o: object) => JSON.stringify(o) + "\n";

describe("Qwen Code history", () => {
  it("lists sessions and subagents, follows the active branch, and loads tools", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-qw-"));
    try {
      const pdir = path.join(root, "-work-app");
      fs.mkdirSync(path.join(pdir, "chats"), { recursive: true });
      const base = { sessionId: "s1", cwd: "/work/app", version: "0.29.4" };
      fs.writeFileSync(
        path.join(pdir, "chats", "s1.jsonl"),
        line({ ...base, uuid: "u1", parentUuid: null, type: "user", provenance: "real_user", timestamp: "2026-12-05T10:00:00.000Z", message: { role: "user", parts: [{ text: "Fix the login bug" }] } }) +
          // An abandoned branch (rewound): never shown.
          line({ ...base, uuid: "x1", parentUuid: "u1", type: "assistant", model: "qwen3-coder", timestamp: "2026-12-05T10:00:01.000Z", message: { role: "model", parts: [{ text: "old answer" }] } }) +
          line({ ...base, uuid: "a1", parentUuid: "u1", type: "assistant", model: "qwen3-coder-plus", timestamp: "2026-12-05T10:00:02.000Z", message: { role: "model", parts: [{ text: "Let me look.", thought: true }, { text: "Reading it." }, { functionCall: { id: "c1", name: "read_file", args: { absolute_path: "/work/app/login.ts" } } }] } }) +
          line({ ...base, uuid: "r1", parentUuid: "a1", type: "tool_result", timestamp: "2026-12-05T10:00:03.000Z", message: { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { output: "export const x = 1;" } } }] } }) +
          line({ ...base, uuid: "t1", parentUuid: "r1", type: "system", subtype: "custom_title", timestamp: "2026-12-05T10:00:04.000Z", systemPayload: { customTitle: "Login bug", titleSource: "auto" } }) +
          // Malformed but valid JSON, and a trailing side record anchored to an older turn: neither may hide the active branch.
          line({ ...base, uuid: "m1", parentUuid: "t1", type: "assistant", message: { parts: {} } }) +
          line({ ...base, uuid: "m2", parentUuid: "m1", type: "assistant", message: { parts: [null, 7] } }) +
          line({ ...base, uuid: "z1", parentUuid: "u1", type: "system", subtype: "generated_ui_state", systemPayload: {} })
      );
      // A session started over ACP, whose title is not a string.
      fs.writeFileSync(
        path.join(pdir, "chats", "s2.jsonl"),
        line({ ...base, sessionId: "s2", uuid: "v0", parentUuid: null, type: "system", subtype: "session_source", systemPayload: { sourceType: "acp", sourceId: "zed" } }) +
          line({ ...base, sessionId: "s2", uuid: "v1", parentUuid: "v0", type: "system", subtype: "custom_title", systemPayload: { customTitle: 5 } }) +
          line({ ...base, sessionId: "s2", uuid: "v2", parentUuid: "v1", type: "user", provenance: "real_user", systemPayload: { displayText: "Ship it", hookContext: "ctx" }, message: { parts: [{ text: "Ship it" }, { text: "<qwen:user-prompt-submit-context>\nctx\n</qwen:user-prompt-submit-context>" }] } })
      );
      // One record far larger than the sampled head and tail.
      fs.writeFileSync(path.join(pdir, "chats", "s3.jsonl"), line({ ...base, sessionId: "s3", uuid: "w1", parentUuid: null, type: "user", message: { parts: [{ text: "x".repeat(200_000) }] } }));
      const sdir = path.join(pdir, "subagents", "s1");
      fs.mkdirSync(sdir, { recursive: true });
      fs.writeFileSync(path.join(sdir, "agent-ag1.jsonl"), line({ ...base, uuid: "g1", parentUuid: null, type: "user", isSidechain: true, timestamp: "2026-12-05T10:00:05.000Z", message: { role: "user", parts: [{ text: "find callers" }] } }));
      fs.writeFileSync(path.join(sdir, "agent-ag1.meta.json"), JSON.stringify({ agentId: "ag1", agentType: "Explore", description: "Find callers", status: "completed", parentAgentId: null }));
      // A nested fork launched by ag1, whose task is a launch-prompt record.
      fs.writeFileSync(
        path.join(sdir, "agent-ag2.jsonl"),
        line({ ...base, uuid: "k1", parentUuid: null, type: "system", subtype: "agent_launch_prompt", isSidechain: true, systemPayload: { displayText: "check tests" } }) +
          line({ ...base, uuid: "k2", parentUuid: "k1", type: "assistant", isSidechain: true, message: { parts: [{ functionCall: { id: "c9", name: "run_shell_command", args: { command: "npm test" } } }] } }) +
          line({ ...base, uuid: "k3", parentUuid: "k2", type: "tool_result", isSidechain: true, toolCallResult: { callId: "c9", status: "cancelled" }, message: { parts: [{ functionResponse: { name: "run_shell_command", response: { output: "stopped" } } }] } })
      );
      fs.writeFileSync(path.join(sdir, "agent-ag2.meta.json"), JSON.stringify({ agentId: "ag2", agentType: "general", description: "", parentAgentId: "ag1" }));

      const entries = await scanHistory(qwenHistory, root, "qwen");
      const top = entries.find((e) => e.kind === "top")!;
      expect(top).toMatchObject({ id: "h:qwen:s1", title: "Login bug", cwd: "/work/app", origin: "cli", model: "qwen3-coder-plus" });
      const sub = entries.find((e) => e.id === "h:qwen:s1:ag1")!;
      expect(sub).toMatchObject({ kind: "subagent", parentId: "h:qwen:s1", title: "Find callers" });
      expect(await qwenHistory.load(sub)).toMatchObject([{ type: "user", text: "find callers" }]);
      const nested = entries.find((e) => e.id === "h:qwen:s1:ag2")!;
      expect(nested).toMatchObject({ kind: "subagent", parentId: "h:qwen:s1:ag1", title: "check tests" });
      expect(await qwenHistory.load(nested)).toMatchObject([{ type: "user", text: "check tests" }, { type: "tool", id: "c9", status: "error", output: "stopped" }]);
      const acp = entries.find((e) => e.id === "h:qwen:s2")!;
      expect(acp).toMatchObject({ origin: "ide", title: "Ship it", originDetail: "qwen 0.29.4 acp" });
      expect(await qwenHistory.load(acp)).toMatchObject([{ type: "user", text: "Ship it" }]);
      expect(entries.find((e) => e.id === "h:qwen:s3")).toMatchObject({ kind: "top", title: "Untitled" });

      const items = await qwenHistory.load(top);
      expect(items.map((i) => i.type)).toEqual(["user", "thinking", "assistant", "tool"]);
      expect(items.some((i) => (i as any).text === "old answer")).toBe(false);
      expect(items[3]).toMatchObject({ id: "c1", name: "read_file", output: "export const x = 1;" });
      expect(qwenItems([{ uuid: "a", type: "user", provenance: "real_user", message: { parts: [{ text: "hi" }, { text: "<qwen:user-prompt-submit-context>\nx\n</qwen:user-prompt-submit-context>" }] } }])).toMatchObject([{ text: "hi" }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-reads a subagent when only its metadata changes, and tolerates odd fields", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-qw-"));
    try {
      const sdir = path.join(root, "-p", "subagents", "s1");
      fs.mkdirSync(sdir, { recursive: true });
      const file = path.join(sdir, "agent-c.jsonl");
      const meta = path.join(sdir, "agent-c.meta.json");
      fs.writeFileSync(file, line({ sessionId: "s1", uuid: "1", parentUuid: null, type: "user", isSidechain: true, timestamp: { toString: null }, message: { parts: [{ text: "go" }] } }));
      fs.writeFileSync(meta, JSON.stringify({ agentId: "c", parentAgentId: "aa" }));
      const old = new Date("2026-01-01T00:00:00Z");
      fs.utimesSync(meta, old, old);
      const cache = new Map();
      expect((await scanHistory(qwenHistory, root, "qwen", cache))[0]).toMatchObject({ parentId: "h:qwen:s1:aa", title: "go" });
      fs.writeFileSync(meta, JSON.stringify({ agentId: "c", parentAgentId: "bb" }));
      const older = new Date("2026-01-01T00:00:01Z");
      fs.utimesSync(meta, older, older);
      expect((await scanHistory(qwenHistory, root, "qwen", cache))[0]).toMatchObject({ parentId: "h:qwen:s1:bb" });

      const items = qwenItems([
        { uuid: "a", type: "assistant", timestamp: { toString: null }, message: { parts: [{ functionCall: { id: "t", name: "x", args: {} } }] } },
        { uuid: "b", parentUuid: "a", type: "tool_result", toolCallResult: { callId: "t", status: "constructor" }, message: { parts: [{ functionResponse: { id: "t", response: { output: "ok" } } }] } },
      ]);
      expect(items).toMatchObject([{ type: "tool", status: "done", output: "ok" }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
