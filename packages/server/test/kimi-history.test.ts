import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanHistory } from "../src/history/common.js";
import { kimiHistory, kimiItems } from "../src/history/kimi.js";

const jsonl = (...rs: object[]) => rs.map((r) => JSON.stringify(r)).join("\n") + "\n";
const loop = (event: object, time: number) => ({ type: "context.append_loop_event", agentId: "main", event, time });

describe("Kimi Code history", () => {
  it("lists sessions and nested subagents from state.json and loads wire events", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-km-"));
    try {
      const sdir = path.join(root, "wd_app_0123456789ab", "session_s1");
      const agents = { main: { type: "main" }, "agent-0": { type: "sub", parentAgentId: "main", labels: { profileName: "explore" } }, "agent-1": { type: "sub", parentAgentId: "agent-0" } };
      for (const a of Object.keys(agents)) fs.mkdirSync(path.join(sdir, "agents", a), { recursive: true });
      fs.writeFileSync(path.join(sdir, "state.json"), JSON.stringify({ id: "session_s1", cwd: "/work/app", archived: false, agents, title: "Fix login", createdAt: 1000, updatedAt: 9000 }));
      fs.writeFileSync(
        path.join(sdir, "agents", "main", "wire.jsonl"),
        jsonl(
          { type: "metadata", protocol_version: "1.5", created_at: 1000 },
          { type: "profile.bind", agentId: "main", systemPrompt: "x".repeat(20_000) },
          { type: "turn.prompt", input: [{ type: "text", text: "Fix the login bug" }], origin: { kind: "user" }, promptId: "p1", time: 1100 },
          { type: "context.append_message", message: { role: "user", content: [{ type: "text", text: "<system-reminder>date</system-reminder>" }], origin: { kind: "injection" } }, time: 1101 },
          loop({ type: "content.part", uuid: "k1", part: { type: "think", think: "Looking." } }, 1200),
          loop({ type: "tool.call", uuid: "c1u", toolCallId: "c1", name: "Bash", args: { command: "npm test" } }, 1300),
          loop({ type: "tool.result", parentUuid: "c1u", toolCallId: "c1", result: { output: "1 failed", isError: true } }, 1400),
          loop({ type: "content.part", uuid: "t1", part: { type: "text", text: "Found it." } }, 1500),
          { type: "turn.ended", replyModel: { provider: "kimi", model: "kimi-k2.6" }, time: 1600 },
          // A turn that was undone afterwards: never shown.
          { type: "turn.prompt", input: [{ type: "text", text: "try again" }], origin: { kind: "user" }, promptId: "p2", time: 1700 },
          loop({ type: "content.part", uuid: "t2", part: { type: "text", text: "old answer" } }, 1800),
          { type: "agent.switched", branch: "b1", turns: 1 },
          { type: "context.undo", count: 1, time: 1900 },
          { type: "context.undone", turns: 1, time: 1900 },
          // Malformed but valid JSON.
          loop({ type: "content.part", part: null }, 2000),
          { type: "turn.prompt", input: "nope", origin: { kind: "user" } },
          loop({ type: "tool.result", toolCallId: "missing", result: { output: "orphan" } }, 2100)
        )
      );
      fs.writeFileSync(
        path.join(sdir, "agents", "agent-0", "wire.jsonl"),
        jsonl(
          { type: "metadata", protocol_version: "1.5", created_at: 1250 },
          { type: "turn.prompt", input: [{ type: "text", text: '<git-context status="unavailable"/>\n\nFind the callers' }], origin: { kind: "system_trigger" }, time: 1250 },
          loop({ type: "content.part", uuid: "s1", part: { type: "text", text: "Two callers." } }, 1260)
        )
      );
      fs.writeFileSync(path.join(sdir, "agents", "agent-1", "wire.jsonl"), jsonl({ type: "metadata", created_at: 1270 }));
      // An archived session stays hidden.
      const adir = path.join(root, "wd_app_0123456789ab", "session_old", "agents", "main");
      fs.mkdirSync(adir, { recursive: true });
      fs.writeFileSync(path.join(adir, "..", "..", "state.json"), JSON.stringify({ id: "session_old", archived: true }));
      fs.writeFileSync(path.join(adir, "wire.jsonl"), jsonl({ type: "turn.prompt", input: [{ type: "text", text: "old" }], origin: { kind: "user" } }));

      const entries = await scanHistory(kimiHistory, root, "kimi");
      expect(entries.map((e) => e.id).sort()).toEqual(["h:kimi:session_s1", "h:kimi:session_s1:agent-0", "h:kimi:session_s1:agent-1"]);
      const top = entries.find((e) => e.kind === "top")!;
      expect(top).toMatchObject({ title: "Fix login", cwd: "/work/app", origin: "cli", model: "kimi-k2.6", createdAt: 1000, updatedAt: 2100 });
      const sub = entries.find((e) => e.id.endsWith(":agent-0"))!;
      expect(sub).toMatchObject({ kind: "subagent", parentId: "h:kimi:session_s1", title: "Find the callers" });
      expect(entries.find((e) => e.id.endsWith(":agent-1"))).toMatchObject({ parentId: "h:kimi:session_s1:agent-0", title: "Untitled" });

      const items = await kimiHistory.load(top);
      expect(items.map((i) => i.type)).toEqual(["user", "thinking", "tool", "assistant"]);
      expect(items[2]).toMatchObject({ id: "c1", name: "Bash", status: "error", output: "1 failed" });
      expect(await kimiHistory.load(sub)).toMatchObject([{ type: "user", text: "Find the callers" }, { type: "assistant", text: "Two callers." }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores prompts that the harness injected into the main agent", () => {
    expect(kimiItems([{ type: "turn.prompt", input: [{ type: "text", text: "auto" }], origin: { kind: "system_trigger" } }])).toEqual([]);
  });
});
