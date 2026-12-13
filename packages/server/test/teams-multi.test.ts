import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { teamPrTargets, type GitPullRequest, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { checkoutRootSync, gitRootSync } from "../src/project-context.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { cleanConfig, TeamStore, teamBrief } from "../src/teams.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const prs = new Map<string, GitPullRequest | null>();

async function setup() {
  prs.clear();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-teams-"));
  const store = new Store(dataDir);
  store.saveSettings({ scanHistory: false, systemPrompt: "native" });
  store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.saveAgent({ id: "beta", name: "Beta", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.flush();
  server = await startServer({ dataDir, port: 0, prLookup: async (t) => ({ pr: prs.get("cwd" in t ? t.cwd : `${t.repo}#${t.branch}`) ?? null }) });
  return { m: server.manager, dataDir };
}

/** A folder that looks like a git checkout, with a subfolder and a linked worktree elsewhere. */
function fakeRepo() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-repo-")));
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, ".git", "worktrees", "feat"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  const tree = path.join(base, "trees", "feat");
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "feat")}\n`);
  const other = path.join(base, "other");
  fs.mkdirSync(path.join(other, ".git"), { recursive: true });
  return { repo, sub: path.join(repo, "src"), tree, other };
}

const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;

describe("Several Teams in one repository", () => {
  it("keeps each Team's memory, threads, prompts and settings apart", async () => {
    const { m } = await setup();
    const { repo, sub } = fakeRepo();
    const a = await m.create({ agentId: "alpha", cwd: repo, team: true, title: "Payments" });
    const b = await m.create({ agentId: "beta", cwd: sub, team: true, title: "Docs" });
    expect(a.team).toBe(a.id);
    expect(b.team).toBe(b.id);
    m.teams!.update(a.id, { name: "Payments team", instructions: "A rules.", threads: { agentId: "beta" }, env: { WHO: "a" }, prompts: { thread: 'Thread of {{name}}: A brief.' } });
    m.teams!.update(b.id, { instructions: "B rules.", threads: { agentId: "alpha" }, env: { WHO: "b" } });

    // Threads of each Team nest under their own lead, with that Team's defaults and brief.
    const ta = JSON.parse(await m.mcpHost.call(a.id, "start_session", { prompt: "pay", title: "Pay" }));
    const tb = JSON.parse(await m.mcpHost.call(b.id, "start_session", { prompt: "doc", title: "Doc" }));
    const ca = await waitFor(async () => {
      const o = await m.open(ta.session_id);
      return lastAssistant(o.items) ? o : undefined;
    });
    const cb = await waitFor(async () => {
      const o = await m.open(tb.session_id);
      return lastAssistant(o.items) ? o : undefined;
    });
    expect(ca.summary).toMatchObject({ team: a.id, nestedUnder: a.id, agentId: "beta" });
    expect(cb.summary).toMatchObject({ team: b.id, nestedUnder: b.id, agentId: "alpha" });
    expect(lastAssistant(ca.items)!.text).toContain("Thread of Payments team: A brief.");
    expect(lastAssistant(ca.items)!.text).toContain("A rules.");
    expect(lastAssistant(ca.items)!.text).not.toContain("B rules.");
    // B has no prompts of its own: it follows Harness (the defaults here).
    expect(lastAssistant(cb.items)!.text).toContain('You are a thread of the Team "Docs"');
    expect(lastAssistant(cb.items)!.text).not.toContain("A brief.");
    expect(lastAssistant(cb.items)!.text).toContain("B rules.");

    // A nested session of a thread stays in its own Team.
    const grand = await m.startNested(ta.session_id, { agent: "alpha", prompt: "g" });
    expect(grand.team).toBe(a.id);

    expect(m.teamThreads(a.id).map((t) => t.id).sort()).toEqual([ta.session_id, grand.id].sort());
    expect(m.teamThreads(b.id).map((t) => t.id)).toEqual([tb.session_id]);
    expect(JSON.parse(await m.mcpHost.call(b.id, "team_info", {})).threads.map((t: any) => t.id)).toEqual([tb.session_id]);

    // Memory written by A's thread is A's alone.
    await m.mcpHost.call(ta.session_id, "team_memory_write", { path: "secrets.md", content: "A only." });
    await m.mcpHost.call(tb.session_id, "team_output_write", { path: "out.md", content: "B out" });
    expect(m.teams!.read(a.id, "memory", "secrets.md").text).toBe("A only.");
    expect(() => m.teams!.read(b.id, "memory", "secrets.md")).toThrow();
    expect(await m.mcpHost.call(tb.session_id, "team_memory_read", { path: "secrets.md" })).toMatch(/holds: MEMORY\.md/);
    expect(m.teams!.view(a.id).outputs).toEqual([]);
    expect(m.teams!.view(b.id).outputs.map((f) => f.path)).toEqual(["out.md"]);
    expect(m.teams!.get(b.id).prompts).toBeUndefined();
    expect(m.teams!.get(a.id).env).toEqual({ WHO: "a" });

    // A lead changes only its own Team.
    await m.mcpHost.call(b.id, "team_update", { name: "Docs team" });
    expect(m.teams!.get(a.id).name).toBe("Payments team");
    expect(m.teams!.get(b.id).name).toBe("Docs team");
    await expect(m.mcpHost.call(a.id, "team_resolve_thread", { session_id: tb.session_id })).rejects.toThrow(/not a thread of this Team/);

    // Both run at once in the repository, and are listed for it from any of its folders.
    const ids = (l: { id: string }[]) => l.map((t) => t.id).sort();
    expect(ids(m.teamList({ cwd: repo }))).toEqual([a.id, b.id].sort());
    expect(ids(m.teamList({ cwd: sub }))).toEqual([a.id, b.id].sort());
    const listed = m.teamList({ cwd: repo }).find((t) => t.id === a.id)!;
    expect(listed).toMatchObject({ name: "Payments team", leadTitle: "Payments", agentId: "alpha", root: repo, threads: 2 });
  });

  it("lists the Teams of a repository by folder, worktree or GitHub repository", async () => {
    const { m } = await setup();
    const { repo, tree, other } = fakeRepo();
    expect(gitRootSync(tree)).toBe(repo);
    const a = await m.create({ agentId: "alpha", cwd: repo, team: true });
    const w = await m.create({ agentId: "alpha", cwd: tree, team: true });
    const o = await m.create({ agentId: "alpha", cwd: other, team: true });
    const plain = await m.create({ agentId: "alpha", cwd: repo });
    m.teams!.update(o.id, { repos: ["acme/app"] });
    const ids = (l: { id: string }[]) => l.map((t) => t.id).sort();
    expect(ids(m.teamList({ cwd: repo }))).toEqual([a.id, w.id].sort());
    expect(ids(m.teamList({ cwd: tree }))).toEqual([a.id, w.id].sort());
    expect(ids(m.teamList({ repo: "Acme/App" }))).toEqual([o.id]);
    expect(ids(m.teamList({ cwd: repo, repo: "acme/app" }))).toEqual([a.id, w.id, o.id].sort());
    expect(ids(m.teamList())).toEqual([a.id, w.id, o.id].sort());
    expect(ids(m.teamList())).not.toContain(plain.id);
  });

  it("does not give one Team's thread a pull request from a checkout another Team's thread shares", async () => {
    const { m } = await setup();
    const { repo } = fakeRepo();
    const a = await m.create({ agentId: "alpha", cwd: repo, team: true });
    const b = await m.create({ agentId: "alpha", cwd: repo, team: true });
    const ta = await m.startTeamThread(a.id, { prompt: "x", agentId: "beta" });
    const tb = await m.startTeamThread(b.id, { prompt: "y", agentId: "beta" });
    expect(ta.cwd).toBe(tb.cwd);
    prs.set(ta.cwd, { number: 9, title: "B's", url: "https://github.com/o/r/pull/9", state: "open", checks: [], summary: "pass", createdAt: Date.now() + 1000 });
    expect(await m.teamPrs(a.id)).toEqual({});
    expect(await m.teamPrs(b.id)).toEqual({});
    // On its own in the checkout, a thread owns the pull request opened after it started.
    await m.mcpHost.call(b.id, "team_resolve_thread", { session_id: tb.id });
    expect(Object.keys(await m.teamPrs(a.id))).toEqual([ta.id]);
  });
});

describe("Several Teams in one repository: checkouts and edits", () => {
  it("treats folders of one checkout as one, keeps worktrees apart, and sees through links", async () => {
    const { m } = await setup();
    const { repo, sub, tree } = fakeRepo();
    const a = await m.create({ agentId: "alpha", cwd: repo, team: true });
    const b = await m.create({ agentId: "alpha", cwd: repo, team: true });
    const ta = await m.create({ agentId: "beta", cwd: repo, nestedUnder: a.id });
    const tb = await m.create({ agentId: "beta", cwd: sub, nestedUnder: b.id });
    // The checkout's root answers for both folders: neither Team claims its pull request.
    prs.set(repo, { number: 3, title: "x", url: "https://github.com/o/r/pull/3", state: "open", checks: [], summary: "pass", createdAt: Date.now() + 1000 });
    prs.set(sub, prs.get(repo)!);
    expect(await m.teamPrs(a.id)).toEqual({});
    expect(await m.teamPrs(b.id)).toEqual({});
    // A linked worktree is its own checkout: B's thread there doesn't share A's.
    await m.mcpHost.call(b.id, "team_resolve_thread", { session_id: tb.id });
    const tw = await m.create({ agentId: "beta", cwd: tree, nestedUnder: b.id });
    expect(checkoutRootSync(tree)).toBe(tree);
    expect(Object.keys(await m.teamPrs(a.id))).toEqual([ta.id]);
    expect(tw.team).toBe(b.id);

    // A link to the repository is the same repository.
    const link = path.join(path.dirname(repo), "alias");
    try {
      fs.symlinkSync(repo, link, "junction");
    } catch {
      return; // links not allowed here
    }
    expect(gitRootSync(link)).toBe(repo);
    expect(gitRootSync(path.join(link, "src"))).toBe(repo);
    const c = await m.create({ agentId: "alpha", cwd: link, team: true });
    expect(m.teamList({ cwd: repo }).map((t) => t.id)).toContain(c.id);
    expect(m.teamList({ cwd: link }).map((t) => t.id).sort()).toEqual(m.teamList({ cwd: repo }).map((t) => t.id).sort());
  });

  it("merges edits of different prompts, so neither undoes the other", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-teams-edit-"));
    const store = new TeamStore(dataDir);
    store.create("s_edit1");
    // Two windows, each saving the prompt it edits.
    store.update("s_edit1", { prompts: { lead: "Lead A" } });
    store.update("s_edit1", { prompts: { thread: "Thread B" } });
    expect(store.get("s_edit1").prompts).toEqual({ lead: "Lead A", thread: "Thread B" });
    store.update("s_edit1", { prompts: { lead: null } });
    expect(store.get("s_edit1").prompts).toEqual({ thread: "Thread B" });
    // Other changes leave the prompts alone.
    store.update("s_edit1", { name: "N" });
    expect(new TeamStore(dataDir).get("s_edit1").prompts).toEqual({ thread: "Thread B" });
  });
});

describe("Team data across versions", () => {
  it("loads a Team saved before Teams had their own prompts, without losing anything", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-teams-old-"));
    const id = "s_oldteam1";
    const dir = path.join(dataDir, "teams", id);
    fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
    fs.mkdirSync(path.join(dir, "outputs"), { recursive: true });
    const old = { id, name: "Old", instructions: "Keep it.", context: ["/a"], threads: { agentId: "codex", model: "m", mode: "auto" }, env: { K: "v" }, repos: ["o/r"], cloudEnv: "env", createdAt: 1, updatedAt: 2 };
    fs.writeFileSync(path.join(dir, "team.json"), JSON.stringify(old));
    fs.writeFileSync(path.join(dir, "memory", "MEMORY.md"), "# Old\n- rules.md\n");
    fs.writeFileSync(path.join(dir, "memory", "rules.md"), "Rule one.");
    const store = new TeamStore(dataDir);
    expect(store.get(id)).toEqual(old);
    const next = store.update(id, { prompts: { lead: "Lead {{name}}" } });
    expect(next).toEqual({ ...old, prompts: { lead: "Lead {{name}}" }, updatedAt: next.updatedAt });
    expect(store.read(id, "memory", "rules.md").text).toBe("Rule one.");
    expect(new TeamStore(dataDir).get(id).prompts).toEqual({ lead: "Lead {{name}}" });
    // An empty map or empty texts go back to following Harness.
    expect(store.update(id, { prompts: { lead: "  " } }).prompts).toBeUndefined();
  });

  it("cleans a Team's own prompts and puts them over Harness's", () => {
    const c = cleanConfig({ prompts: { lead: "L\r\nx", thread: 5, bogus: "y", shared: "" } }, "s_x1");
    expect(c.prompts).toEqual({ lead: "L\nx" });
    const brief = teamBrief({
      config: cleanConfig({ name: "N", prompts: { lead: "Own lead of {{name}}" } }, "s_x1"),
      session: { id: "s_x1", agentId: "alpha", title: "t", cwd: "/", origin: "somnio", kind: "top", createdAt: 0, updatedAt: 0, status: "idle", live: false, team: "s_x1" },
      dirs: { memory: "/m", outputs: "/o" },
      index: "",
      tool: (n) => n,
      prompts: { lead: "Harness lead", thread: "Harness thread", shared: "Harness shared", relay: "" },
    });
    expect(brief).toContain("Own lead of N");
    expect(brief).toContain("Harness shared");
    expect(brief).not.toContain("Harness lead");
  });

  it("treats another Team's open thread in the same checkout as sharing it", () => {
    const t = (id: string, p: Partial<SessionSummary>): SessionSummary => ({ id, agentId: "a", title: id, cwd: "/repo", origin: "somnio", kind: "top", createdAt: 5, updatedAt: 5, status: "idle", live: false, ...p });
    expect(teamPrTargets([t("a", {})])).toEqual({ a: { cwd: "/repo", since: 5 } });
    expect(teamPrTargets([t("a", {})], [t("b", {})])).toEqual({});
    expect(teamPrTargets([t("a", {})], [t("b", { archived: true })])).toEqual({ a: { cwd: "/repo", since: 5 } });
    expect(teamPrTargets([t("a", {})], [t("a", {})])).toEqual({ a: { cwd: "/repo", since: 5 } });
  });
});
