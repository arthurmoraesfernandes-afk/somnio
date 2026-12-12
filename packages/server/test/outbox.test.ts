import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { cloudPolling } from "../src/drivers/cloud.js";
import { SessionManager } from "../src/sessions.js";
import { McpServer } from "../src/mcp.js";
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

describe("the outbox", () => {
  it("puts back what a message carried when its job throws, and keeps taking messages", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const store = tempStore();
    store.saveAgent({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    const m = (mgr = new SessionManager(store));
    m.terminals = terms = new TerminalManager(() => undefined);
    m.mcp = new McpServer(m.mcpHost, "1");
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    m.cloudClone = async () => clone;
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "SAY:hi", cloud: { repo: "octo/repo" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && (await m.open(s.id)).items.some((i) => i.type === "assistant"));
    const live = (m as any).sessions.get(s.id);
    (m as any).patch(live, { cloud: { ...live.summary.cloud, answering: 0 } }, false);
    live.cloudHeld = ["[1] list_agents\nagents"];
    // A message already in line sends the next one through the outbox, where the driver throws.
    live.outbox = Promise.resolve();
    const refuseSend = live.driver.refuseSend;
    let calls = 0;
    // dispatch's own check passes; the outbox's check, made inside the job, throws.
    live.driver.refuseSend = () => {
      if (++calls > 1) throw new Error("driver broke");
      return undefined;
    };
    await m.send(s.id, "SAY:go on");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "notice" && i.text.includes("driver broke")));
    // The answers it carried wait for the next message, and a lost answer is reported again.
    expect(live.cloudSending ?? 0).toBe(0);
    expect(live.cloudHeld).toEqual(["[1] list_agents\nagents"]);
    expect(live.summary.cloud.answering).toBe(0);
    await waitFor(() => live.outbox === undefined);
    live.driver.refuseSend = refuseSend;
    await m.send(s.id, "SAY:again");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "assistant" && i.text.includes("again")), 10_000);
  }, 20_000);
});
