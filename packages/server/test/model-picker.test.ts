// The model picker of nested sessions (local and cloud): a pick reaches the vendor, and a route that
// can't change the model says so instead of snapping back.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { RELAY_SCRIPT } from "../src/cloud-relay-script.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { SessionManager } from "../src/sessions.js";
import { TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fakeCloud = path.join(fixtures, "fake-cloud.mjs");
const fakeAcp = path.join(fixtures, "fake-acp.mjs");
const fakeCodex = path.join(fixtures, "fake-codex.mjs");
cloudPolling.scale = 0.01;
const relayScript = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-")), "cloud-relay.mjs");
fs.writeFileSync(relayScript, RELAY_SCRIPT);
// The container's home: the setup script allowed the relay to run the fake agent (node with its script).
const relayHome = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-relay-home-"));
fs.mkdirSync(path.join(relayHome, ".somnio"));
fs.writeFileSync(path.join(relayHome, ".somnio", "relay-allow.json"), JSON.stringify([{ command: "node", args: [fakeAcp], env: {} }]));

let mgr: SessionManager | undefined;
let terms: TerminalManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  terms?.shutdown();
  mgr = undefined;
  terms = undefined;
});

function setup(extra: Parameters<ReturnType<typeof tempStore>["saveAgent"]>[0][] = []) {
  const store = tempStore();
  store.saveAgent({ id: "lead", name: "Lead", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true });
  for (const a of extra) store.saveAgent(a);
  mgr = new SessionManager(store);
  terms = new TerminalManager(() => undefined);
  mgr.terminals = terms;
  mgr.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  return mgr;
}

async function parent(m: SessionManager) {
  const p = await m.create({ agentId: "lead", cwd: process.cwd() });
  await waitFor(async () => (await m.open(p.id)).summary.status === "idle");
  return p.id;
}

const idle = (m: SessionManager, id: string) => waitFor(async () => (await m.open(id)).summary.status === "idle");
const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;

