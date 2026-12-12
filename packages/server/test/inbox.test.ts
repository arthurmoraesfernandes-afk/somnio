import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { cloudNote, Inbox, withoutCloudNote } from "../src/inbox.js";

describe("inbox", () => {
  it("runs a dropped request as the named session and writes the answer beside it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-inbox-"));
    const calls: [string, any][] = [];
    const inbox = new Inbox(
      dir,
      async (caller, msg: any) => {
        calls.push([caller, msg]);
        return msg.method === "tools/list" ? { result: { tools: [{ name: "start_session", description: "d", inputSchema: {} }] } } : { result: { content: [{ type: "text", text: `ran ${msg.params.name}` }] } };
      },
      (id) => id === "s_1",
    );
    fs.mkdirSync(inbox.dir, { recursive: true });
    fs.writeFileSync(path.join(inbox.dir, "a.json"), JSON.stringify({ from: "s_1", tool: "start_session", arguments: { agent: "codex", prompt: "hi" } }));
    fs.writeFileSync(path.join(inbox.dir, "b.json"), JSON.stringify({ from: "nobody", tool: "list_agents" }));
    fs.writeFileSync(path.join(inbox.dir, "c.json"), JSON.stringify({ from: "s_1", tool: "tools/list" }));
    await inbox.scan();
    expect(JSON.parse(fs.readFileSync(path.join(inbox.dir, "a.result.json"), "utf8"))).toEqual({ ok: true, text: "ran start_session" });
    expect(calls[0]).toEqual(["s_1", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_session", arguments: { agent: "codex", prompt: "hi" } } }]);
    expect(JSON.parse(fs.readFileSync(path.join(inbox.dir, "b.result.json"), "utf8")).ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(inbox.dir, "c.result.json"), "utf8")).text).toContain("start_session");
    expect(fs.readdirSync(inbox.dir).sort()).toEqual(["a.result.json", "b.result.json", "c.result.json"]);
    // Answers are not requests.
    await inbox.scan();
    expect(calls).toHaveLength(2);
  });

  it("leaves a half-written request for the next scan", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-inbox-"));
    const inbox = new Inbox(dir, async () => ({ result: { content: [] } }), () => true);
    fs.mkdirSync(inbox.dir, { recursive: true });
    fs.writeFileSync(path.join(inbox.dir, "x.json"), '{"from":"s');
    await inbox.scan();
    expect(fs.readdirSync(inbox.dir)).toEqual(["x.json"]);
  });

  it("adds and strips the cloud note", () => {
    const note = cloudNote("/data", "s_9");
    for (const t of ["swarm", "council", "ready (reviews)", "memory_*", "team_*", "tools/list"]) expect(note).toContain(t);
    expect(note).toContain("s_9");
    expect(withoutCloudNote(`fix it\n\n${note}`)).toBe("fix it");
  });
});
