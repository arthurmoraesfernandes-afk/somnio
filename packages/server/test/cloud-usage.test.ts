// Cloud sessions' token use (the context meter) and changes (the changes pane), for every vendor's cloud.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SessionSummary, TranscriptItem } from "@somnio/protocol";

import { cloudChanges, CloudChangesCache, editedFiles, remoteFiles } from "../src/cloud-changes.js";
import { eventRecords } from "../src/cloud-events.js";
import type { RemoteChange } from "../src/cloud-setup.js";
import { claudeCloudUsage, codexCloudUsage } from "../src/cloud-usage.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { Reviews } from "../src/reviews.js";
import { SessionManager } from "../src/sessions.js";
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

function setup(agent: Parameters<ReturnType<typeof tempStore>["saveAgent"]>[0]) {
  const store = tempStore();
  store.saveAgent(agent);
  mgr = new SessionManager(store);
  terms = new TerminalManager(() => undefined);
  mgr.terminals = terms;
  return { m: mgr, store };
}

const assistant = (id: string, usage: Record<string, number> | undefined, extra: Record<string, unknown> = {}) => ({
  type: "assistant",
  ...extra,
  message: { id, role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "x" }], ...(usage ? { usage } : {}) },
});

describe("cloud token usage", () => {
  it("reads a Claude cloud conversation's window and totals from its usage fields", () => {
    const records = [
      { type: "user", message: { role: "user", content: "hi" } },
      // Streaming repeats a message's usage on each block: counted once, the last wins.
      assistant("m1", { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 1 }),
      assistant("m1", { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 20 }),
      { type: "assistant", message: { id: "m2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "a".repeat(40) }], usage: { input_tokens: 7, cache_creation_input_tokens: 30, cache_read_input_tokens: 100, output_tokens: 50 } } },
      // A subagent's message fills its own window, not this one, but its tokens count.
      assistant("m3", { input_tokens: 1000, output_tokens: 1000 }, { isSidechain: true }),
      { type: "result", modelUsage: { "claude-opus-5-5": { contextWindow: 1_000_000 } } },
    ];
    const u = claudeCloudUsage(records);
    expect(u.context).toEqual({ used: 7 + 30 + 100 + 50, max: 1_000_000 });
    expect(u.usage).toEqual({ model: "claude-opus-5-5", input: 5 + 7 + 1000, output: 20 + 50 + 1000, thinking: 10, cacheRead: 100, cacheWrite: 130 });
    // Without a result's window, the model's known one.
    expect(claudeCloudUsage(records.slice(0, 4)).context).toEqual({ used: 187, max: 200_000 });
    expect(claudeCloudUsage([{ type: "user", message: { content: "hi" } }])).toEqual({});
  });

  it("keeps a turn result's modelUsage from the events endpoint", () => {
    const recs = eventRecords([{ type: "result", uuid: "r1", subtype: "success", modelUsage: { m: { contextWindow: 5 } } }]);
    expect(recs[0]).toMatchObject({ type: "result", modelUsage: { m: { contextWindow: 5 } } });
  });

  it("folds Codex cloud turns' running totals, and adds a count that started again", () => {
    const a = codexCloudUsage(undefined, { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10, reasoning_output_tokens: 4 }, "gpt-x");
    expect(a).toEqual({ model: "gpt-x", input: 40, output: 10, thinking: 4, cacheRead: 60, cacheWrite: 0 });
    const b = codexCloudUsage(a, { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30 });
    expect(b).toEqual({ model: "gpt-x", input: 100, output: 30, thinking: 0, cacheRead: 200, cacheWrite: 0 });
    // Smaller than what is held: a new process counting from zero.
    expect(codexCloudUsage(b, { input_tokens: 20, output_tokens: 5 })).toEqual({ model: "gpt-x", input: 120, output: 35, thinking: 0, cacheRead: 200, cacheWrite: 0 });
    expect(codexCloudUsage(b, undefined)).toBe(b);
    expect(codexCloudUsage(b, { input_tokens: 0 })).toBe(b);
  });

  it("records a Codex cloud thread's tokens, which the meter's totals use", async () => {
    const { m } = setup({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: {}, enabled: true });
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: "hello", model: "gpt-x", cloud: { env: "env_1" } });
    const usage = await waitFor(async () => (await m.open(s.id)).summary.cloud?.usage);
    expect(usage).toEqual({ model: "gpt-x", input: 1, output: 1, thinking: 0, cacheRead: 0, cacheWrite: 0 });
    const totals = await m.tokenTotals(s.id);
    expect(totals).toMatchObject({ model: "gpt-x", input: 1, output: 1 });
    expect(totals.estimated).toBeUndefined();
  });

  it("feeds a Claude cloud session's reported window to the meter", async () => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cc-"));
    const { m } = setup({ id: "claude", name: "Claude Code", driver: "claude", command: process.execPath, args: [fake], env: { CLAUDE_CONFIG_DIR: conf }, enabled: true });
    m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    const s = await m.create({ agentId: "claude", cwd: process.cwd(), prompt: "USAGE please", cloud: { repo: "octo/repo" } });
    const context = await waitFor(async () => (await m.open(s.id)).summary.context);
    expect(context).toEqual({ used: 3250, max: 200_000 });
    expect((await m.open(s.id)).summary.cloud?.usage).toMatchObject({ model: "claude-fake-1", input: 10, output: 40, cacheRead: 3000, cacheWrite: 200 });
    const meter = await m.context(s.id);
    expect(meter).toMatchObject({ used: 3250, max: 200_000 });
    expect((await m.tokenTotals(s.id)).estimated).toBeUndefined();
  });
});