describe("model picker in nested sessions", () => {
  it("switches the model of a nested local ACP session live", async () => {
    const m = setup([{ id: "acp", name: "ACP", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true }]);
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "acp", prompt: "hello", model: "fake-small", mode: "yolo", wakeWhenDone: false });
    await idle(m, child.id);
    await m.setModel(child.id, "fake-large");
    expect((await m.open(child.id)).summary.model).toBe("fake-large");
    await m.send(child.id, "tool now");
    const tool = await waitFor(async () => (await m.open(child.id)).items.find((i) => i.type === "tool" && i.status === "done"));
    expect((tool as { output?: string }).output).toContain("wrote with fake-large");
  });

  it("switches the model of a nested local Codex session for its next turn", async () => {
    const m = setup([{ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCodex], env: {}, enabled: true }]);
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "codex", prompt: "hello", wakeWhenDone: false });
    // The fake asks before its one command; each turn's ask is answered.
    const answer = async (n: number) => {
      const perm = await waitFor(async () => (await m.open(child.id)).items.filter((i) => i.type === "permission")[n] as any);
      m.respond(child.id, perm.request.requestId, { kind: "permission", optionId: "accept" });
    };
    await answer(0);
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "result"));
    await idle(m, child.id);
    await m.setModel(child.id, "gpt-other");
    await m.send(child.id, "again");
    await answer(1);
    // The fake numbers its reply the same each turn, so the turns' text runs together.
    await waitFor(async () => lastAssistant((await m.open(child.id)).items)?.text.endsWith("Hello gpt-other/"));
    expect((await m.open(child.id)).summary.model).toBe("gpt-other");
  });

  it("gives a nested Claude cloud session the picked model and effort, and keeps the pick", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup([{ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true }]);
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")) as { prompts: string[]; commands?: string[]; launch?: string[] };
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "claude", prompt: "fix it", model: "opus", cloud: true, repo: "octo/repo", wakeWhenDone: false });
    await waitFor(async () => (await m.open(child.id)).summary.nativeId);
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant" && i.text.startsWith("reply:<somnio-session-context")));
    await idle(m, child.id);
    // Created with the model; the cloud keeps its permission mode once created.
    expect(state().launch).toEqual(expect.arrayContaining(["--model", "opus"]));
    expect((await m.open(child.id)).summary.cloud).toMatchObject({ model: "opus" });
    expect((await m.open(child.id)).options.fixed).toEqual(["mode"]);
    await expect(m.setMode(child.id, "plan")).rejects.toThrow(/permission mode/);

    // A pick reaches the cloud session as its own /model command, at once.
    await m.setModel(child.id, "sonnet");
    await m.setEffort(child.id, "high");
    expect(state().commands).toEqual(["/model sonnet", "/effort high"]);
    let o = await m.open(child.id);
    expect(o.summary).toMatchObject({ model: "sonnet", effort: "high" });
    expect(o.summary.cloud).toMatchObject({ model: "sonnet", effort: "high" });

    // The next message doesn't repeat it, and reading the cloud back doesn't undo it.
    await m.send(child.id, "next");
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant" && i.text === "reply:next"));
    await idle(m, child.id);
    expect(state().commands).toEqual(["/model sonnet", "/effort high"]);
    expect(state().prompts.slice(1)).toEqual(["next"]);
    o = await m.open(child.id);
    expect(o.summary.model).toBe("sonnet");

    // Back to the CLI's default.
    await m.setModel(child.id, "");
    expect(state().commands!.at(-1)).toBe("/model default");
    expect((await m.open(child.id)).summary.model).toBeUndefined();
  });

  it("applies a pick made while a Claude cloud session was closed before its next message", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup([{ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true }]);
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")) as { prompts: string[]; commands?: string[] };
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "claude", prompt: "fix it", cloud: true, repo: "octo/repo", wakeWhenDone: false });
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant" && i.text.startsWith("reply:<somnio-session-context")));
    await idle(m, child.id);
    expect((await m.open(child.id)).summary.cloud).toMatchObject({ model: "" });
    await m.close(child.id);
    await m.setModel(child.id, "haiku");
    expect((await m.open(child.id)).summary.model).toBe("haiku");
    expect(state().commands ?? []).toEqual([]);
    await m.send(child.id, "next");
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant" && i.text === "reply:next"));
    expect(state().commands).toEqual(["/model haiku"]);
    expect(state().prompts.slice(1)).toEqual(["next"]);
    expect((await m.open(child.id)).summary.model).toBe("haiku");
  });

  it("keeps a relay cloud session's pick when its turns are read again", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const m = setup([
      { id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf, FAKE_RELAY_SCRIPT: relayScript, HOME: relayHome, USERPROFILE: relayHome }, enabled: true },
      { id: "gemini", name: "Gemini CLI", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true },
    ]);
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "gemini", prompt: "hello", cloud: true, repo: "octo/repo", wakeWhenDone: false });
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant"));
    await idle(m, child.id);
    expect((await m.open(child.id)).summary.model).toBe("fake-small");
    // Picked while closed: reopening reads the earlier turn (run on fake-small) again.
    await m.close(child.id);
    await m.setModel(child.id, "fake-large");
    await m.resume(child.id);
    await waitFor(async () => (await m.open(child.id)).summary.live);
    // Reopening follows the cloud session until the earlier turn has been read again (the session
    // shows running and refuses a send meanwhile): checked once that read is done, however long it takes.
    await idle(m, child.id);
    await waitFor(() => !(m as any).sessions.get(child.id).driver.refuseSend?.());
    expect((await m.open(child.id)).summary.model).toBe("fake-large");
    // The next turn runs on it.
    await m.send(child.id, "again");
    await waitFor(async () => (await m.open(child.id)).items.filter((i) => i.type === "assistant").length === 2);
    await idle(m, child.id);
    expect((await m.open(child.id)).summary.model).toBe("fake-large");
  });

  it("starts a nested Codex cloud thread with the picked model, then says the thread keeps it", async () => {
    const m = setup([{ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCloud], env: {}, enabled: true }]);
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "codex", prompt: "hello", model: "gpt-x", cloud: true, wakeWhenDone: false });
    await waitFor(async () => lastAssistant((await m.open(child.id)).items));
    await idle(m, child.id);
    expect(lastAssistant((await m.open(child.id)).items)!.text).toContain('"-m","gpt-x"');
    expect((await m.open(child.id)).options.fixed).toEqual(["model", "mode", "effort"]);
    await expect(m.setModel(child.id, "gpt-y")).rejects.toThrow(/keeps the model/);
    await expect(m.setEffort(child.id, "high")).rejects.toThrow(/sets the effort/);
    expect((await m.open(child.id)).summary.model).toBe("gpt-x");
    // Also while it's closed.
    await m.close(child.id);
    await expect(m.setModel(child.id, "gpt-y")).rejects.toThrow(/keeps the model/);
    expect((await m.open(child.id)).summary.model).toBe("gpt-x");
  });

  it("uses a model picked before a Codex cloud thread's first turn", async () => {
    const m = setup([{ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCloud], env: {}, enabled: true }]);
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), model: "gpt-x", cloud: {} });
    await waitFor(async () => (await m.open(s.id)).summary.live);
    expect((await m.open(s.id)).options.fixed).toEqual(["mode", "effort"]);
    await m.setModel(s.id, "gpt-y");
    await m.send(s.id, "hello");
    await waitFor(async () => lastAssistant((await m.open(s.id)).items));
    expect(lastAssistant((await m.open(s.id)).items)!.text).toContain('"-m","gpt-y"');
  });
});
