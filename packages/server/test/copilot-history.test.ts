import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { copilotHistory, copilotItems, yamlScalars } from "../src/history/copilot.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "copilot", "session-state");
const jsonl = (...rs: unknown[]) => rs.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";

describe("GitHub Copilot CLI history", () => {
  it("lists a recorded session with its subagent and loads both transcripts", async () => {
    // Recorded from copilot 1.0.121 (a -p run with a task subagent, then resumed with another model).
    const entries = await scanHistory(copilotHistory, fixture, "copilot");
    const top = entries.find((e) => e.kind === "top")!;
    expect(top).toMatchObject({
      id: "h:copilot:f0c8a2a1-63d0-4d71-bdf3-7715090f1060",
      cwd: "/tmp/ch/work",
      origin: "sdk",
      model: "deepseek/deepseek-v3.2",
      createdAt: Date.parse("2026-12-06T01:11:31.122Z"),
    });
    expect(top.title).toMatch(/^Create hello\.txt/);
    const sub = entries.find((e) => e.kind === "subagent")!;
    expect(sub).toMatchObject({ id: `${top.id}:ec03c85f-0c23-4b13-a564-285070513e1c`, parentId: top.id, title: "Count files in directory", model: "anthropic/claude-haiku-4.5" });

    const items = await copilotHistory.load(top);
    expect(items.map((i) => i.type)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant", "user", "assistant", "tool", "tool", "assistant"]);
    const task = items.find((i) => i.type === "tool" && i.name === "task") as any;
    expect(task).toMatchObject({ kind: "agent", status: "done", childSessionId: sub.id });
    const ls = items.find((i) => i.type === "tool" && i.name === "bash") as any;
    expect(ls.output).toBe("ls: cannot access '/nonexistent': No such file or directory");
    const subItems = await copilotHistory.load(sub);
    expect(subItems.map((i) => i.type)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect((subItems[2] as any).output).toBe("1");
  });

  it("reads origins, names and unfinished tools", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-co-"));
    try {
      const dir = path.join(root, "s1");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "workspace.yaml"), ['id: s1', 'cwd: "/work/a b"', "client_name: github/acp", "name: 'It''s named'", "user_named: true", "created_at: 2026-12-05T10:00:00.000Z"].join("\n"));
      fs.writeFileSync(
        path.join(dir, "events.jsonl"),
        jsonl(
          { type: "session.start", data: { sessionId: "s1", selectedModel: "gpt-6", context: { cwd: "/work/a b" } }, timestamp: "2026-12-05T10:00:00.000Z" },
          { type: "user.message", data: { content: "fix it", messageId: "m1" }, timestamp: "2026-12-05T10:00:01.000Z" },
          { type: "assistant.message", data: { messageId: "a1", content: "", reasoningText: "Looking.", toolRequests: [{ toolCallId: "t1", name: "view", arguments: { path: "a.ts" } }] }, timestamp: "2026-12-05T10:00:02.000Z" },
          { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "view", arguments: { path: "a.ts" } }, timestamp: "2026-12-05T10:00:02.000Z" },
          { type: "session.error", data: { message: "Rate limited" }, timestamp: "2026-12-05T10:00:03.000Z" },
          "garbage"
        )
      );
      const [e] = await scanHistory(copilotHistory, root, "copilot");
      expect(e).toMatchObject({ title: "It's named", cwd: "/work/a b", origin: "ide", model: "gpt-6", kind: "top", updatedAt: Date.parse("2026-12-05T10:00:03.000Z") });
      const items = await copilotHistory.load(e!);
      expect(items).toMatchObject([
        { type: "user", text: "fix it" },
        { type: "thinking", text: "Looking." },
        { type: "tool", id: "t1", title: "Read a.ts", kind: "read", status: "error" },
        { type: "notice", level: "error", text: "Rate limited" },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("parses workspace.yaml scalars and ignores other agents' events", () => {
    expect(yamlScalars('a: 1\nb: "x\\ny"\nc: |\n  block\nd: plain # note\n')).toEqual({ a: "1", b: "x\ny", d: "plain" });
    const items = copilotItems([
      { type: "user.message", data: { content: "main" } },
      { type: "user.message", agentId: "x", data: { content: "sub" } },
    ]);
    expect(items.map((i: any) => i.text)).toEqual(["main"]);
  });
});
