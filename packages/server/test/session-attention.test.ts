import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { attentionText, SessionManager } from "../src/sessions.js";
import { Store } from "../src/store.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

function agent(store: Store) {
  store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
}

describe("session list indicators", () => {
  it("names the waiting permission prompt, then marks the reply unread until it is read, across a restart", async () => {
    const store = tempStore();
    agent(store);
    const m = (mgr = new SessionManager(store));
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "please use a tool" });
    const perm = (await waitFor(async () => (await m.open(s.id)).items.find((i) => i.type === "permission"))) as any;
    const waiting = (await m.open(s.id)).summary;
    expect(waiting.status).toBe("awaiting");
    expect(waiting.attention).toContain("Write hello.txt");
    expect(waiting.attentionKind).toBe("permission");
    expect(waiting.attentionId).toBe(perm.request.requestId);
    expect(waiting.unread).toBeFalsy();

    m.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "allow" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const done = (await m.open(s.id)).summary;
    expect(done.attention).toBeUndefined();
    expect(done.attentionKind).toBeUndefined();
    expect(done.attentionId).toBeUndefined();
    expect(done.unread).toBe(true);

    // Kept with the session: a new server still shows it unread.
    await m.shutdown();
    const again = (mgr = new SessionManager(new Store(store.dataDir)));
    const reloaded = again.list().find((x) => x.id === s.id);
    expect(reloaded?.unread).toBe(true);
    expect(reloaded?.attention).toBeUndefined();
    again.markRead(s.id);
    expect((await again.open(s.id)).summary.unread).toBeFalsy();
    // Reading an unknown or already-read session is harmless.
    again.markRead(s.id);
    again.markRead("s_unknown");
  });

  it("says a turn failed though the session is back to idle, until the next turn", async () => {
    const store = tempStore();
    agent(store);
    const m = (mgr = new SessionManager(store));
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "fail turn" });
    const failed = await waitFor(async () => {
      const x = (await m.open(s.id)).summary;
      return x.turnFailed ? x : undefined;
    });
    expect(failed.status).toBe("idle");
    expect(failed.turnFailed).toContain("rate limited");
    await m.send(s.id, "hello");
    await waitFor(async () => {
      const x = (await m.open(s.id)).summary;
      return x.status === "idle" && !x.turnFailed && (await m.open(s.id)).items.some((i) => i.type === "assistant" && i.text.includes("hello"));
    });
  });

  it("writes a permission prompt or question as text", () => {
    expect(attentionText({ kind: "permission", request: { requestId: "r", title: "Run command", detail: "rm -rf build", options: [] } })).toBe("Run command\nrm -rf build");
    expect(attentionText({ kind: "question", request: { requestId: "q", questions: [{ id: "a", question: "Which database?", options: [] }] } })).toBe("Which database?");
    expect(attentionText({ kind: "permission", request: { requestId: "r", title: "", options: [] } })).toBe("Permission");
    expect(attentionText({ kind: "permission", request: { requestId: "r", title: "x".repeat(900), options: [] } })).toHaveLength(501);
  });
});
