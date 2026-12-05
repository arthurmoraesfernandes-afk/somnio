import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { opencodeHistory } from "../src/history/opencode.js";

async function makeDb(file: string) {
  const { DatabaseSync } = (await import("node:sqlite")) as any;
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, project_id text, parent_id text, slug text, directory text, title text, version text, model text, time_created integer, time_updated integer, time_archived integer);
    CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text);
    CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created integer, time_updated integer, data text);`);
  const s = db.prepare("INSERT INTO session VALUES (?, 'p', ?, 'slug', '/work', ?, '1.19.6', ?, ?, ?, ?)");
  s.run("ses_top", null, "New session - 2026-12-05T18:12:58.141Z", JSON.stringify({ id: "gemini-2.5-flash", providerID: "openrouter" }), 1000, 1000, null);
  s.run("ses_child", "ses_top", "Read a.txt", null, 1100, 1200, null);
  s.run("ses_old", null, "Archived", null, 10, 10, 50);
  s.run("ses_orphan", "ses_old", "Child of archived", null, 20, 20, null);
  const m = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
  const p = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)");
  m.run("msg_1", "ses_top", 1001, 1001, JSON.stringify({ role: "user", time: { created: 1001 } }));
  p.run("prt_1", "msg_1", "ses_top", 1001, 1001, JSON.stringify({ type: "text", text: "Read a.txt please" }));
  m.run("msg_2", "ses_top", 1002, 1500, JSON.stringify({ role: "assistant", time: { created: 1002 } }));
  p.run("prt_2", "msg_2", "ses_top", 1002, 1002, JSON.stringify({ type: "reasoning", text: "thinking" }));
  p.run("prt_3", "msg_2", "ses_top", 1003, 1003, JSON.stringify({ type: "tool", callID: "call_1", tool: "read", state: { status: "completed", input: { filePath: "a.txt" }, output: "hello", title: "a.txt" } }));
  p.run("prt_4", "msg_2", "ses_top", 1004, 1004, JSON.stringify({ type: "step-finish" }));
  p.run("prt_5", "msg_2", "ses_top", 1005, 1005, JSON.stringify({ type: "text", text: "It says hello" }));
  db.close();
}

describe("OpenCode history", () => {
  it("lists sessions from the database with subagents nested, and loads a transcript", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-oc-"));
    try {
      await makeDb(path.join(root, "opencode.db"));
      const cache = new Map();
      const entries = await scanHistory(opencodeHistory, root, "opencode", cache);
      expect(entries.map((e) => e.nativeId).sort()).toEqual(["ses_child", "ses_top"]);
      const top = entries.find((e) => e.nativeId === "ses_top")!;
      expect(top.title).toBe("Read a.txt please");
      expect(top.model).toBe("openrouter/gemini-2.5-flash");
      expect(top.updatedAt).toBe(1500);
      expect(top.rev).toBe("1500:2:5");
      const child = entries.find((e) => e.nativeId === "ses_child")!;
      expect(child.kind).toBe("subagent");
      expect(child.parentId).toBe("h:opencode:ses_top");
      // A second scan with an unchanged database is served from the cache.
      expect((await scanHistory(opencodeHistory, root, "opencode", cache)).length).toBe(2);
      const items = await opencodeHistory.load(top);
      expect(items.map((i) => i.type)).toEqual(["user", "thinking", "tool", "assistant"]);
      const tool = items[2] as any;
      expect(tool).toMatchObject({ id: "call_1", name: "read", status: "done", output: "hello" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads older schemas, never writes beside a closed database, keeps listings on failure, and tracks part edits", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-oc-"));
    try {
      const file = path.join(root, "opencode.db");
      await makeDb(file);
      const { DatabaseSync } = (await import("node:sqlite")) as any;
      // An older schema: no model or archive columns.
      const old = path.join(root, "old");
      fs.mkdirSync(old);
      const o = new DatabaseSync(path.join(old, "opencode.db"));
      o.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, version text, time_created integer, time_updated integer);
        CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text);
        CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created integer, time_updated integer, data text);
        INSERT INTO session VALUES ('ses_a', NULL, '/w', 'Old one', '1.2.0', 1, 2);`);
      o.close();
      expect((await scanHistory(opencodeHistory, old, "opencode")).map((e) => e.title)).toEqual(["Old one"]);
      // WAL mode, writer closed: reading creates no sidecar files.
      const w = new DatabaseSync(file);
      w.exec("PRAGMA journal_mode=WAL");
      w.close();
      const before = fs.readdirSync(root).sort();
      const cache = new Map();
      const first = await scanHistory(opencodeHistory, root, "opencode", cache);
      expect(fs.readdirSync(root).sort()).toEqual(before);
      // A child of an archived session is left out with it.
      expect(first.some((e) => e.nativeId === "ses_orphan")).toBe(false);
      // Deleting a part (timestamps unchanged) changes the session's revision.
      const top = first.find((e) => e.nativeId === "ses_top")!;
      const d = new DatabaseSync(file);
      d.exec("DELETE FROM part WHERE id = 'prt_2'");
      d.close();
      const again = await scanHistory(opencodeHistory, root, "opencode", cache);
      expect(again.find((e) => e.nativeId === "ses_top")!.rev).not.toBe(top.rev);
      // A failed read keeps the last listing instead of dropping every session.
      fs.writeFileSync(file, "not a database");
      const failed = await scanHistory(opencodeHistory, root, "opencode", cache);
      expect(failed.map((e) => e.nativeId).sort()).toEqual(again.map((e) => e.nativeId).sort());
      // A database named directly (OPENCODE_DB) is read as the root itself.
      expect(await opencodeHistory.files(path.join(old, "opencode.db"))).toEqual([{ path: path.join(old, "opencode.db") }]);
      fs.copyFileSync(path.join(old, "opencode.db"), path.join(old, "history"));
      expect(await opencodeHistory.files(path.join(old, "history"))).toEqual([{ path: path.join(old, "history") }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
