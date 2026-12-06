import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { gooseHistory } from "../src/history/goose.js";

const text = (t: string) => ({ type: "text", text: t });

async function makeDb(file: string) {
  const { DatabaseSync } = (await import("node:sqlite")) as any;
  const db = new DatabaseSync(file);
  // goose's schema (crates/goose/src/session/session_manager.rs), the columns the reader uses.
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', user_set_name BOOLEAN DEFAULT FALSE,
      session_type TEXT NOT NULL DEFAULT 'user', working_dir TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      provider_name TEXT, model_config_json TEXT, archived_at TIMESTAMP, parent_session_id TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT, session_id TEXT NOT NULL, role TEXT NOT NULL, content_json TEXT NOT NULL,
      created_timestamp INTEGER NOT NULL, timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP, tokens INTEGER, metadata_json TEXT);`);
  const s = db.prepare("INSERT INTO sessions (id, name, session_type, working_dir, created_at, updated_at, provider_name, model_config_json, archived_at, parent_session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  s.run("20261205_1", "Fix the build", "user", "/work/app", "2026-12-05 10:00:00", "2026-12-05 10:05:00", "openrouter", JSON.stringify({ model_name: "anthropic/claude-sonnet-4.5" }), null, null);
  s.run("20261205_2", "", "sub_agent", "/work/app", "2026-12-05 10:01:00", "2026-12-05 10:02:00", "anthropic", JSON.stringify({ model_name: "claude-haiku-4-5" }), null, "20261205_1");
  s.run("20261205_3", "Nightly", "scheduled", "/work/app", "2026-12-05 03:00:00", "2026-12-05 03:01:00", null, null, null, null);
  s.run("20261205_4", "Old", "user", "/work/old", "2026-12-01 03:00:00", "2026-12-01 03:01:00", null, null, "2026-12-02 00:00:00", null);
  s.run("20261205_5", "", "acp", "/work/zed", "2026-12-05T11:00:00Z", "2026-12-05T11:00:00Z", null, null, null, null);
  const m = db.prepare("INSERT INTO messages (session_id, role, content_json, created_timestamp, metadata_json) VALUES (?, ?, ?, ?, ?)");
  const visible = JSON.stringify({ userVisible: true, agentVisible: true });
  m.run("20261205_1", "user", JSON.stringify([text("The build fails")]), 1796551200, visible);
  m.run("20261205_1", "user", JSON.stringify([text("hidden context")]), 1796551200, JSON.stringify({ userVisible: false, agentVisible: true }));
  m.run(
    "20261205_1",
    "assistant",
    JSON.stringify([
      { type: "thinking", thinking: "Check logs.", signature: "x" },
      text("Running it."),
      { type: "toolRequest", id: "c1", toolCall: { status: "success", value: { name: "developer__shell", arguments: { command: "npm run build" } } } },
      { type: "toolRequest", id: "c2", toolCall: { status: "success", value: { name: "summon__delegate", arguments: { instructions: "Find the failing import" } } } },
      { type: "toolRequest", id: "c3", toolCall: { status: "error", error: "-32602: bad arguments" } },
    ]),
    1796551201,
    visible
  );
  m.run(
    "20261205_1",
    "user",
    JSON.stringify([
      { type: "toolResponse", id: "c1", toolResult: { status: "success", value: { content: [{ type: "text", text: "error TS2304", annotations: { audience: ["user"] } }, { type: "text", text: "model-only", annotations: { audience: ["assistant"] } }], isError: true } } },
      { type: "toolResponse", id: "c2", toolResult: { status: "success", value: { content: [text("It's a.ts")], _meta: { subagent_session_id: "20261205_2" } } } },
    ]),
    1796551202,
    visible
  );
  m.run("20261205_1", "assistant", JSON.stringify([text("Fixed.")]), 1796551500_000, null);
  m.run("20261205_5", "user", JSON.stringify([text("Hello from Zed")]), 1796554800, null);
  db.close();
}

describe("goose history", () => {
  it("lists sessions with subagents nested and loads a transcript", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-go-"));
    try {
      await makeDb(path.join(root, "sessions.db"));
      const cache = new Map();
      const entries = await scanHistory(gooseHistory, root, "goose", cache);
      expect(entries.map((e) => e.nativeId).sort()).toEqual(["20261205_1", "20261205_2", "20261205_3", "20261205_5"]);
      const top = entries.find((e) => e.nativeId === "20261205_1")!;
      expect(top).toMatchObject({ kind: "top", title: "Fix the build", cwd: "/work/app", origin: "desktop", model: "anthropic/claude-sonnet-4.5", createdAt: Date.parse("2026-12-05T10:00:00Z"), updatedAt: 1796551500_000 });
      expect(entries.find((e) => e.nativeId === "20261205_2")).toMatchObject({ kind: "subagent", parentId: top.id, origin: "desktop", model: "anthropic/claude-haiku-4-5" });
      expect(entries.find((e) => e.nativeId === "20261205_3")!.origin).toBe("sdk");
      expect(entries.find((e) => e.nativeId === "20261205_5")).toMatchObject({ origin: "ide", title: "Hello from Zed" });
      expect((await scanHistory(gooseHistory, root, "goose", cache)).length).toBe(4);

      const items = await gooseHistory.load(top);
      expect(items.map((i) => i.type)).toEqual(["user", "thinking", "assistant", "tool", "tool", "tool", "assistant"]);
      expect(items[3]).toMatchObject({ id: "c1", name: "developer__shell", title: "npm run build", kind: "execute", status: "error", output: "error TS2304" });
      expect(items[4]).toMatchObject({ id: "c2", kind: "agent", status: "done", output: "It's a.ts", childSessionId: "h:goose:20261205_2" });
      expect(items[5]).toMatchObject({ id: "c3", status: "error", output: "-32602: bad arguments" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
