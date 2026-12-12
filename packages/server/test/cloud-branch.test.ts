// Cloud sessions on an existing branch, agents switching a nested session's model, and the
// roster of nested sessions in reports.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { cloudPolling } from "../src/drivers/cloud.js";
import { validBranch } from "../src/cloud-setup.js";
import { SessionManager } from "../src/sessions.js";
import { TerminalManager } from "../src/terminals.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fakeCloud = path.join(fixtures, "fake-cloud.mjs");
const fakeAcp = path.join(fixtures, "fake-acp.mjs");
cloudPolling.scale = 0.01;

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
  const m = (mgr = new SessionManager(store));
  terms = new TerminalManager(() => undefined);
  m.terminals = terms;
  const clones: { repo: string; branch?: string }[] = [];
  m.cloudClone = async (_d, repo, _e, _s, branch) => {
    if (branch === "gone") throw new Error("Remote branch gone not found");
    clones.push({ repo, branch });
    return fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
  };
  return { m, clones };
}

async function parent(m: SessionManager) {
  const p = await m.create({ agentId: "lead", cwd: process.cwd() });
  await waitFor(async () => (await m.open(p.id)).summary.status === "idle");
  return p.id;
}

const idle = (m: SessionManager, id: string) => waitFor(async () => (await m.open(id)).summary.status === "idle");
const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;

describe("cloud sessions on an existing branch", () => {
  it("starts a Claude cloud session on the branch and tells it to push there", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const { m, clones } = setup([{ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true }]);
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")) as { prompts: string[] };
    const from = await parent(m);
    const r = JSON.parse(await m.mcpHost.call(from, "start_session", { agent: "claude", prompt: "fix the review findings", cloud: true, repo: "octo/repo", branch: "feat/pr-187", wake_when_done: false }));
    await waitFor(async () => (await m.open(r.session_id)).summary.nativeId);
    expect(clones).toEqual([{ repo: "octo/repo", branch: "feat/pr-187" }]);
    expect((await m.open(r.session_id)).summary.cloud).toMatchObject({ branch: "feat/pr-187", startBranch: "feat/pr-187" });
    const first = await waitFor(() => state().prompts[0]);
    expect(first).toContain("fix the review findings");
    expect(first).toContain("git push origin HEAD:feat/pr-187");
    // Only the first prompt carries it, and the transcript shows what was asked.
    await idle(m, r.session_id);
    const user = (await m.open(r.session_id)).items.find((i) => i.type === "user") as { text: string };
    expect(user.text).not.toContain("somnio-note");
    await m.send(r.session_id, "next");
    await waitFor(() => state().prompts.length === 2);
    expect(state().prompts[1]).toBe("next");
  });

  it("starts a Codex cloud thread on the branch the same way", async () => {
    const { m, clones } = setup([{ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCloud], env: {}, enabled: true }]);
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "codex", prompt: "hello", cloud: true, repo: "octo/repo", branch: "pr-head", wakeWhenDone: false });
    await waitFor(async () => lastAssistant((await m.open(child.id)).items));
    expect(clones).toEqual([{ repo: "octo/repo", branch: "pr-head" }]);
    expect(lastAssistant((await m.open(child.id)).items)!.text).toContain("HEAD:pr-head");
  });

  it("keeps today's behaviour without a branch, and refuses a bad or local one", async () => {
    const { m, clones } = setup([{ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCloud], env: {}, enabled: true }]);
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "codex", prompt: "hello", cloud: true, repo: "octo/repo", wakeWhenDone: false });
    await waitFor(async () => lastAssistant((await m.open(child.id)).items));
    expect(clones).toEqual([{ repo: "octo/repo", branch: undefined }]);
    expect(lastAssistant((await m.open(child.id)).items)!.text).not.toContain("HEAD:");
    expect((await m.open(child.id)).summary.cloud?.startBranch).toBeUndefined();
    await expect(m.startNested(from, { agent: "codex", prompt: "x", cloud: true, repo: "octo/repo", branch: "--upload-pack=x", wakeWhenDone: false })).rejects.toThrow(/Not a branch/);
    await expect(m.startNested(from, { agent: "lead", prompt: "x", branch: "main", wakeWhenDone: false })).rejects.toThrow(/cloud sessions/);
    expect(validBranch("a/b-1.2")).toBe(true);
    for (const b of ["-x", "a..b", "a b", "a/", "x.lock"]) expect(validBranch(b)).toBe(false);
  });

  it("starts a review seat of cloud work on the work's branch, or on the default one when it isn't pushed", async () => {
    const { m, clones } = setup([{ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCloud], env: {}, enabled: true }]);
    const work = await m.create({ agentId: "codex", cwd: process.cwd(), cloud: { repo: "octo/repo", branch: "pr-head" } });
    const seat = await m.startSeat({ parentId: work.id, agentId: "codex", prompt: "review", title: "Review", role: "reviewer" });
    expect(seat.cloud).toMatchObject({ repo: "octo/repo", startBranch: "pr-head" });
    // A seat reads the branch: told to push nothing, not that it may push.
    const said = await waitFor(async () => lastAssistant((await m.open(seat.id)).items)?.text);
    expect(said).toContain("read only");
    expect(said).not.toContain("HEAD:pr-head");
    const other = await m.create({ agentId: "codex", cwd: process.cwd(), cloud: { repo: "octo/repo" } });
    (m as any).patch((m as any).get(other.id), { cloud: { repo: "octo/repo", branch: "gone" } }, false);
    const seat2 = await m.startSeat({ parentId: other.id, agentId: "codex", prompt: "review", title: "Review", role: "reviewer" });
    expect(seat2.cloud?.startBranch).toBeUndefined();
    expect(clones.map((c) => c.branch)).toEqual(["pr-head", "pr-head", undefined, undefined]);
  });
});

