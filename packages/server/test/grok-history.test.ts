import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { grokHistory, grokItems } from "../src/history/grok.js";

const jsonl = (...rs: object[]) => rs.map((r) => JSON.stringify(r)).join("\n") + "\n";
const upd = (update: object, timestamp = 1000, method = "session/update") => ({ timestamp, method, params: { sessionId: "s", update } });

describe("Grok Build history", () => {
  it("lists sessions and subagents from summary.json and loads the update stream", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-gk-"));
    try {
      const pdir = path.join(root, encodeURIComponent("/work/app"));
      const top = path.join(pdir, "s1");
      // The child ran in another folder (its own cwd), so it sits in another bucket.
      const child = path.join(root, encodeURIComponent("/work/app/pkg"), "c1");
      fs.mkdirSync(path.join(top, "subagents", "c1"), { recursive: true });
      fs.mkdirSync(child, { recursive: true });
      fs.writeFileSync(path.join(top, "summary.json"), JSON.stringify({ info: { id: "s1", cwd: "/work/app" }, generated_title: "Fix login", created_at: "2026-12-05T10:00:00Z", current_model_id: "grok-4.6" }));
      fs.writeFileSync(
        path.join(top, "updates.jsonl"),
        jsonl(
          upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Fix the " }, _meta: { promptIndex: 0 } }, 1000),
          upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "login bug" }, _meta: { promptIndex: 0 } }, 1000),
          upd({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Looking." } }, 1001),
          upd({ sessionUpdate: "tool_call", toolCallId: "t1", title: "run_terminal_command", rawInput: { command: "npm test" }, _meta: { "x.ai/tool": { name: "run_terminal_command", kind: "execute" } } }, 1002),
          upd({ sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Execute `npm test`", content: [{ type: "content", content: { type: "text", text: "Run the tests." } }] }, 1002),
          upd({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed", content: [{ type: "content", content: { type: "text", text: "1 failed" } }] }, 1003),
          upd({ sessionUpdate: "subagent_spawned", subagent_id: "c1" }, 1004, "_x.ai/session/update"),
          upd({ sessionUpdate: "tool_call", toolCallId: "t3", title: "spawn_subagent", rawInput: { description: "Find callers" }, _meta: { "x.ai/tool": { name: "spawn_subagent", kind: "task" } } }, 1004),
          upd({ sessionUpdate: "tool_call_update", toolCallId: "t3", status: "completed", rawOutput: { type: "SubagentCompleted", output: "Two callers.", subagent_id: "c1" } }, 1004),
          upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found " } }, 1005),
          upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "it." } }, 1005),
          // A tool that never finished, and malformed lines.
          upd({ sessionUpdate: "tool_call", toolCallId: "t2", title: "read_file", rawInput: "nope" }, 1006),
          { params: null },
          upd({ sessionUpdate: "tool_call_update", content: "x" }, 1007),
          upd({ sessionUpdate: "turn_completed" }, 1008, "_x.ai/session/update")
        )
      );
      fs.writeFileSync(path.join(top, "subagents", "c1", "meta.json"), JSON.stringify({ parent_session_id: "s1", child_session_id: "c1", description: "Find callers", child_cwd: "/work/app" }));
      fs.writeFileSync(path.join(child, "summary.json"), JSON.stringify({ info: { id: "c1", cwd: "/work/app" }, session_kind: "subagent" }));
      fs.writeFileSync(path.join(child, "updates.jsonl"), jsonl(upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "find callers" }, _meta: { promptIndex: 0 } }, 1004)));

      const entries = await scanHistory(grokHistory, root, "grok");
      const s = entries.find((e) => e.id === "h:grok:s1")!;
      expect(s).toMatchObject({ kind: "top", title: "Fix login", cwd: "/work/app", origin: "cli", model: "grok-4.6", updatedAt: 1008_000 });
      expect(entries.find((e) => e.id === "h:grok:c1")).toMatchObject({ kind: "subagent", parentId: "h:grok:s1", title: "Find callers" });

      const items = await grokHistory.load(s);
      expect(items.map((i) => i.type)).toEqual(["user", "thinking", "tool", "tool", "assistant", "tool"]);
      expect(items[3]).toMatchObject({ id: "t3", kind: "agent", childSessionId: "h:grok:c1", output: "Two callers." });
      expect(items[0]).toMatchObject({ text: "Fix the login bug" });
      expect(items[2]).toMatchObject({ id: "t1", name: "run_terminal_command", title: "Execute `npm test`", status: "error", output: "1 failed" });
      expect(items[4]).toMatchObject({ text: "Found it." });
      expect(items[5]).toMatchObject({ id: "t2", status: "error" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("splits separate prompts", () => {
    const items = grokItems([
      upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "a" }, _meta: { promptIndex: 0 } }),
      upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "b" }, _meta: { promptIndex: 1 } }),
    ]);
    expect(items.map((i: any) => i.text)).toEqual(["a", "b"]);
    // Untagged agent chunks either side of a finished turn stay apart; odd fields never break a load.
    const odd = grokItems([
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" } }),
      upd({ sessionUpdate: "turn_completed" }, 1, "_x.ai/session/update"),
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two" } }),
      upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "u" }, _meta: { promptIndex: { toString: 4 } } }),
      upd({ sessionUpdate: "tool_call", toolCallId: "x", title: "run_terminal_command", rawInput: { command: { toString: null } }, _meta: { "x.ai/tool": { name: "run_terminal_command" } } }),
      upd({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "constructor" }),
    ]);
    expect(odd.map((i: any) => i.text ?? i.status)).toEqual(["one", "two", "u", "error"]);
  });
});
