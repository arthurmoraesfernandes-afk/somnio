import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { qwenHistory } from "../src/history/qwen.js";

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
          line({ ...base, uuid: "t1", parentUuid: "r1", type: "system", subtype: "custom_title", timestamp: "2026-12-05T10:00:04.000Z", systemPayload: { customTitle: "Login bug", titleSource: "auto" } })
      );
      const sdir = path.join(pdir, "subagents", "s1");
      fs.mkdirSync(sdir, { recursive: true });
      fs.writeFileSync(path.join(sdir, "agent-ag1.jsonl"), line({ ...base, uuid: "g1", parentUuid: null, type: "user", isSidechain: true, timestamp: "2026-12-05T10:00:05.000Z", message: { role: "user", parts: [{ text: "find callers" }] } }));
      fs.writeFileSync(path.join(sdir, "agent-ag1.meta.json"), JSON.stringify({ agentId: "ag1", agentType: "Explore", description: "Find callers", status: "completed" }));

      const entries = await scanHistory(qwenHistory, root, "qwen");
      const top = entries.find((e) => e.kind === "top")!;
      expect(top).toMatchObject({ id: "h:qwen:s1", title: "Login bug", cwd: "/work/app", origin: "cli", model: "qwen3-coder-plus" });
      const sub = entries.find((e) => e.kind === "subagent")!;
      expect(sub).toMatchObject({ parentId: "h:qwen:s1", title: "Find callers" });

      const items = await qwenHistory.load(top);
      expect(items.map((i) => i.type)).toEqual(["user", "thinking", "assistant", "tool"]);
      expect(items.some((i) => (i as any).text === "old answer")).toBe(false);
      expect(items[3]).toMatchObject({ id: "c1", name: "read_file", output: "export const x = 1;" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
