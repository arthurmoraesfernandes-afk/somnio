import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { cursorHistory, cursorItems, cursorSlug, resolveSlug } from "../src/history/cursor.js";

const jsonl = (...rs: object[]) => rs.map((r) => JSON.stringify(r)).join("\n") + "\n";
const msg = (role: string, ...content: object[]) => ({ role, message: { content } });

describe("Cursor history", () => {
  it("lists editor and cursor-agent transcripts with subagents and finds each workspace", async () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cu-")));
    try {
      const work = path.join(base, "my proj", "app.v2");
      fs.mkdirSync(work, { recursive: true });
      const data = path.join(base, "data");
      const tdir = path.join(data, "projects", cursorSlug(work), "agent-transcripts");
      fs.mkdirSync(path.join(tdir, "c1", "subagents"), { recursive: true });
      fs.writeFileSync(
        path.join(tdir, "c1", "c1.jsonl"),
        jsonl(
          msg("user", { type: "text", text: "<user_query>\nFix the login bug\n</user_query>" }),
          msg("assistant", { type: "text", text: "Looking." }, { type: "tool_use", name: "Shell", input: { command: "npm test" } }, { type: "tool_use", name: "Task", input: { description: "Find callers" } }),
          { type: "turn_ended", status: "success" },
          msg("assistant", { type: "text", text: "Fixed." }),
          { type: "turn_ended", status: "error", error: "Connection lost" }
        )
      );
      fs.writeFileSync(path.join(tdir, "c1", "subagents", "s1.jsonl"), jsonl(msg("user", { type: "text", text: "Find callers of login" })));
      // An older flat transcript.
      fs.writeFileSync(path.join(tdir, "old.jsonl"), jsonl({ type: "metadata", metadata: { overview: "Old overview" } }, msg("user", { type: "text", text: "hi" })));
      // cursor-agent's chat store for c1: meta key "0" holds hex-encoded JSON.
      const store = path.join(data, "chats", "0123abcd", "c1");
      fs.mkdirSync(store, { recursive: true });
      const { DatabaseSync } = (await import("node:sqlite")) as any;
      const db = new DatabaseSync(path.join(store, "store.db"));
      db.exec("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);");
      db.prepare("INSERT INTO meta VALUES ('0', ?)").run(Buffer.from(JSON.stringify({ agentId: "c1", name: "Login fix", createdAt: 1796500000000, lastUsedModel: "gpt-6" })).toString("hex"));
      db.close();

      const entries = await scanHistory(cursorHistory, path.join(data, "projects"), "cursor");
      const top = entries.find((e) => e.nativeId === "c1")!;
      expect(top).toMatchObject({ kind: "top", title: "Login fix", cwd: work, origin: "cli", model: "gpt-6", createdAt: 1796500000000 });
      const sub = entries.find((e) => e.nativeId === "s1")!;
      expect(sub).toMatchObject({ kind: "subagent", id: "h:cursor:c1:s1", parentId: top.id, title: "Find callers of login", origin: "ide" });
      expect(entries.find((e) => e.nativeId === "old")).toMatchObject({ kind: "top", title: "Old overview", origin: "ide", cwd: work });

      const items = await cursorHistory.load(top);
      expect(items).toMatchObject([
        { type: "user", text: "Fix the login bug" },
        { type: "assistant", text: "Looking." },
        { type: "tool", name: "Shell", title: "npm test", kind: "execute", status: "done" },
        { type: "tool", name: "Task", kind: "agent", childSessionId: "h:cursor:c1:s1" },
        { type: "assistant", text: "Fixed." },
        { type: "notice", level: "error", text: "Connection lost" },
      ]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("never links task calls by guess, and leaves unknown workspaces empty", async () => {
    const items = cursorItems([msg("assistant", { type: "tool_use", name: "Task", input: {} }, { type: "tool_use", name: "Task", input: {} })], "h:cursor:p", ["only-one"]);
    expect(items.every((i: any) => !i.childSessionId)).toBe(true);
    expect(await resolveSlug("no-such-folder-anywhere-somnio-test")).toBeUndefined();
  });
});
