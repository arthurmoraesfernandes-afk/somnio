import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { startServer } from "../src/server.js";
import { decodeKey, encodeKey, SessionManager } from "../src/sessions.js";
import { Store } from "../src/store.js";
import { fixtures, recordEvents, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

function setup(env: Record<string, string> = {}) {
  const store = tempStore();
  store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env, enabled: true });
  mgr = new SessionManager(store);
  return { m: mgr, store };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sessionFile = (store: Store, id: string) => path.join(store.dataDir, "sessions", `${encodeURIComponent(id)}.json`);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("lifecycle hardening", () => {
  it("delete during startup leaves no driver, record or file behind", async () => {
    const { m, store } = setup({ FAKE_ACP_SLOW_SET_MODE: "400" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), mode: "yolo" });
    await sleep(100);
    const send = m.send(s.id, "hello").catch((e) => e);
    await m.delete(s.id);
    expect(await send).toBeInstanceOf(Error);
    await sleep(900);
    expect(m.list().some((x) => x.id === s.id)).toBe(false);
    expect(fs.existsSync(sessionFile(store, s.id))).toBe(false);
  });

  it("an env restart racing a delete does not resurrect the session", async () => {
    const { m, store } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const restart = m.setEnv(s.id, { X: "1" }).catch(() => undefined);
    await m.delete(s.id);
    await restart;
    await sleep(600);
    expect(m.list().some((x) => x.id === s.id)).toBe(false);
    expect(fs.existsSync(sessionFile(store, s.id))).toBe(false);
  });

  it("hands the first prompt back when startup fails", async () => {
    const store = tempStore();
    store.saveAgent({ id: "ghost", name: "Ghost", driver: "acp", command: "definitely-not-a-real-binary-xyz", args: [], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const events = recordEvents(mgr);
    const s = await mgr.create({ agentId: "ghost", cwd: process.cwd(), prompt: "keep me" });
    await waitFor(() => events.find((e) => e.event === "session.draft"));
    expect(events.find((e) => e.event === "session.draft")!.data).toMatchObject({ sessionId: s.id, draft: { text: "keep me" } });
    expect((await mgr.open(s.id)).draft).toMatchObject({ text: "keep me" });
  });

  it("Stop during an ordinary startup cancels it and keeps the first prompt unsent", async () => {
    const { m } = setup({ FAKE_ACP_SLOW_SET_MODE: "800" });
    const events = recordEvents(m);
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), mode: "yolo", prompt: "not yet" });
    await sleep(150);
    await m.interrupt(s.id);
    await sleep(1000);
    const o = await m.open(s.id);
    expect(o.summary).toMatchObject({ status: "closed", live: false });
    expect(o.items.some((i) => i.type === "user")).toBe(false);
    expect(events.some((e) => e.event === "session.draft" && e.data.draft.text === "not yet")).toBe(true);
  });

  it("an agent that dies during setup fails the start instead of looking ready", async () => {
    const { m } = setup({ FAKE_ACP_EXIT_IN_SET_MODE: "1" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), mode: "yolo", prompt: "hi" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "error");
    expect((await m.open(s.id)).items.some((i) => i.type === "user")).toBe(false);
  });

  it("refuses a second prompt while a turn runs, before recording it", async () => {
    const { m } = setup({ FAKE_ACP_SLOW_PROMPT: "200" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "one");
    await expect(m.send(s.id, "two")).rejects.toThrow(/busy/);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const o = await m.open(s.id);
    expect(o.items.filter((i) => i.type === "user").map((i: any) => i.text)).toEqual(["one"]);
    await m.send(s.id, "two");
    await waitFor(async () => (await m.open(s.id)).items.filter((i) => i.type === "result").length === 2);
  });

  it("close returns at once even while a startup hangs, and the startup never goes live", async () => {
    const { m } = setup({ FAKE_ACP_HANG_INIT: "1" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hi" });
    await sleep(150);
    const t0 = Date.now();
    await m.close(s.id);
    expect(Date.now() - t0).toBeLessThan(1000);
    await sleep(300);
    expect((await m.open(s.id)).summary).toMatchObject({ status: "closed", live: false });
    expect((await m.open(s.id)).draft).toMatchObject({ text: "hi" });
  });

  it("does not offer the first prompt as a draft while its startup still owns it", async () => {
    const { m } = setup({ FAKE_ACP_SLOW_SET_MODE: "300" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), mode: "yolo", prompt: "go" });
    expect((await m.open(s.id)).draft).toBeUndefined();
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "result"));
    expect((await m.open(s.id)).draft).toBeUndefined();
    expect((await m.open(s.id)).items.filter((i) => i.type === "user")).toHaveLength(1);
  });

  it("cancels permission cards when the agent crashes", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "crash");
    await waitFor(async () => (await m.open(s.id)).summary.status === "closed");
    const o = await m.open(s.id);
    expect(o.items.find((i) => i.type === "permission")).toMatchObject({ resolution: "Cancelled" });
    expect(o.summary.live).toBe(false);
  });

  it("Stop fails unfinished tools and answers late permission requests with cancelled", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "hang");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "tool"));
    await m.interrupt(s.id);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const o = await m.open(s.id);
    expect(o.items.find((i) => i.type === "tool")).toMatchObject({ status: "error" });
    expect(o.items.some((i) => i.type === "assistant" && i.text.includes("late=cancelled"))).toBe(true);
    expect(o.items.some((i) => i.type === "permission")).toBe(false);
  });

  it("refuses a fork the agent cannot make and leaves no shell that could reach the source", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const before = m.list().map((x) => x.id);
    await expect(m.fork(s.id)).rejects.toThrow(/cannot fork/);
    expect(m.list().map((x) => x.id)).toEqual(before);
  });

  it("forks into a separate native session when supported", async () => {
    const { m } = setup({ FAKE_ACP_FORK: "1" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const f = await m.fork(s.id);
    expect(f.nativeId).toBe("fake-session-1-fork");
  });

  it("opens a side chat as a fork nested under its source", async () => {
    const { m } = setup({ FAKE_ACP_FORK: "1" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const f = await m.fork(s.id, true);
    expect(f).toMatchObject({ side: true, nestedUnder: s.id, nativeId: "fake-session-1-fork" });
    expect(f.title).toMatch(/\(side\)$/);
    const plain = await m.fork(s.id);
    expect(plain.side).toBeUndefined();
    expect(plain.nestedUnder).toBeUndefined();
  });

  it("does not duplicate a transcript the session already shows when the agent replays it", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "first" });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "result"));
    await m.close(s.id);
    await m.resume(s.id);
    const o = await m.open(s.id);
    expect(o.items.some((i) => i.type === "user" && i.text === "earlier question")).toBe(false);
    expect(o.summary.live).toBe(true);
  });

  it("acknowledges a retried send once", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await Promise.all([m.send(s.id, "once", undefined, "abc"), m.send(s.id, "once", undefined, "abc")]);
    await m.send(s.id, "once", undefined, "abc");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await m.open(s.id)).items.filter((i) => i.type === "user")).toHaveLength(1);
  });

  it("a paged open still includes a prompt waiting for an answer", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "use a tool" });
    await waitFor(async () => (await m.open(s.id)).items.find((i) => i.type === "permission"));
    await m.update(s.id, { title: "x" });
    const paged = await m.open(s.id, 1);
    expect(paged.items.some((i) => i.type === "permission" && !i.resolution)).toBe(true);
    expect(paged.items[0]!.type).toBe("permission");
    expect(paged.items.length).toBeLessThanOrEqual(2);
    if (paged.items.length === 2) expect(paged.lead).toBe(1);
  });

  it("only the owning session can answer a request, with one of its options", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "use a tool" });
    const perm = (await waitFor(async () => (await m.open(s.id)).items.find((i) => i.type === "permission"))) as any;
    expect(() => m.respond("someone-else", perm.request.requestId, { kind: "permission", optionId: "allow" })).toThrow(/another session/);
    expect(() => m.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "bogus" })).toThrow(/Unknown option/);
    expect(() => m.respond(s.id, perm.request.requestId, { kind: "question", answers: {} })).toThrow(/permission answer/);
    m.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "allow" });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
  });

  it("keeps terminal output within the byte limit, on a character boundary", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "term:5");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, "term:0");
    await waitFor(async () => (await m.open(s.id)).items.filter((i) => i.type === "result").length === 2);
    const texts = (await m.open(s.id)).items.filter((i) => i.type === "assistant").map((i: any) => JSON.parse(i.text.replace("You said: ", "") || "{}"));
    expect(texts[0]).toMatchObject({ output: "éé", truncated: true });
    expect(texts[1]).toMatchObject({ output: "", truncated: true });
  });

  it.skipIf(process.platform === "win32")("close kills the agent's whole process group", async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-pg-")), "pid");
    const { m } = setup({ FAKE_ACP_GRANDCHILD: pidFile });
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const pid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
    expect(alive(pid)).toBe(true);
    await m.close(s.id);
    await waitFor(() => !alive(pid), 5000);
  });

  it("a deleted history session stays out of the list after a rescan", async () => {
    const store = tempStore();
    store.saveSettings({ scanHistory: true });
    store.saveAgent({ ...store.agent("claude")!, historyDir: path.join(fixtures, "claude") });
    for (const a of store.agents()) if (a.id !== "claude") store.saveAgent({ ...a, enabled: false });
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    expect(mgr.list().some((x) => x.id === "h:claude:sess-1")).toBe(true);
    await mgr.delete("h:claude:sess-1");
    await mgr.refreshHistory();
    const ids = mgr.list().map((x) => x.id);
    expect(ids).not.toContain("h:claude:sess-1");
    expect(ids).not.toContain("h:claude:sess-1:agent-abc123");
    expect(ids).toContain("h:claude:sess-2");
    // Hidden entries survive a restart.
    const again = new SessionManager(store);
    await again.refreshHistory();
    expect(again.list().map((x) => x.id)).not.toContain("h:claude:sess-1");
  });
});