describe("agents switching a session's model", () => {
  it("send_message's model and effort reach a Claude cloud session as the picker's commands", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const { m } = setup([{ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fakeCloud], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true }]);
    const state = () => JSON.parse(fs.readFileSync(path.join(conf, "fake-cloud-state.json"), "utf8")) as { prompts: string[]; commands?: string[] };
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "claude", prompt: "fix it", cloud: true, repo: "octo/repo", wakeWhenDone: false });
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant"));
    await idle(m, child.id);
    const res = await m.mcpHost.call(from, "send_message", { session_id: child.id, message: "go on", model: "opus", effort: "high" });
    expect(res).toMatch(/^Set model opus, effort high; the next turn runs on it\. Delivered to /);
    await waitFor(async () => (await m.open(child.id)).items.some((i) => i.type === "assistant" && i.text.includes("go on")));
    expect(state().commands).toEqual(["/model opus", "/effort high"]);
    expect((await m.open(child.id)).summary).toMatchObject({ model: "opus", effort: "high" });
    await idle(m, child.id);
    // A pick alone sends no message.
    const n = state().prompts.length;
    expect(await m.mcpHost.call(from, "send_message", { session_id: child.id, model: "" })).toBe(`Set model default on ${child.id}; the next turn runs on it.`);
    // A message that can't be delivered switches nothing.
    await expect(m.mcpHost.call(child.id, "send_message", { session_id: child.id, message: "x", model: "haiku" })).rejects.toThrow(/itself|own model/);
    expect((await m.open(child.id)).summary.model).toBeUndefined();
    expect(state().commands!.at(-1)).toBe("/model default");
    expect(state().prompts.length).toBe(n);
    await expect(m.mcpHost.call(from, "send_message", { session_id: child.id })).rejects.toThrow(/required/);
  });

  it("switches a local ACP session's model the same way", async () => {
    const { m } = setup([{ id: "acp", name: "ACP", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true }]);
    const from = await parent(m);
    const child = await m.startNested(from, { agent: "acp", prompt: "hello", model: "fake-small", mode: "yolo", wakeWhenDone: false });
    await idle(m, child.id);
    await m.mcpHost.call(from, "send_message", { session_id: child.id, model: "fake-large" });
    expect((await m.open(child.id)).summary.model).toBe("fake-large");
    // The next turn runs on it.
    await m.send(child.id, "tool now");
    const tool = await waitFor(async () => (await m.open(child.id)).items.find((i) => i.type === "tool" && i.status === "done"));
    expect((tool as { output?: string }).output).toContain("wrote with fake-large");
  });
});

describe("nested sessions roster", () => {
  it("leaves archived sessions out of 'Nested sessions now'", async () => {
    const { m } = setup([{ id: "acp", name: "ACP", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true }]);
    const from = await parent(m);
    const old = await m.startNested(from, { agent: "acp", prompt: "hello", title: "Old thread", wakeWhenDone: false });
    await idle(m, old.id);
    await m.mcpHost.call(from, "archive_session", { session_id: old.id });
    const live = await m.startNested(from, { agent: "acp", prompt: "hello", title: "New thread" });
    const wire = await waitFor(async () => {
      const t = lastAssistant((await m.open(from)).items)?.text;
      return t?.includes("Nested sessions now") ? t : undefined;
    });
    expect(wire).toContain(`New thread = ${live.id}`);
    expect(wire).not.toContain(old.id);
  });
});
