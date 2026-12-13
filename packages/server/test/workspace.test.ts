// Workspace repositories (a repository that references the code repository as a git submodule) and
// moving sessions to one: sessions.migrate, Team memory folders, the workspace note for cloud sessions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { workspaceNote, workspaceRepos } from "../src/cloud-setup.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { claudeProjectName, copyClaudeHistory, copyMemory } from "../src/migrate.js";
import { SessionManager } from "../src/sessions.js";
import { TeamStore } from "../src/teams.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fakeAcp = path.join(fixtures, "fake-acp.mjs");
const fakeCloud = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `somnio-${name}-`));
const idle = (m: SessionManager, id: string) => waitFor(async () => (await m.open(id)).summary.status === "idle");
const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;

function setup() {
  const store = tempStore();
  const claudeHistory = tmp("claude-history");
  // ACP fakes standing in for CLIs whose history Somnio reads in Claude's and Codex's formats, and one it can't carry.
  store.saveAgent({ id: "cl", name: "Cl", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true, historyFormat: "claude", historyDir: claudeHistory });
  store.saveAgent({ id: "cx", name: "Cx", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true, historyFormat: "codex", historyDir: tmp("codex-history") });
  store.saveAgent({ id: "other", name: "Other", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true });
  store.saveSettings({ scanHistory: false, systemPrompt: "native" });
  store.flush();
  const m = (mgr = new SessionManager(store));
  m.teams = new TeamStore(store.dataDir);
  return { m, store, claudeHistory };
}

/** A session that ran a turn, so it has its CLI's conversation id. */
async function ran(m: SessionManager, params: Parameters<SessionManager["create"]>[0]) {
  const s = await m.create({ ...params, prompt: "hello" });
  await waitFor(async () => (await m.open(s.id)).summary.nativeId);
  await idle(m, s.id);
  return (await m.open(s.id)).summary;
}