describe("lifecycle hardening (review round 2)", () => {
  it("never starts a driver for a read-only subagent", async () => {
    const store = tempStore();
    store.saveSettings({ scanHistory: true });
    store.saveAgent({ ...store.agent("claude")!, historyDir: path.join(fixtures, "claude") });
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    await mgr.open("h:claude:sess-1:agent-abc123");
    await expect(mgr.send("h:claude:sess-1:agent-abc123", "hi")).rejects.toThrow(/read-only/);
    await expect(mgr.resume("h:claude:sess-1:agent-abc123")).rejects.toThrow(/read-only/);
  });

  it("concurrent deletes share one operation", async () => {
    const { m } = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const a = m.delete(s.id);
    expect(m.delete(s.id)).toBe(a);
    await a;
    expect(m.list().some((x) => x.id === s.id)).toBe(false);
  });

  it("records a dispatched first prompt on disk before the agent sees it", async () => {
    const { m, store } = setup({ FAKE_ACP_SLOW_PROMPT: "300" });
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "durable" });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "user"));
    const saved = JSON.parse(fs.readFileSync(sessionFile(store, s.id), "utf8"));
    expect(saved.items.some((i: any) => i.type === "user" && i.text === "durable")).toBe(true);
    expect(saved.draft).toBeUndefined();
  });

  it("an unsent first prompt survives a restart as a draft", async () => {
    const store = tempStore();
    store.saveAgent({ id: "ghost", name: "Ghost", driver: "acp", command: "definitely-not-a-real-binary-xyz", args: [], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const s = await mgr.create({ agentId: "ghost", cwd: process.cwd(), prompt: "remember me" });
    await waitFor(async () => (await mgr!.open(s.id)).draft);
    await mgr.shutdown();
    mgr = new SessionManager(store);
    expect((await mgr.open(s.id)).draft).toMatchObject({ text: "remember me" });
  });
});

