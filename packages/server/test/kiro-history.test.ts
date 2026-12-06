import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { kiroDataDb, kiroHistory } from "../src/history/kiro.js";

const jsonl = (...rs: object[]) => rs.map((r) => JSON.stringify(r)).join("\n") + "\n";

describe("Kiro CLI history", () => {
  it("reads 3.x sessions, 2.x classic sessions and the conversations database", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-ki-"));
    try {
      const v3 = path.join(root, "ab12cd", "sess_1");
      fs.mkdirSync(v3, { recursive: true });
      fs.writeFileSync(path.join(v3, "session.json"), JSON.stringify({ id: "sess_1", title: "Fix login", modelId: "claude-sonnet-4.5", workspacePaths: ["/work/app"], createdAt: "2026-12-05T10:00:00Z", lastModifiedAt: "2026-12-05T10:05:00Z" }));
      fs.writeFileSync(
        path.join(v3, "messages.jsonl"),
        jsonl(
          { timestamp: "2026-12-05T10:00:01Z", payload: { type: "turn_start", executionId: "e1" } },
          { timestamp: "2026-12-05T10:00:01Z", payload: { type: "user", content: "Fix the login bug" } },
          { timestamp: "2026-12-05T10:00:02Z", payload: { type: "assistant", operationType: "Reasoning", content: "Check auth.ts" } },
          { timestamp: "2026-12-05T10:00:03Z", payload: { type: "tool_call", toolCallId: "t1", toolName: "execute_bash", input: { command: "npm test" } } },
          { timestamp: "2026-12-05T10:00:04Z", payload: { type: "tool_result", toolCallId: "t1", content: [{ type: "text", text: "1 failed" }], status: "error" } },
          { timestamp: "2026-12-05T10:00:05Z", payload: { type: "assistant", content: "Fixed it." } },
          { timestamp: "2026-12-05T10:00:06Z", payload: { type: "turn_end" } }
        )
      );
      const cli = path.join(root, "cli");
      fs.mkdirSync(cli);
      fs.writeFileSync(path.join(cli, "c1.json"), JSON.stringify({ session_id: "c1", cwd: "/work/lib", created_at: "2026-12-04T09:00:00Z", updated_at: "2026-12-04T09:10:00Z", session_state: { rts_model_state: { model_info: { model_id: "auto" } } } }));
      fs.writeFileSync(
        path.join(cli, "c1.jsonl"),
        jsonl(
          { version: "v1", kind: "Prompt", data: { content: [{ kind: "text", data: "List files" }], meta: { timestamp: 1796378400 } } },
          { version: "v1", kind: "AssistantMessage", data: { content: [{ kind: "text", data: "Listing." }, { kind: "toolUse", data: { toolUseId: "u1", name: "fs_read", input: { operations: [{ path: "src" }] } } }] } },
          { version: "v1", kind: "ToolResults", data: { content: [{ kind: "toolResult", data: { toolUseId: "u1", content: [{ kind: "text", data: "a.ts" }], status: "success" } }] } }
        )
      );
      const { DatabaseSync } = (await import("node:sqlite")) as any;
      const db = new DatabaseSync(path.join(root, "data.sqlite3"));
      db.exec("CREATE TABLE conversations_v2 (key TEXT NOT NULL, conversation_id TEXT NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (key, conversation_id))");
      const state = {
        conversation_id: "conv1",
        model_info: { model_id: "claude-opus-4.5" },
        history: [
          { user: { content: { Prompt: { prompt: "Explain main.rs" } }, timestamp: "2026-12-03T08:00:00+00:00" }, assistant: { ToolUse: { message_id: "m1", content: "Reading.", tool_uses: [{ id: "x1", name: "fs_read", orig_name: "fs_read", args: { path: "main.rs" }, orig_args: { path: "main.rs" } }] } } },
          { user: { content: { ToolUseResults: { tool_use_results: [{ tool_use_id: "x1", content: [{ Text: "fn main() {}" }], status: "Success" }] } } }, assistant: { Response: { message_id: "m2", content: "It does nothing." } } },
        ],
      };
      db.prepare("INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)").run("/work/rs", "conv1", JSON.stringify(state), 1796200000000, 1796200500000);
      db.close();

      const entries = await scanHistory(kiroHistory, root, "kiro");
      const s3 = entries.find((e) => e.nativeId === "sess_1")!;
      expect(s3).toMatchObject({ title: "Fix login", cwd: "/work/app", model: "claude-sonnet-4.5", origin: "cli", kind: "top", updatedAt: Date.parse("2026-12-05T10:00:06Z") });
      expect(await kiroHistory.load(s3)).toMatchObject([
        { type: "user", text: "Fix the login bug" },
        { type: "thinking", text: "Check auth.ts" },
        { type: "tool", id: "t1", title: "npm test", kind: "execute", status: "error", output: "1 failed" },
        { type: "assistant", text: "Fixed it." },
      ]);
      const c1 = entries.find((e) => e.nativeId === "c1")!;
      expect(c1).toMatchObject({ title: "List files", cwd: "/work/lib", model: "auto", updatedAt: Date.parse("2026-12-04T09:10:00Z") });
      expect(await kiroHistory.load(c1)).toMatchObject([
        { type: "user", text: "List files", at: 1796378400_000 },
        { type: "assistant", text: "Listing." },
        { type: "tool", id: "u1", title: "Read src", status: "done", output: "a.ts" },
      ]);
      const conv = entries.find((e) => e.nativeId === "conv1")!;
      expect(conv).toMatchObject({ title: "Explain main.rs", cwd: "/work/rs", model: "claude-opus-4.5", createdAt: 1796200000000, updatedAt: 1796200500000 });
      expect(await kiroHistory.load(conv)).toMatchObject([
        { type: "user", text: "Explain main.rs" },
        { type: "assistant", text: "Reading." },
        { type: "tool", id: "x1", title: "Read main.rs", status: "done", output: "fn main() {}" },
        { type: "assistant", text: "It does nothing." },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds Kiro's data folder on each platform", () => {
    expect(kiroDataDb({}, "linux", "/home/u")).toBe(path.join("/home/u", ".local", "share", "kiro-cli", "data.sqlite3"));
    expect(kiroDataDb({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32", "C:\\Users\\u")).toBe(path.join("C:\\Users\\u\\AppData\\Roaming", "kiro-cli", "data.sqlite3"));
    expect(kiroDataDb({}, "darwin", "/Users/u")).toBe(path.join("/Users/u", "Library", "Application Support", "kiro-cli", "data.sqlite3"));
  });
});
