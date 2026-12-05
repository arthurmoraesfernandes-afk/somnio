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
          { type: "agent.switched", branch: "b1", base: { branch: "main", line: 9 }, turns: 1, legacyUndoLine: 13 },
          { type: "context.undo", count: 1, time: 1900 },
          { type: "context.undone", turns: 1, time: 1900 },
          { type: "turn.prompt", input: [{ type: "text", text: "second try" }], origin: { kind: "user" }, promptId: "p3", time: 1950 },
          { type: "turn.steer", input: [{ type: "text", text: "also check signup" }], origin: { kind: "user" }, messageId: "m1", time: 1960 },
          // An invalid legacy undo (more turns than exist) is ignored.
          { type: "context.undo", count: 999, time: 1970 },
          // Malformed but valid JSON.
          loop({ type: "content.part", part: null }, 2000),
          { type: "turn.prompt", input: "nope", origin: { kind: "user" } },
          loop({ type: "tool.result", toolCallId: "missing", result: { output: "orphan" } }, 2100),
          { type: "turn.prompt", input: [{ type: "text", text: "<skill>expanded review instructions</skill>" }], origin: { kind: "skill_activation", skillName: "review", skillArgs: "auth", trigger: "user-slash" }, promptId: "p4", time: 2200 },
          { type: "turn.prompt", input: [{ type: "text", text: "auto" }], origin: { kind: "skill_activation", trigger: "model" }, time: 2300 }
        )
      );
      fs.writeFileSync(
        path.join(sdir, "agents", "agent-0", "wire.jsonl"),
        jsonl(
          { type: "metadata", protocol_version: "1.5", created_at: 1250 },
          { type: "turn.prompt", input: [{ type: "text", text: '<git-context branch="main">\nM a.ts\n</git-context>\n\nFind the callers' }], origin: { kind: "system_trigger" }, time: 1250 },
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
      expect(top).toMatchObject({ title: "Fix login", cwd: "/work/app", origin: "cli", model: "kimi-k2.6", createdAt: 1000, updatedAt: 2300 });
      const sub = entries.find((e) => e.id.endsWith(":agent-0"))!;
      expect(sub).toMatchObject({ kind: "subagent", parentId: "h:kimi:session_s1", title: "Find the callers" });
      expect(entries.find((e) => e.id.endsWith(":agent-1"))).toMatchObject({ parentId: "h:kimi:session_s1:agent-0", title: "Untitled" });

      const items = await kimiHistory.load(top);
      expect(items.map((i) => (i.type === "user" ? i.text : i.type))).toEqual(["Fix the login bug", "thinking", "tool", "assistant", "second try", "also check signup", "/skill:review auth"]);
      expect(items[2]).toMatchObject({ id: "c1", name: "Bash", status: "error", output: "1 failed" });
      expect(await kimiHistory.load(sub)).toMatchObject([{ type: "user", text: "Find the callers" }, { type: "assistant", text: "Two callers." }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores injected prompts, applies valid legacy undos, and survives odd tool output", () => {
    expect(kimiItems([{ type: "turn.prompt", input: [{ type: "text", text: "auto" }], origin: { kind: "system_trigger" } }])).toEqual([]);
    const prompt = (text: string) => ({ type: "turn.prompt", input: [{ type: "text", text }], origin: { kind: "user" } });
    expect(kimiItems([prompt("a"), prompt("b"), { type: "context.undo", count: 1 }]).map((i: any) => i.text)).toEqual(["a"]);
    expect(kimiItems([prompt("a"), { type: "context.clear" }, prompt("b"), { type: "context.undo", count: 2 }]).map((i: any) => i.text)).toEqual(["a", "b"]);
    // An empty legacy prompt is not an undo anchor.
    expect(kimiItems([prompt("a"), prompt("b"), { type: "turn.prompt", input: [], origin: { kind: "user" } }, { type: "context.undo", count: 1 }]).map((i: any) => i.text)).toEqual(["a"]);
    // Only generated subagent tasks lose a leading git-context block.
    expect(kimiItems([prompt("<git-context>x</git-context> keep")]).map((i: any) => i.text)).toEqual(["<git-context>x</git-context> keep"]);
    expect(kimiItems([{ type: "turn.prompt", input: [{ type: "text", text: "/x" }], origin: { kind: "plugin_command", pluginId: "gh", commandName: "pr", commandArgs: "12", trigger: "user-slash" } }]).map((i: any) => i.text)).toEqual(["/gh:pr 12"]);
    // A builtin skill with caller text after the generated body.
    expect(kimiItems([{ type: "turn.prompt", input: [{ type: "text", text: "<body>" }, { type: "text", text: "focus on auth" }], origin: { kind: "skill_activation", skillName: "init", skillSource: "builtin", trigger: "user-slash" } }]).map((i: any) => i.text)).toEqual(["/init focus on auth"]);
    // Skills bundled into a typed prompt (TUI): marked parts, and older unmarked records.
    const bundled = (input: object[]) => kimiItems([{ type: "turn.prompt", input, origin: { kind: "user", skillActivations: [{ activationId: "a1", skillName: "review" }] } }]).map((i: any) => i.text);
    expect(bundled([{ type: "text", text: "<skill body>", meta: { source: "skill activation", activationId: "a1" } }, { type: "text", text: "check the diff" }])).toEqual(["check the diff"]);
    expect(bundled([{ type: "text", text: "<skill body>" }, { type: "text", text: "check the diff" }])).toEqual(["check the diff"]);
    // Hook output prepended to the prompt is never shown as the user's words.
    const hook = { type: "text", text: "hook says hi", meta: { source: "user prompt submit hook" } };
    expect(bundled([hook, { type: "text", text: "<skill body>" }, { type: "text", text: "check the diff" }])).toEqual(["check the diff"]);
    expect(kimiItems([{ type: "turn.prompt", input: [hook, { type: "text", text: "<body>" }], origin: { kind: "skill_activation", skillName: "init", skillSource: "builtin", trigger: "user-slash" } }]).map((i: any) => i.text)).toEqual(["/init"]);
    let deep: any = { text: "x" };
    for (let i = 0; i < 20_000; i++) deep = { type: "content", content: deep };
    const items = kimiItems([
      { type: "context.append_loop_event", event: { type: "tool.call", toolCallId: "t", name: "Read", args: {} } },
      { type: "context.append_loop_event", event: { type: "tool.result", toolCallId: "t", result: { output: [deep] } } },
      { type: "context.append_loop_event", event: { type: "content.part", uuid: "z", part: { type: "text", text: "after" } } },
    ]);
    expect(items.map((i) => i.type)).toEqual(["tool", "assistant"]);
  });

  it("reads legacy sessions with session-meta state and a root wire log", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-km-"));
    try {
      const sdir = path.join(root, "wd_x_0123456789ab", "session_old");
      fs.mkdirSync(path.join(sdir, "session-meta"), { recursive: true });
      fs.writeFileSync(path.join(sdir, "session-meta", "state.json"), JSON.stringify({ id: "session_old", cwd: "/legacy", title: "Legacy" }));
      fs.writeFileSync(path.join(sdir, "wire.jsonl"), jsonl({ type: "turn.prompt", input: [{ type: "text", text: "hi" }], origin: { kind: "user" }, time: 5 }));
      const cache = new Map();
      const [e] = await scanHistory(kimiHistory, root, "kimi", cache);
      expect(e).toMatchObject({ id: "h:kimi:session_old", cwd: "/legacy", title: "Legacy", kind: "top" });
      expect(await kimiHistory.load(e!)).toMatchObject([{ type: "user", text: "hi" }]);
      fs.writeFileSync(path.join(sdir, "session-meta", "state.json"), JSON.stringify({ id: "session_old", cwd: "/legacy", title: "Legacy", archived: true }));
      expect(await scanHistory(kimiHistory, root, "kimi", cache)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