describe("store and transport", () => {
  it("a pending write never recreates a deleted session file", async () => {
    const store = tempStore();
    const summary = { id: "x", agentId: "a", title: "t", cwd: "/", origin: "somnio", kind: "top", status: "closed", live: false, createdAt: 1, updatedAt: 1 } as const;
    store.saveSession("x", () => ({ summary, items: [] }));
    await store.deleteSession("x");
    await sleep(600);
    expect(fs.existsSync(sessionFile(store, "x"))).toBe(false);
  });

  it("child keys encode reversibly so distinct keys never collide", () => {
    expect(encodeKey("a/b")).not.toBe(encodeKey("a_b"));
    expect(encodeKey("a b")).not.toBe(encodeKey("a?b"));
    for (const k of ["toolu_01ABC", "a/b c", "ünï", "%41", "\ud800x", "\udc00x"]) expect(decodeKey(encodeKey(k))).toBe(k);
    expect(encodeKey("\ud800")).not.toBe(encodeKey("\udc00"));
    expect(encodeKey("toolu_01ABC")).toBe("toolu_01ABC");
  });

  it("ignores malformed frames without crashing", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-srv-"));
    const srv = await startServer({ dataDir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace("http", "ws")}/ws`);
      const msgs: any[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
      await new Promise((r) => ws.once("open", r));
      for (const f of ["null", "[]", "42", '{"id":1}', '{"id":2,"method":"__proto__"}']) ws.send(f);
      ws.send(JSON.stringify({ id: 3, method: "server.info" }));
      ws.send(JSON.stringify({ id: 4, method: "sessions.send", params: { id: "nope", text: "x", clientId: "c1", backend: "another-backend" } }));
      // The server survives every malformed frame and still answers a valid one.
      await waitFor(() => msgs.some((x) => x.id === 3) && msgs.some((x) => x.id === 4), 3000);
      expect(msgs.find((x) => x.id === 3).result.version).toBeTruthy();
      // A stable instance id, and a message queued for another backend is refused with a code.
      expect(msgs.find((x) => x.id === 3).result.instanceId).toBe(fs.readFileSync(path.join(dataDir, "instance-id"), "utf8"));
      expect(msgs.find((x) => x.id === 4).error.code).toBe("wrong_backend");
      expect(msgs.find((x) => x.id === 2).error.message).toMatch(/Unknown method/);
      ws.close();
    } finally {
      await srv.close();
    }
  });

  it("never lets an older write's retry overwrite a newer record, and reports a failed flush", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-store-"));
    try {
      const store = new Store(dir);
      const file = path.join(dir, "sessions", "s1.json");
      fs.mkdirSync(file, { recursive: true }); // the target is a directory: writes fail
      const rec = (title: string) => ({ summary: { id: "s1", title } as any, items: [], options: {} as any });
      store.saveSession("s1", () => rec("old"));
      store.flushSession("s1");
      store.saveSession("s1", () => rec("old"));
      expect(store.flushSession("s1")).toBe(false);
      store.saveSession("s1", () => rec("older"));
      await new Promise((r) => setTimeout(r, 500)); // debounced write fails and schedules a retry
      fs.rmSync(file, { recursive: true });
      store.saveSession("s1", () => rec("new"));
      expect(store.flushSession("s1")).toBe(true);
      await new Promise((r) => setTimeout(r, 1200)); // the stale retry would have fired by now
      expect(JSON.parse(fs.readFileSync(file, "utf8")).summary.title).toBe("new");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