const remote = (over: Partial<RemoteChange> = {}): RemoteChange => ({
  repo: "octo/repo",
  branch: "feat",
  base: "main",
  head: "abc",
  files: ["src/a.ts", "b.png", "new.ts", "old.ts"],
  diff: "",
  entries: [
    { path: "src/a.ts", status: "modified", add: 3, del: 1, patch: "@@ -1 +1,3 @@\n-a\n+b\n+c\n+d" },
    { path: "b.png", status: "added" },
    { path: "new.ts", orig: "old-name.ts", status: "renamed", add: 0, del: 0 },
    { path: "old.ts", status: "removed", add: 0, del: 9, patch: "@@ -1,9 +0,0 @@" },
  ],
  ...over,
});

describe("cloud changes", () => {
  it("lists a branch read from GitHub as committed files with patches", () => {
    expect(remoteFiles(remote())).toEqual([
      { path: "src/a.ts", index: "M", worktree: ".", add: 3, del: 1, patch: "@@ -1 +1,3 @@\n-a\n+b\n+c\n+d" },
      { path: "b.png", index: "A", worktree: "." },
      { path: "new.ts", orig: "old-name.ts", index: "R", worktree: ".", add: 0, del: 0 },
      { path: "old.ts", index: "D", worktree: ".", add: 0, del: 9, patch: "@@ -1,9 +0,0 @@" },
    ]);
    // A reader without per-file entries still lists the files.
    expect(remoteFiles(remote({ entries: undefined, files: ["x"] }))).toEqual([{ path: "x", index: "M", worktree: "." }]);
  });

  it("names the files a session's edits touched when nothing is pushed yet", () => {
    const tool = (over: Partial<Extract<TranscriptItem, { type: "tool" }>>): TranscriptItem => ({ type: "tool", id: Math.random().toString(36), name: "Edit", title: "", kind: "edit", status: "done", ...over });
    const items: TranscriptItem[] = [
      tool({ input: { file_path: "/home/user/repo/src/a.ts" } }),
      tool({ name: "edit", input: { changes: [{ path: "/workspace/repo/b.ts" }, { path: "c.ts" }] } }),
      tool({ diff: [{ path: "/home/user/repo/src/a.ts", newText: "x" }] }),
      tool({ input: { file_path: "/tmp/scratch.txt" }, status: "error" }),
      tool({ input: { file_path: "/home/user/repo/sub.ts" }, parentToolId: "t1" }),
      tool({ kind: "read", input: { file_path: "/home/user/repo/read.ts" } }),
    ];
    expect(editedFiles(items, "octo/repo").map((f) => f.path)).toEqual(["b.ts", "c.ts", "src/a.ts"]);
    expect(cloudChanges({ repo: "octo/repo", branch: "feat" }, null, items)).toMatchObject({ from: "events", repo: "octo/repo", branch: "feat", files: [{ path: "b.ts" }, { path: "c.ts" }, { path: "src/a.ts" }] });
    // An empty branch on GitHub says nothing of edits not pushed yet.
    expect(cloudChanges({ repo: "octo/repo", branch: "feat" }, remote({ files: [], entries: [] }), items).from).toBe("events");
    expect(cloudChanges({ repo: "octo/repo", branch: "feat" }, remote({ files: [], entries: [] }), [])).toMatchObject({ from: "github", files: [] });
    expect(cloudChanges({ repo: "octo/repo" }, remote(), items)).toMatchObject({ from: "github", branch: "feat", base: "main", head: "abc" });
  });

  it("reuses a read for a while, failed ones too, and shares one in flight", async () => {
    const cache = new CloudChangesCache(1000);
    let reads = 0;
    const read = async () => {
      reads++;
      return remote();
    };
    const [a, b] = await Promise.all([cache.get("octo/repo", { branch: "feat" }, read), cache.get("octo/repo", { branch: "feat" }, read)]);
    expect(a).toBe(b);
    expect(reads).toBe(1);
    await cache.get("octo/repo", { branch: "other" }, read);
    expect(reads).toBe(2);
    let fails = 0;
    const fail = async (): Promise<RemoteChange> => {
      fails++;
      throw new Error("Not Found");
    };
    expect(await cache.get("octo/repo", { branch: "gone" }, fail)).toBeNull();
    expect(await cache.get("octo/repo", { branch: "gone" }, fail)).toBeNull();
    expect(fails).toBe(1);
    const quick = new CloudChangesCache(0);
    await quick.get("octo/repo", { branch: "feat" }, read);
    await quick.get("octo/repo", { branch: "feat" }, read);
    expect(reads).toBe(4);
  });

  it("serves a cloud session's pushed branch to the changes pane, the same for every vendor", async () => {
    const { m, store } = setup({ id: "cx", name: "Codex", driver: "codex", command: process.execPath, args: [fake], env: {}, enabled: true });
    m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    const reviews = new Reviews(m, store);
    const asked: string[] = [];
    reviews.remoteChange = async (repo, ref) => {
      asked.push(`${repo}@${ref.branch ?? ""}#${ref.pr ?? ""}`);
      return remote({ pr: ref.pr });
    };
    const local = await m.create({ agentId: "cx", cwd: process.cwd() });
    expect(await reviews.cloudChanges(local.id)).toBeNull();
    const s = await m.create({ agentId: "cx", cwd: process.cwd(), cloud: { repo: "octo/repo" } });
    // Nothing pushed yet: no GitHub read, and no edits to name.
    expect(await reviews.cloudChanges(s.id)).toEqual({ from: "events", repo: "octo/repo", files: [] });
    expect(asked).toEqual([]);
    const rec = m as unknown as { sessions: Map<string, unknown>; patch: (s: unknown, p: Partial<SessionSummary>) => void };
    rec.patch(rec.sessions.get(s.id), { cloud: { repo: "octo/repo", branch: "feat", pr: 7 } });
    const ch = await reviews.cloudChanges(s.id);
    expect(ch).toMatchObject({ from: "github", repo: "octo/repo", branch: "feat", base: "main", pr: 7 });
    expect(ch!.files.map((f) => `${f.index} ${f.path}`)).toEqual(["M src/a.ts", "A b.png", "R new.ts", "D old.ts"]);
    // The pane polls: a read is reused.
    await reviews.cloudChanges(s.id);
    expect(asked).toEqual(["octo/repo@feat#7"]);
  });
});
