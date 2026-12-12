import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { cloudPolling } from "../src/drivers/cloud.js";
import { cloudSessionInfo } from "../src/cloud-events.js";
import { CLOUD_REQUESTS, SessionManager } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
import { cloudRequests } from "../src/inbox.js";
import { TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fake = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  terms?.shutdown();
  mgr = undefined;
  terms = undefined;
});

/** A manager with a fake Claude Code that has a cloud, and Somnio's tools. */
function cloudManager() {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
  const store = tempStore();
  store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
  const m = (mgr = new SessionManager(store));
  m.terminals = terms = new TerminalManager(() => undefined);
  m.mcp = new McpServer(m.mcpHost, "1");
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  m.cloudClone = async () => clone;
  return m;
}

const block = (tool: string, args: Record<string, unknown> = {}) => `<somnio-request>${JSON.stringify({ tool, arguments: args })}</somnio-request>`;

describe("cloud session requests", () => {
  it("reads every request of a reply, not only the first eight", () => {
    const text = Array.from({ length: 16 }, (_, i) => block("archive_session", { session_id: `s${i}` })).join("\n");
    const reqs = cloudRequests(text);
    expect(reqs).toHaveLength(16);
    expect(reqs.map((r) => r.arguments.session_id)).toEqual(Array.from({ length: 16 }, (_, i) => `s${i}`));
  });

  it("answers every request of a reply in order, and names the ones past the cap as not run", async () => {
    const m = cloudManager();
    // 16 archive calls (both spellings of the session), then list_agents up to two past the cap.
    const blocks = [
      ...Array.from({ length: 16 }, (_, i) => (i % 2 ? block("archive_session", { session: "self", archived: false }) : block("archive_session", { session_id: "self", archived: false }))),
      ...Array.from({ length: CLOUD_REQUESTS - 16 + 2 }, () => block("list_agents")),
    ];
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: `SAY:Archiving.\n${blocks.join("\n")}`, cloud: { repo: "octo/repo" } });
        const result = (await waitFor(async () => (await m.open(s.id)).items.find((i) => i.type === "user" && i.text.startsWith("<somnio-result>")), 20_000)) as { text: string };
    const heads = [...result.text.matchAll(/^\[(\d+)\] (\S+)( \(failed\))?$/gm)].map((x) => [Number(x[1]), x[2], !!x[3]]);
    expect(heads).toHaveLength(CLOUD_REQUESTS + 2);
    expect(heads.map((h) => h[0])).toEqual(Array.from({ length: CLOUD_REQUESTS + 2 }, (_, i) => i + 1));
    expect(heads.slice(0, 16).every((h) => h[1] === "archive_session" && !h[2])).toBe(true);
    expect(heads.slice(16, CLOUD_REQUESTS).every((h) => h[1] === "list_agents" && !h[2])).toBe(true);
    expect(heads.slice(CLOUD_REQUESTS).every((h) => h[1] === "list_agents" && h[2])).toBe(true);
    expect(result.text.match(/Restored /g)).toHaveLength(16);
    expect(result.text.match(/Not run: at most 50 requests/g)).toHaveLength(2);
  }, 30_000);

  it("accepts session and session_id for a session, and names both when neither is given", async () => {
    const m = cloudManager();
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "assistant"));
    await expect(m.mcpHost.call(s.id, "archive_session", { session: s.id })).resolves.toContain(`Archived ${s.id}`);
    await expect(m.mcpHost.call(s.id, "archive_session", { session_id: s.id, archived: false })).resolves.toContain(`Restored ${s.id}`);
    await expect(m.mcpHost.call(s.id, "read_session", { session: s.id })).resolves.toContain(s.id);
    await expect(m.mcpHost.call(s.id, "archive_session", {})).rejects.toThrow('accepted names: "session_id", "session"');
    await expect(m.mcpHost.call(s.id, "send_message", { message: "x" })).rejects.toThrow('"session_id", "session"');
  }, 20_000);

  it("starts a cloud session from a cloud session on that session's repository", async () => {
    const m = cloudManager();
    const lead = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(lead.id)).items.some((i) => i.type === "assistant"));
    const out = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { agent: "claude", prompt: "SAY:thread", cloud: true }));
    expect(out.error).toBeUndefined();
    expect((await m.open(out.session_id)).summary.cloud?.repo).toBe("octo/repo");
    // A repository named in the request wins.
    const named = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { agent: "claude", prompt: "SAY:other", cloud: true, repo: "octo/other" }));
    expect((await m.open(named.session_id)).summary.cloud?.repo).toBe("octo/other");
  }, 20_000);

  it("reads a cloud session's repository from its record", () => {
    expect(cloudSessionInfo({ title: "T", session_context: { sources: [{ git_repository: { url: "https://github.com/octo/repo", revision: "main" } }] } })).toEqual({ title: "T", repo: "octo/repo" });
    expect(cloudSessionInfo({ session: { session_context: { sources: [{ git_repository: { url: "https://github.com/octo/repo.git" } }] } } })).toEqual({ repo: "octo/repo" });
    expect(cloudSessionInfo({ title: " " })).toEqual({});
  });
});
