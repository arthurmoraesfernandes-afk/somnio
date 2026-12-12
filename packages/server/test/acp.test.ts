import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

function setup() {
  const store = tempStore();
  store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: { SOMNIO_TEST_VAR: "agent" }, enabled: true });
  mgr = new SessionManager(store);
  return mgr;
}

describe("ACP driver", () => {
  it("runs a terminal sign-in, shows its output, then reconnects", async () => {
    const m = setup();
    const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "token");
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), env: { FAKE_ACP_LOGIN_FILE: loginFile } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const o = await m.open(s.id);
    expect(o.summary.nativeId).toBe("fake-session-1");
    // The sign-in shows its output while active and keeps none of it once done.
    expect(o.items.find((i) => i.type === "signin")).toMatchObject({ state: "done", text: "" });
    expect(fs.existsSync(loginFile)).toBe(true);
  });

  it("runs the CLI's own sign-in when the agent only offers one it handles out of sight", async () => {
    const store = tempStore();
    const script = path.join(fixtures, "fake-acp.mjs");
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [script], login: [script, "--login"], env: {}, enabled: true });
    const m = (mgr = new SessionManager(store));
    const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "token");
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), env: { FAKE_ACP_LOGIN_FILE: loginFile, FAKE_ACP_AGENT_AUTH: "1" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await m.open(s.id)).items.find((i) => i.type === "signin")).toMatchObject({ state: "done" });
    expect(fs.existsSync(loginFile)).toBe(true);
  });

  it("streams, asks permission, and reports modes/models/commands", async () => {
    const m = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "please use a tool" });
    const opened = () => m.open(s.id);
    const perm = await waitFor(async () => (await opened()).items.find((i) => i.type === "permission"));
    const p = perm as any;
    expect((await opened()).summary.status).toBe("awaiting");
    const o = await opened();
    expect(o.options.modes.map((x) => x.id)).toEqual(["ask", "yolo"]);
    expect(o.options.models.map((x) => x.id)).toEqual(["fake-small", "fake-large"]);
    expect(o.options.commands[0]?.name).toBe("compress");
    m.respond(s.id, p.request.requestId, { kind: "permission", optionId: "allow" });
    await waitFor(async () => (await opened()).summary.status === "idle");
    const items = (await opened()).items;
    expect(items.find((i) => i.type === "assistant")).toMatchObject({ text: "You said: please use a tool" });
    expect(items.find((i) => i.type === "thinking")).toMatchObject({ text: "thinking..." });
    expect(items.find((i) => i.type === "tool")).toMatchObject({ status: "done", output: "wrote with fake-small env=agent" });
    expect(items.find((i) => i.type === "permission")).toMatchObject({ resolution: "Allow" });
    expect(items.find((i) => i.type === "plan")).toBeTruthy();
    expect((await opened()).summary.context).toEqual({ used: 1234, max: 100000 });
  });

  it("answers an interactive sign-in through its own input, never through chat", async () => {
    const m = setup();
    const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "token");
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), env: { FAKE_ACP_LOGIN_FILE: loginFile, FAKE_ACP_LOGIN_ASK: "1" } });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "signin" && i.text.includes("Continue?")));
    const attempt = (await m.open(s.id)).items.find((i) => i.type === "signin") as any;
    expect(attempt.text).toContain("https://example.com/device");
    await expect(m.send(s.id, "y")).rejects.toThrow(/Signing in/);
    await expect(m.signInInput(s.id, "login-stale", "y")).rejects.toThrow(/ended/);
    await m.signInInput(s.id, attempt.attemptId, "n");
    await m.signInInput(s.id, attempt.attemptId, "y");
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const o = await m.open(s.id);
    expect(o.summary.nativeId).toBe("fake-session-1");
    expect(o.items.some((i) => i.type === "user")).toBe(false);
  });

  it("stops a pending sign-in when the session closes and does not reconnect", async () => {
    const m = setup();
    const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "token");
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), env: { FAKE_ACP_LOGIN_FILE: loginFile, FAKE_ACP_LOGIN_ASK: "1" } });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "signin" && i.text.includes("Continue?")));
    await m.close(s.id);
    await new Promise((r) => setTimeout(r, 300));
    const o = await m.open(s.id);
    expect(o.summary.nativeId).toBeUndefined();
    expect(o.summary.live).toBeFalsy();
    expect(o.summary.status).toBe("closed");
  });

  it("Stop cancels a sign-in instead of reconnecting, and a queued first prompt is not sent", async () => {
    const m = setup();
    const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "token");
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), prompt: "hello", env: { FAKE_ACP_LOGIN_FILE: loginFile, FAKE_ACP_LOGIN_ASK: "1" } });
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "signin" && i.text.includes("Continue?")));
    await m.interrupt(s.id);
    await waitFor(async () => (await m.open(s.id)).summary.status === "error");
    const o = await m.open(s.id);
    expect(o.summary.nativeId).toBeUndefined();
    expect(o.items.some((i) => i.type === "user")).toBe(false);
  });

  it("stays starting while post-sign-in setup runs, and refuses sends until ready", async () => {
    const m = setup();
    const loginFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-login-")), "token");
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), mode: "yolo", env: { FAKE_ACP_LOGIN_FILE: loginFile, FAKE_ACP_SLOW_SET_MODE: "600" } });
    await waitFor(async () => fs.existsSync(loginFile));
    await waitFor(async () => !!(await m.open(s.id)).summary.nativeId);
    expect((await m.open(s.id)).summary.status).toBe("starting");
    await expect(m.send(s.id, "too early")).rejects.toThrow(/Signing in/);
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    expect((await m.open(s.id)).summary.mode).toBe("yolo");
    expect((await m.open(s.id)).items.some((i) => i.type === "user")).toBe(false);
  });

  it("scrubs sign-in output left in saved session files", async () => {
    const store = tempStore();
    const dir = store.dataDir;
    const file = path.join(dir, "sessions", "old.json");
    const summary = { id: "old", agentId: "fake", title: "t", cwd: process.cwd(), origin: "somnio", kind: "top", status: "closed", live: false, createdAt: 1, updatedAt: 1 };
    fs.writeFileSync(file, JSON.stringify({ summary, items: [{ type: "signin", id: "a", attemptId: "a", state: "active", text: "code SECRET-1" }] }));
    mgr = new SessionManager(store);
    expect((await mgr.open("old")).items[0]).toMatchObject({ state: "cancelled", text: "" });
    store.flush();
    expect(fs.readFileSync(file, "utf8")).not.toContain("SECRET-1");
  });

  it("switches mode and model live and layers session env", async () => {
    const m = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd(), env: { SOMNIO_TEST_VAR: "session" } });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.setMode(s.id, "yolo");
    await m.setModel(s.id, "fake-large");
    expect((await m.open(s.id)).summary).toMatchObject({ mode: "yolo", model: "fake-large" });
    await m.send(s.id, "tool now");
    await waitFor(async () => (await m.open(s.id)).items.some((i) => i.type === "tool" && i.status === "done"));
    const tool = (await m.open(s.id)).items.find((i) => i.type === "tool") as any;
    expect(tool.output).toBe("wrote with fake-large env=session");
    expect((await m.open(s.id)).items.some((i) => i.type === "permission")).toBe(false);
  });

  it("resumes a closed session through session/load", async () => {
    const m = setup();
    const s = await m.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.close(s.id);
    expect((await m.open(s.id)).summary.live).toBe(false);
    await m.resume(s.id);
    const o = await m.open(s.id);
    expect(o.summary.live).toBe(true);
    expect(o.items.some((i) => i.type === "user" && i.text === "earlier question")).toBe(true);
  });

  it("reports a missing executable as an error, not a crash", async () => {
    const store = tempStore();
    store.saveAgent({ id: "ghost", name: "Ghost", driver: "acp", command: "definitely-not-a-real-binary-xyz", args: [], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const s = await mgr.create({ agentId: "ghost", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "error");
    expect((await mgr.open(s.id)).items[0]).toMatchObject({ type: "notice", level: "error" });
  });
});

describe("ACP subagent updates", () => {
  it("maps a nested update into the child session when the parent's sessionId is a getter", async () => {
    const { AcpMapper } = await import("../src/drivers/acp.js");
    const childItems: unknown[] = [];
    const child = { sessionId: "child-1", upsert: (i: unknown) => childItems.push(i), appendText: (..._a: unknown[]) => childItems.push(_a), patchSummary: () => undefined, getItem: () => undefined };
    const ctx = {
      get sessionId() {
        return "parent";
      },
      upsert: () => undefined,
      appendText: () => undefined,
      patchSummary: () => undefined,
      getItem: () => undefined,
      setOptions: () => undefined,
      child: () => child,
    };
    const m = new AcpMapper(ctx as never);
    m.onUpdate({ sessionUpdate: "subagent_update", subagentId: "s1", title: "Helper", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } });
    expect(childItems.length).toBeGreaterThan(0);
  });

  describe("mode auto", () => {
    const modes = JSON.stringify([{ id: "default", name: "Default" }, { id: "autoEdit", name: "Auto Edit" }, { id: "yolo", name: "YOLO" }]);
    const agent = (id: string) => {
      const store = tempStore();
      store.saveAgent({ id, name: id, driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: { FAKE_ACP_MODES: modes }, enabled: true });
      return (mgr = new SessionManager(store));
    };

    it("maps to the vendor's own mode, listed in the picker", async () => {
      const m = agent("gemini");
      const s = await m.create({ agentId: "gemini", cwd: process.cwd(), mode: "auto" });
      await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
      const o = await m.open(s.id);
      expect(o.summary.mode).toBe("auto");
      expect(o.options.modes.map((x) => x.id)).toEqual(["auto", "default", "autoEdit", "yolo"]);
      // Live too
      await m.setMode(s.id, "default");
      await m.setMode(s.id, "auto");
      expect((await m.open(s.id)).summary.mode).toBe("auto");
    });

    it("leaves the CLI's own mode alone when the vendor has no equivalent", async () => {
      const m = agent("opencode");
      const s = await m.create({ agentId: "opencode", cwd: process.cwd(), mode: "auto" });
      await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
      const o = await m.open(s.id);
      expect(o.summary.status).toBe("idle");
      expect(o.summary.mode).toBe("ask");
      expect(o.options.modes.map((x) => x.id)).toEqual(["default", "autoEdit", "yolo"]);
    });
  });
});