describe("sessions.migrate", () => {
  it("moves a Team's sessions to the workspace with their history, nesting and Team links", async () => {
    const { m, claudeHistory } = setup();
    const oldDir = tmp("old");
    const workspace = tmp("workspace");
    fs.mkdirSync(path.join(oldDir, "sub"));
    fs.mkdirSync(path.join(workspace, "sub"));
    const lead = await ran(m, { agentId: "cl", cwd: oldDir, team: true, title: "Lead" });
    const thread = await ran(m, { agentId: "cx", cwd: path.join(oldDir, "sub"), nestedUnder: lead.id, title: "Thread" });
    const stays = await ran(m, { agentId: "other", cwd: oldDir, nestedUnder: lead.id, title: "Other" });
    const elsewhere = await ran(m, { agentId: "cl", cwd: tmp("elsewhere"), nestedUnder: thread.id, title: "Elsewhere" });
    // Claude keeps the lead's transcript (and its subagents beside it) in the old folder's project.
    const proj = path.join(claudeHistory, claudeProjectName(oldDir));
    fs.mkdirSync(path.join(proj, lead.nativeId!, "subagents"), { recursive: true });
    fs.writeFileSync(path.join(proj, `${lead.nativeId}.jsonl`), '{"type":"user"}\n');
    fs.writeFileSync(path.join(proj, lead.nativeId!, "subagents", "agent-1.jsonl"), "{}\n");
    m.teams!.write(lead.id, "memory", "MEMORY.md", "# Team\n- state.md\n");
    m.teams!.write(lead.id, "memory", "state.md", "open PRs");
    m.teams!.update(lead.id, { repos: ["octo/code"] });
    const memDir = path.join(workspace, "team");
    fs.mkdirSync(memDir);
    fs.writeFileSync(path.join(memDir, "state.md"), "the workspace's own state");

    // A dry run says what would happen and changes nothing.
    const plan = await m.migrate({ id: lead.id, cwd: workspace, repo: "octo/workspace", memoryDir: memDir, dryRun: true });
    expect(plan.applied).toBe(false);
    const byId = Object.fromEntries(plan.sessions.map((x) => [x.id, x]));
    expect(byId[lead.id]).toMatchObject({ history: "copied", to: workspace });
    expect(byId[thread.id]).toMatchObject({ history: "resumes", to: path.join(workspace, "sub") });
    expect(byId[stays.id]).toMatchObject({ history: "stays" });
    expect(byId[stays.id]!.reason).toMatch(/keeps conversations by folder/);
    expect(byId[elsewhere.id]).toMatchObject({ history: "stays", reason: "It works in another folder" });
    expect(plan.memory).toMatchObject({ copied: ["MEMORY.md"], skipped: ["state.md"] });
    expect(plan.repos).toMatchObject({ from: ["octo/code"], to: ["octo/workspace", "octo/code"] });
    expect((await m.open(lead.id)).summary.cwd).toBe(oldDir);
    expect(fs.existsSync(path.join(memDir, "MEMORY.md"))).toBe(false);
    expect(m.teams!.get(lead.id).memoryDir).toBeUndefined();

    const done = await m.migrate({ id: lead.id, cwd: workspace, repo: "octo/workspace", memoryDir: memDir });
    expect(done.applied).toBe(true);
    const leadNow = (await m.open(lead.id)).summary;
    expect(leadNow).toMatchObject({ cwd: workspace, team: lead.id, nativeId: lead.nativeId });
    expect((await m.open(thread.id)).summary).toMatchObject({ cwd: path.join(workspace, "sub"), nestedUnder: lead.id, team: lead.id });
    expect((await m.open(stays.id)).summary.cwd).toBe(oldDir);
    expect((await m.open(elsewhere.id)).summary).toMatchObject({ nestedUnder: thread.id });
    // The transcript is copied to the new folder's project; the old one stays.
    const newProj = path.join(claudeHistory, claudeProjectName(workspace));
    expect(fs.readFileSync(path.join(newProj, `${lead.nativeId}.jsonl`), "utf8")).toContain("user");
    expect(fs.existsSync(path.join(newProj, lead.nativeId!, "subagents", "agent-1.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(proj, `${lead.nativeId}.jsonl`))).toBe(true);
    // Team memory now lives in the workspace; a file it already had is never overwritten.
    expect(m.teams!.get(lead.id).memoryDir).toBe(memDir);
    expect(m.teams!.dirs(lead.id).memory).toBe(memDir);
    expect(m.teams!.read(lead.id, "memory", "MEMORY.md").text).toContain("state.md");
    expect(fs.readFileSync(path.join(memDir, "state.md"), "utf8")).toBe("the workspace's own state");
    expect(m.teams!.get(lead.id).repos).toEqual(["octo/workspace", "octo/code"]);
    // The moved lead takes its next message in the new folder.
    await m.send(lead.id, "again");
    await idle(m, lead.id);
    expect(lastAssistant((await m.open(lead.id)).items)).toBeTruthy();
  });

  it("leaves a working session where it is and refuses bad targets", async () => {
    const { m } = setup();
    const oldDir = tmp("old");
    const s = await m.create({ agentId: "cl", cwd: oldDir });
    await idle(m, s.id);
    const plain = await ran(m, { agentId: "other", cwd: oldDir });
    await expect(m.migrate({ id: s.id, cwd: path.join(oldDir, "missing") })).rejects.toThrow(/Not a folder/);
    await expect(m.migrate({ id: s.id, repo: "not a repo" })).rejects.toThrow(/owner\/name/);
    await expect(m.migrate({ id: plain.id, memoryDir: tmp("mem") })).rejects.toThrow(/Team/);
    // A group moves together: while one of its sessions works, nothing moves.
    const kid = await m.create({ agentId: "other", cwd: oldDir, nestedUnder: s.id });
    await idle(m, kid.id);
    await m.send(kid.id, "/hang");
    await waitFor(async () => (await m.open(kid.id)).summary.status === "running");
    const blocked = tmp("blocked");
    expect((await m.migrate({ id: s.id, cwd: blocked, dryRun: true })).sessions.find((x) => x.id === kid.id)?.reason).toMatch(/working/);
    await expect(m.migrate({ id: s.id, cwd: blocked })).rejects.toThrow(/is working/);
    // Nothing else happened either: no Team memory was copied.
    const lead = await m.create({ agentId: "other", cwd: oldDir, team: true });
    await idle(m, lead.id);
    m.teams!.write(lead.id, "memory", "notes.md", "n");
    const busyKid = await m.create({ agentId: "other", cwd: oldDir, nestedUnder: lead.id });
    await idle(m, busyKid.id);
    await m.send(busyKid.id, "/hang");
    await waitFor(async () => (await m.open(busyKid.id)).summary.status === "running");
    const mem = path.join(tmp("ws"), "team");
    await expect(m.migrate({ id: lead.id, cwd: blocked, memoryDir: mem })).rejects.toThrow(/is working/);
    expect(fs.existsSync(mem)).toBe(false);
    expect(m.teams!.get(lead.id).memoryDir).toBeUndefined();
    await m.close(busyKid.id);
    expect((await m.open(s.id)).summary.cwd).toBe(oldDir);
    await m.close(kid.id);
    // A session with no conversation yet just moves.
    const to = tmp("new");
    const r = await m.migrate({ id: s.id, cwd: to });
    expect(r.sessions[0]).toMatchObject({ history: "none", to });
    expect((await m.open(s.id)).summary.cwd).toBe(to);
  });
});

describe("Team memory folder", () => {
  it("keeps memory in the folder the Team names, and only absolute ones", () => {
    const dataDir = tmp("teams");
    const teams = new TeamStore(dataDir);
    teams.create("s_lead1");
    expect(teams.dirs("s_lead1").memory).toBe(path.join(dataDir, "teams", "s_lead1", "memory"));
    teams.update("s_lead1", { memoryDir: "relative/team" });
    expect(teams.get("s_lead1").memoryDir).toBeUndefined();
    const dir = path.join(tmp("ws"), "team");
    teams.update("s_lead1", { memoryDir: dir });
    teams.write("s_lead1", "memory", "notes.md", "kept in the workspace");
    expect(fs.readFileSync(path.join(dir, "notes.md"), "utf8")).toBe("kept in the workspace");
    expect(teams.view("s_lead1").memory.map((f) => f.path)).toContain("notes.md");
    // An edit from the folder memory has left is refused; one from the current folder goes through.
    expect(() => teams.sameDir("s_lead1", "memory", path.join(dataDir, "teams", "s_lead1", "memory"))).toThrow(/moved to/);
    expect(() => teams.sameDir("s_lead1", "memory", dir)).not.toThrow();
    expect(() => teams.sameDir("s_lead1", "memory", undefined)).not.toThrow();
  });

  it("copies memory without overwriting", () => {
    const from = tmp("from");
    const to = tmp("to");
    fs.mkdirSync(path.join(from, "deep"));
    fs.writeFileSync(path.join(from, "a.md"), "a");
    fs.writeFileSync(path.join(from, "same.md"), "same");
    fs.writeFileSync(path.join(from, "deep", "b.md"), "b");
    fs.writeFileSync(path.join(to, "same.md"), "same");
    fs.writeFileSync(path.join(to, "a.md"), "theirs");
    expect(copyMemory(from, to, false)).toEqual({ copied: ["deep/b.md", "same.md"], skipped: ["a.md"] });
    expect(fs.readFileSync(path.join(to, "a.md"), "utf8")).toBe("theirs");
    expect(fs.readFileSync(path.join(to, "deep", "b.md"), "utf8")).toBe("b");
  });

  it("never copies memory through a linked folder", () => {
    const from = tmp("from");
    const to = tmp("to");
    const outside = tmp("outside");
    fs.mkdirSync(path.join(from, "notes"));
    fs.writeFileSync(path.join(from, "notes", "state.md"), "mine");
    fs.writeFileSync(path.join(from, "top.md"), "top");
    try {
      fs.symlinkSync(outside, path.join(to, "notes"), "junction");
    } catch {
      return; // No links here (Windows without the right): nothing to check.
    }
    expect(copyMemory(from, to, false)).toEqual({ copied: ["top.md"], skipped: ["notes/state.md"] });
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe("Claude history copies", () => {
  it("resumes the newest transcript after a move there and back, keeping the older copy aside", () => {
    const root = tmp("projects");
    const a = tmp("a");
    const b = tmp("b");
    const id = "5f0c4a1e-1111-2222-3333-444455556666";
    const at = (dir: string) => path.join(root, claudeProjectName(dir), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(at(a)), { recursive: true });
    fs.writeFileSync(at(a), "turn 1\n");
    expect(copyClaudeHistory([root], root, id, a, b)).toBe(at(b));
    // A turn in B, then back to A: A gets B's transcript, and A's stale one is set aside.
    fs.appendFileSync(at(b), "turn 2\n");
    expect(copyClaudeHistory([root], root, id, b, a, at(a))).toBe(at(a));
    expect(fs.readFileSync(at(a), "utf8")).toBe("turn 1\nturn 2\n");
    const aside = fs.readdirSync(path.dirname(at(a))).filter((f) => f.includes("before-migrate"));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(at(a)), aside[0]!), "utf8")).toBe("turn 1\n");
  });
});

describe("workspace repositories", () => {
  it("reads the GitHub repositories a workspace references", () => {
    const dir = tmp("ws");
    fs.writeFileSync(
      path.join(dir, ".gitmodules"),
      '[submodule "code"]\n\tpath = code\n\turl = https://github.com/octo/code\n[submodule "lib"]\n\tpath = vendor/lib\n\turl = git@github.com:octo/lib.git\n[submodule "elsewhere"]\n\tpath = x\n\turl = https://gitlab.com/a/b\n'
    );
    expect(workspaceRepos(dir)).toEqual([
      { path: "code", repo: "octo/code" },
      { path: "vendor/lib", repo: "octo/lib" },
    ]);
    expect(workspaceRepos(tmp("plain"))).toEqual([]);
    expect(workspaceNote(workspaceRepos(dir))).toContain("octo/code at code/");
  });

  it("tells a cloud session started on a workspace which repositories it references", async () => {
    const store = tempStore();
    store.saveAgent({ id: "lead", name: "Lead", driver: "acp", command: process.execPath, args: [fakeAcp], env: {}, enabled: true });
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCloud], env: {}, enabled: true });
    const m = (mgr = new SessionManager(store));
    m.cloudClone = async () => {
      const dir = tmp("clone");
      fs.writeFileSync(path.join(dir, ".gitmodules"), '[submodule "code"]\n\tpath = code\n\turl = https://github.com/octo/code\n');
      return dir;
    };
    const p = await m.create({ agentId: "lead", cwd: process.cwd() });
    await idle(m, p.id);
    const child = await m.startNested(p.id, { agent: "codex", prompt: "hello", cloud: true, repo: "octo/workspace", wakeWhenDone: false });
    const reply = await waitFor(async () => lastAssistant((await m.open(child.id)).items)?.text);
    expect(reply).toContain("octo/code at code/");
    const user = (await m.open(child.id)).items.find((i) => i.type === "user") as { text: string };
    expect(user.text).not.toContain("somnio-note");
  });
});
