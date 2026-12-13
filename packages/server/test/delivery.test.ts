import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { claudeDriver } from "../src/drivers/claude.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

function acp(env: Record<string, string> = {}) {
  const store = tempStore();
  store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env, enabled: true });
  mgr = new SessionManager(store);
  return { m: mgr, store };
}

const users = async (m: SessionManager, id: string) => (await m.open(id)).items.filter((i) => i.type === "user").map((i) => (i as any).text as string);
const replies = async (m: SessionManager, id: string) => (await m.open(id)).items.filter((i) => i.type === "assistant").map((i) => (i as any).text as string);

describe("messages sent while a turn runs", () => {
  it("queues a message until the turn ends, editable and removable meanwhile", async () => {
    const { m } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).summary.status === "running");
    await m.send(s.id, "first", undefined, "c1", "queue");
    await m.send(s.id, "second", undefined, "c2", "queue");
    await m.send(s.id, "third", undefined, "c3", "queue");
    // A retried frame is acknowledged, not queued twice.
    await m.send(s.id, "first", undefined, "c1", "queue");
    let q = (await m.open(s.id)).summary.queued!;
    expect(q.map((x) => x.text)).toEqual(["first", "second", "third"]);
    expect(await users(m, s.id)).toEqual(["hang"]);
    m.queueEdit(s.id, q[0]!.id, "first, edited");
    m.queueRemove(s.id, q[1]!.id);
    expect(() => m.queueEdit(s.id, q[1]!.id, "x")).toThrow(/no longer queued/);
    expect(() => m.queueEdit(s.id, q[0]!.id, "  ")).toThrow(/empty/);
    q = (await m.open(s.id)).summary.queued!;
    expect(q.map((x) => x.text)).toEqual(["first, edited", "third"]);
    // The turn ends by itself (here: a cancel from outside the queue): each queued message is a turn of its own, in order.
    (m as any).get(s.id).driver.interrupt();
    await waitFor(async () => (await users(m, s.id)).length === 3);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && !(await m.open(s.id)).summary.queued);
    expect(await users(m, s.id)).toEqual(["hang", "first, edited", "third"]);
    expect((await replies(m, s.id)).filter((t) => t.startsWith("You said: "))).toEqual(["You said: first, edited", "You said: third"]);
  });

  it("steers a CLI without its own steering by stopping the turn and sending the message next", async () => {
    const { m } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).summary.status === "running");
    await m.send(s.id, "later", undefined, "q1", "queue");
    await m.send(s.id, "change course", undefined, "s1", "steer");
    // The steering message goes ahead of the queue; the queue follows.
    await waitFor(async () => (await users(m, s.id)).length === 3);
    expect(await users(m, s.id)).toEqual(["hang", "change course", "later"]);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect(await replies(m, s.id)).toContain("You said: change course");
  });

  it("holds the queue after Stop until the person sends again", async () => {
    const { m } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).summary.status === "running");
    await m.send(s.id, "waiting", undefined, "q1", "queue");
    await m.interrupt(s.id);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 150));
    expect((await m.open(s.id)).summary).toMatchObject({ queueHeld: true, queued: [{ text: "waiting" }] });
    expect(await users(m, s.id)).toEqual(["hang"]);
    // Sending one now releases the hold.
    await m.queueSend(s.id, (await m.open(s.id)).summary.queued![0]!.id);
    await waitFor(async () => (await users(m, s.id)).includes("waiting"));
    const after = (await m.open(s.id)).summary;
    expect(after.queued).toBeUndefined();
    expect(after.queueHeld).toBeUndefined();
  });

  it("sends a queued message right away when the session is idle and nothing else waits", async () => {
    const { m } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "now", undefined, "q1", "queue");
    await waitFor(async () => (await replies(m, s.id)).includes("You said: now"));
    expect((await m.open(s.id)).summary.queued).toBeUndefined();
  });

  it("keeps the queue with the session across a restart", async () => {
    const { m, store } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).summary.status === "running");
    await m.send(s.id, "kept", undefined, "q1", "queue");
    await m.shutdown();
    mgr = new SessionManager(store);
    const again = await mgr.open(s.id);
    expect(again.summary.queued?.map((q) => q.text)).toEqual(["kept"]);
    mgr.queueRemove(s.id, again.summary.queued![0]!.id);
    expect((await mgr.open(s.id)).summary.queued).toBeUndefined();
  });

  it("starts a session that is not running when a message is queued behind restored ones", async () => {
    const { m, store } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).summary.status === "running");
    await m.send(s.id, "restored", undefined, "q1", "queue");
    await m.shutdown();
    const m2 = (mgr = new SessionManager(store));
    expect((await m2.open(s.id)).summary.live).toBe(false);
    // A retry of a later message after the restart: the session starts and both go, in order.
    await m2.send(s.id, "retried", undefined, "q2", "queue");
    await waitFor(async () => (await users(m2, s.id)).includes("retried"));
    expect((await users(m2, s.id)).slice(-2)).toEqual(["restored", "retried"]);
  });

  it("does not queue a removed message again when its send is retried", async () => {
    const { m } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).summary.status === "running");
    await m.send(s.id, "unwanted", undefined, "q1", "queue");
    m.queueRemove(s.id, (await m.open(s.id)).summary.queued![0]!.id);
    await m.send(s.id, "unwanted", undefined, "q1", "queue");
    expect((await m.open(s.id)).summary.queued).toBeUndefined();
  });

  it("drops queued attachments lost in a restart, and a message that was only attachments", async () => {
    const { m, store } = acp();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).summary.status === "running");
    const img = [{ mediaType: "image/png", data: "iVBORw0KGgo=", name: "a.png" }];
    await m.send(s.id, "", img, "q1", "queue");
    await m.send(s.id, "with a file", img, "q2", "queue");
    expect((await m.open(s.id)).summary.queued?.map((q) => q.images)).toEqual([1, 1]);
    await m.shutdown();
    mgr = new SessionManager(store);
    expect((await mgr.open(s.id)).summary.queued).toEqual([{ id: expect.any(String), text: "with a file", at: expect.any(Number) }]);
  });

  it("steers Codex with turn/steer inside the running turn", async () => {
    const store = tempStore();
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const m = mgr;
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), mode: "full-access" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hi");
    // The turn waits on an approval: still running.
    const perm = (await waitFor(async () => (await m.open(s.id)).items.find((i) => i.type === "permission"))) as any;
    await m.send(s.id, "look here instead", undefined, "s1", "steer");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "assistant" && (i as any).text.includes("steered: look here instead")));
    // Steering did not stop the turn: the approval is still open, and the queue is empty.
    expect(((await m.open(s.id)).items.find((i) => i.type === "permission") as any).resolution).toBeUndefined();
    expect((await m.open(s.id)).summary.queued).toBeUndefined();
    await m.send(s.id, "afterwards", undefined, "q1", "queue");
    expect((await m.open(s.id)).summary.queued?.map((q) => q.text)).toEqual(["afterwards"]);
    m.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "accept" });
    await waitFor(async () => (await users(m, s.id)).includes("afterwards"));
    expect(await users(m, s.id)).toEqual(["hi", "look here instead", "afterwards"]);
  });

  it("steers Claude with a priority now message from the person", async () => {
    const sink = { sessionId: "x", upsert: () => undefined, appendText: () => undefined, patchSummary: () => undefined, getItem: () => undefined };
    const ctx = { ...sink, profile: { id: "claude", name: "Claude", driver: "claude", command: "claude", args: [], env: {}, enabled: true }, cwd: process.cwd(), env: {}, setOptions: () => undefined, child: () => sink, ask: async () => ({ kind: "cancel" }), log: () => undefined };
    const d = claudeDriver.create(ctx as any);
    await d.send("plain");
    await d.steer!("redirect");
    const it = ((d as any).input as AsyncIterable<any>)[Symbol.asyncIterator]();
    const a = (await it.next()).value;
    const b = (await it.next()).value;
    expect(a.priority).toBeUndefined();
    expect(a.message.content.at(-1)).toMatchObject({ type: "text", text: "plain" });
    expect(b).toMatchObject({ type: "user", priority: "now", origin: { kind: "human" } });
    expect(b.message.content.at(-1)).toMatchObject({ type: "text", text: "redirect" });
    // A queued message waits for any turn still running instead of joining it.
    await d.send("queued", undefined, undefined, { later: true });
    expect((await it.next()).value).toMatchObject({ priority: "later" });
  });
});
