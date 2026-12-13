import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, SessionSummary } from "@somnio/protocol";

import { CLONE_FLAGS, cloudCheckout, cloudWorkNote, isCloudCheckout, sweepCloudCheckouts, type RemoteChange } from "../src/cloud-setup.js";
import { cloudPolling, pushedIn } from "../src/drivers/cloud.js";
import { diskLimits, diskProbe, freeBytes, guardFreeSpace, within } from "../src/disk.js";
import { gitPipeGrace } from "../src/git.js";
import { setGhToken } from "../src/pr.js";
import { remoteToChange, Reviews, saysNoChanges } from "../src/reviews.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

cloudPolling.scale = 0.01;
const realFree = diskProbe.free;

let mgr: SessionManager | undefined;
afterEach(async () => {
  diskProbe.free = realFree;
  await mgr?.shutdown();
  mgr = undefined;
});

const acp = (id: string, env: Record<string, string> = {}): AgentProfile => ({ id, name: id, driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env, enabled: true });
const cloudCodex = (id = "cx"): AgentProfile => ({ id, name: "Cx", driver: "codex", command: process.execPath, args: [path.join(fixtures, "fake-cloud.mjs")], env: {}, enabled: true });

function setup(agents: AgentProfile[], disk?: Record<string, unknown>) {
  const store = tempStore();
  // No Claude Code agent: an ACP agent has no cloud route (relay seats run on Claude Code).
  for (const a of store.agents()) if (a.driver === "claude") store.saveAgent({ ...a, enabled: false });
  for (const a of agents) store.saveAgent(a);
  if (disk) store.saveSettings({ disk });
  mgr = new SessionManager(store);
  return { m: mgr, store };
}

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-disk-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  g("add", ".");
  g("commit", "-qm", "init");
  return dir;
}

describe("disk limits", () => {
  it("defaults, clamps and reads free space", async () => {
    expect(diskLimits(undefined)).toEqual({ localSeats: false, maxLocalSeats: 3, maxWorktrees: 6, minFreeBytes: 10 * 1024 ** 3 });
    expect(diskLimits({ localSeats: true, maxLocalSeats: 0, maxWorktrees: 2.7, minFreeGb: 0 })).toEqual({ localSeats: true, maxLocalSeats: 1, maxWorktrees: 2, minFreeBytes: 0 });
    expect(diskLimits({ minFreeGb: -4 }).minFreeBytes).toBe(0);
    // A folder that does not exist yet is measured on its nearest existing parent.
    expect(await freeBytes(path.join(os.tmpdir(), "somnio-nope", "deeper"))).toBeGreaterThan(0);
    diskProbe.free = async () => 1024 ** 3;
    await expect(guardFreeSpace(os.tmpdir(), diskLimits({ minFreeGb: 5 }), "a checkout")).rejects.toThrow(/Not enough disk space for a checkout: 1 GB free, Somnio keeps at least 5 GB/);
    await expect(guardFreeSpace(os.tmpdir(), diskLimits({ minFreeGb: 0 }), "a checkout")).resolves.toBeUndefined();
  });
});

describe("paths and pushes", () => {
  it("tell a folder inside from one beside it", () => {
    const root = path.join(os.tmpdir(), "co");
    expect(within(root, root)).toBe(true);
    expect(within(root, path.join(root, "..cache"))).toBe(true);
    expect(within(root, path.join(root, "a", "b"))).toBe(true);
    expect(within(root, path.join(root, "..", "co2"))).toBe(false);
    expect(within(root, `${root}2`)).toBe(false);
  });

  it("find the PR and branch a cloud output names", () => {
    expect(pushedIn('{"text":"Opened https://github.com/octo/repo/pull/12"}', "octo/repo")).toEqual({ pr: 12, branch: undefined });
    expect(pushedIn('{"head_branch":"codex/fix-it","url":"https://github.com/other/repo/pull/9"}', "octo/repo")).toEqual({ pr: undefined, branch: "codex/fix-it" });
    // A PR cited as context is not the session's.
    expect(pushedIn("See https://github.com/octo/repo/pull/5 for background", "octo/repo").pr).toBeUndefined();
    expect(pushedIn('{"pr_url":"https://github.com/octo/repo/pull/8"}', "octo/repo").pr).toBe(8);
    // Branches in prose, push commands, git's push report and escaped JSON.
    expect(pushedIn("I pushed the fix to branch `codex/disk`.", "octo/repo").branch).toBe("codex/disk");
    expect(pushedIn("$ git push -u origin HEAD:feat/x", "octo/repo").branch).toBe("feat/x");
    expect(pushedIn(" * [new branch]      work -> work\n", "octo/repo").branch).toBe("work");
    expect(pushedIn('{"output":"{\\"branch\\": \\"nested/b\\"}"}', "octo/repo").branch).toBe("nested/b");
    expect(pushedIn("git push origin HEAD", "octo/repo").branch).toBeUndefined();
    // A refspec pushes to its destination; "open the existing PR" names a PR the session did not make.
    expect(pushedIn("git push origin local:remote-b", "octo/repo").branch).toBe("remote-b");
    expect(pushedIn("I'll open the existing PR at https://github.com/octo/repo/pull/3", "octo/repo").pr).toBeUndefined();
    // A pull request opened through the REST API (cloud sessions can't run gh pr create), as Claude Code's records hold it.
    // Claude Code's key order: the message first, then the record's metadata and its type.
    const meta = { requestId: "req_x", wireToolInputs: { note: "m".repeat(3000) }, uuid: "u1", timestamp: "2026-12-13T00:00:00Z" };
    const viaApi = JSON.stringify([
      { parentUuid: null, isSidechain: false, message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: 'gh api repos/octo/repo/pulls -f title="Fix it" -f head=claude/fix-x -f base=main -F draft=true --jq \'.number,.html_url\'' } }] }, ...meta, type: "assistant" },
      { parentUuid: "u1", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "217\nhttps://github.com/octo/repo/pull/217" }] }, ...meta, type: "user" },
    ]);
    expect(pushedIn(viaApi, "octo/repo").pr).toBe(217);
    expect(pushedIn('$ gh api -X POST repos/octo/repo/pulls -f head=b\n{"url":"https://api.github.com/repos/octo/repo/pulls/221","number": 221}', "octo/repo").pr).toBe(221);
    // --input sends a POST too.
    expect(pushedIn("gh api repos/octo/repo/pulls --input body.json --jq .html_url\nhttps://github.com/octo/repo/pull/43", "octo/repo").pr).toBe(43);
    // Reading a pull request through the API is not opening one.
    expect(pushedIn("gh api repos/octo/repo/pulls/40 --jq .html_url\nhttps://github.com/octo/repo/pull/40", "octo/repo").pr).toBeUndefined();
    expect(pushedIn("gh api repos/octo/repo/pulls?head=octo:b\nhttps://github.com/octo/repo/pull/41", "octo/repo").pr).toBeUndefined();
    expect(pushedIn("gh api repos/other/repo/pulls -f head=b\nhttps://github.com/octo/repo/pull/42", "octo/repo").pr).toBeUndefined();
    // Somnio's own github_pr_create, its result relayed back into the cloud session.
    expect(pushedIn('<somnio-result>\n[1] github_pr_create\n{\n "number": 219,\n "head": "claude/x",\n "url": "https://github.com/octo/repo/pull/219"\n}\n</somnio-result>', "octo/repo").pr).toBe(219);
    expect(pushedIn(JSON.stringify({ text: '[1] github_pr_create\n{"number":219,"url":"https://github.com/octo/repo/pull/219"}' }), "octo/repo").pr).toBe(219);
    // A creation that fails another way, followed by the agent naming an existing PR, claims nothing.
    const refused = JSON.stringify([
      { message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_01abc", name: "Bash", input: { command: "gh api repos/octo/repo/pulls -f head=b -f title=x" } }] }, type: "assistant" },
      { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01abc", is_error: true, content: "gh: Resource not accessible by integration (HTTP 403)" }] }, type: "user" },
      { message: { role: "assistant", content: [{ type: "text", text: "The existing PR is https://github.com/octo/repo/pull/3" }] }, type: "assistant" },
    ]);
    expect(pushedIn(refused, "octo/repo").pr).toBeUndefined();
    // Parallel calls: the gh api POST's own result, not the first one after it.
    const parallel = JSON.stringify([
      { message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_list", name: "Bash", input: { command: "gh pr list --json number,url" } },
        { type: "tool_use", id: "toolu_make", name: "Bash", input: { command: "gh api repos/octo/repo/pulls -f head=b -f title=x --jq .html_url" } },
      ] }, type: "assistant" },
      { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_list", content: '[{"number":60,"url":"https://github.com/octo/repo/pull/60"}]' }] }, type: "user" },
      { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_make", content: "https://github.com/octo/repo/pull/61" }] }, type: "user" },
    ]);
    expect(pushedIn(parallel, "octo/repo").pr).toBe(61);
    // A listing by head, a refused creation, or a failed or merely named github_pr_create claims nothing.
    expect(pushedIn('gh api -X GET repos/octo/repo/pulls -f head=octo:other\n[{"number": 50}]', "octo/repo").pr).toBeUndefined();
    expect(pushedIn('gh api repos/octo/repo/pulls -f head=b -f title=x\n{"message":"Validation Failed","errors":[{"message":"A pull request already exists"}],"status":"422"}\nlater: https://github.com/octo/repo/pull/51', "octo/repo").pr).toBeUndefined();
    expect(pushedIn('<somnio-result>\n[1] github_pr_create (failed)\nhead exists\n\n[2] github_pr\n{"number": 52, "url": "https://github.com/octo/repo/pull/52"}\n</somnio-result>', "octo/repo").pr).toBeUndefined();
    expect(pushedIn('I will call github_pr_create next.\n[1] github_pr\n{"url": "https://github.com/octo/repo/pull/53"}', "octo/repo").pr).toBeUndefined();
    // The latest pull request the session made wins.
    expect(pushedIn('Created https://github.com/octo/repo/pull/5\ngh api repos/octo/repo/pulls -f head=c\nhttps://github.com/octo/repo/pull/6', "octo/repo").pr).toBe(6);
  });
});

describe("cloud checkouts", () => {
  it("clone one commit deep, blobless and sparse", () => {
    expect(CLONE_FLAGS).toEqual(["--depth", "1", "--filter=blob:none", "--sparse"]);
  });

  it.skipIf(process.platform === "win32")("stop a clone with everything it started", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-fakegh-"));
    const pidFile = path.join(bin, "child.pid");
    // A gh that starts a long "git clone" child, as gh repo clone does.
    fs.writeFileSync(path.join(bin, "gh"), `#!${process.execPath}\nconst { spawn } = require("node:child_process");\nconst c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\nrequire("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clonedata-"));
    const ac = new AbortController();
    const going = cloudCheckout(data, "octo/repo", { PATH: `${bin}${path.delimiter}${process.env.PATH}` }, ac.signal);
    const pid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
    ac.abort();
    await expect(going).rejects.toThrow(/Stopped/);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(() => !alive(), 5000);
    expect(fs.readdirSync(path.join(data, "cloud", "octo", "repo"))).toEqual([]);
  });

  it("refuses a cloud checkout on a nearly full disk, before cloning", async () => {
    const { m } = setup([cloudCodex()]);
    diskProbe.free = async () => 512 * 1024 ** 2;
    let cloned = 0;
    m.cloudClone = async () => {
      cloned++;
      return fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    };
    await expect(m.create({ agentId: "cx", cwd: process.cwd(), prompt: "go", cloud: { repo: "octo/repo" } })).rejects.toThrow(/Not enough disk space for a checkout of octo\/repo: 0.5 GB free/);
    expect(cloned).toBe(0);
    expect(m.list().length).toBe(0);
  });

  it("removes checkouts no session uses, keeps used and fresh ones", () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-sweep-"));
    const mk = (id: string, ageMs: number) => {
      const dir = path.join(data, "cloud", "octo", "repo", id);
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(dir, t, t);
      return dir;
    };
    const used = mk("used", 3600_000);
    const sub = mk("sub", 3600_000);
    const orphan = mk("orphan", 3600_000);
    const fresh = mk("fresh", 0);
    expect(isCloudCheckout(data, orphan)).toBe(true);
    expect(isCloudCheckout(data, path.join(data, "cloud", "octo"))).toBe(false);
    // A session working inside a checkout keeps it too.
    expect(sweepCloudCheckouts(data, [used, path.join(sub, "packages", "web")])).toEqual([orphan]);
    expect(fs.existsSync(sub)).toBe(true);
    expect(fs.existsSync(used)).toBe(true);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
    // Nothing there: nothing to do.
    expect(sweepCloudCheckouts(path.join(data, "none"), [])).toEqual([]);
  });

  it("deletes a cloud session's checkout with the session", async () => {
    const { m, store } = setup([cloudCodex()]);
    diskProbe.free = async () => 100 * 1024 ** 3;
    const dir = path.join(store.dataDir, "cloud", "octo", "repo", "abc");
    m.cloudClone = async () => {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const s = await m.create({ agentId: "cx", cwd: process.cwd(), cloud: { repo: "octo/repo" } });
    expect(s.cwd).toBe(dir);
    await m.delete(s.id);
    await waitFor(() => !fs.existsSync(dir));
  });
});

describe("worktrees", () => {
  it("caps sessions running in worktrees and refuses new ones on a full disk", async () => {
    const { m } = setup([acp("alpha")], { maxWorktrees: 1 });
    diskProbe.free = async () => 100 * 1024 ** 3;
    const cwd = repo();
    const a = await m.create({ agentId: "alpha", cwd, worktree: true });
    expect(a.worktree).toBeTruthy();
    await waitFor(async () => (await m.open(a.id)).summary.live);
    await expect(m.create({ agentId: "alpha", cwd, worktree: true })).rejects.toThrow(/1 sessions already run in Somnio worktrees \(at most 1 at once\)/);
    // Without a worktree, nothing is capped.
    await m.create({ agentId: "alpha", cwd });
    await m.close(a.id);
    await waitFor(async () => !(await m.open(a.id)).summary.live);
    diskProbe.free = async () => 1024 ** 3;
    await expect(m.create({ agentId: "alpha", cwd, worktree: true })).rejects.toThrow(/Not enough disk space for a new worktree/);
    diskProbe.free = async () => 100 * 1024 ** 3;
    const b = await m.create({ agentId: "alpha", cwd, worktree: true });
    expect(b.worktree).toBeTruthy();
  });

  it("hold the cap against starts made at the same time", async () => {
    const { m } = setup([acp("alpha")], { maxWorktrees: 2 });
    diskProbe.free = async () => 100 * 1024 ** 3;
    const cwd = repo();
    const all = await Promise.allSettled([1, 2, 3, 4].map(() => m.create({ agentId: "alpha", cwd, worktree: true })));
    // Only the cap turns a start away: the starts let through all get their worktree (no git lock or name clash).
    const rejected = all.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason.message));
    for (const msg of rejected) expect(msg).toMatch(/at most 2 at once/);
    expect(rejected).toHaveLength(2);
    const started = all.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<SessionSummary>).value);
    expect(started).toHaveLength(2);
    expect(new Set(started.map((s) => s.worktree?.root)).size).toBe(2);
  });

  // On Windows an agent started from a worker thread at the same moment can inherit git's pipe ends
  // and hold them open while it runs; a git that has exited must not wait for those pipes.
  it.skipIf(process.platform === "win32")("start once git has exited, even while another program holds its output open", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-leakgit-"));
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const pidFile = path.join(bin, "holder.pid");
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = worktree ]; then sleep 30 & echo $! > ${JSON.stringify(pidFile)}; fi\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
    const { m } = setup([acp("alpha")]);
    diskProbe.free = async () => 100 * 1024 ** 3;
    const cwd = repo();
    const prevPath = process.env.PATH;
    const prevGrace = gitPipeGrace.ms;
    process.env.PATH = `${bin}${path.delimiter}${prevPath}`;
    gitPipeGrace.ms = 50;
    try {
      const t = Date.now();
      const a = await m.create({ agentId: "alpha", cwd, worktree: true });
      expect(Date.now() - t).toBeLessThan(10_000);
      expect(fs.existsSync(a.worktree!.root)).toBe(true);
      expect(fs.existsSync(pidFile)).toBe(true);
    } finally {
      process.env.PATH = prevPath;
      gitPipeGrace.ms = prevGrace;
      try {
        process.kill(Number(fs.readFileSync(pidFile, "utf8")));
      } catch {
        // never started, or gone
      }
    }
  });
});

describe("seats", () => {
  const cloudParent = (repo?: string) => ({ id: "s_p", cloud: repo ? { repo } : undefined }) as SessionSummary;

  it("route reviewer and judge seats of cloud work to the cloud, never locally unless allowed", () => {
    const { m, store } = setup([acp("beta"), cloudCodex()]);
    expect(m.seatRoute("cx", cloudParent("octo/repo"), "reviewer")).toEqual({ where: "cloud", repo: "octo/repo" });
    expect(m.seatRoute("cx", cloudParent("octo/repo"), "judge")).toEqual({ where: "cloud", repo: "octo/repo" });
    expect(m.seatRoute("beta", cloudParent("octo/repo"), "reviewer")).toMatchObject({ where: "none", why: expect.stringMatching(/beta has no cloud route for octo\/repo/) });
    // Local work, and seats that are not reviewers or judges, stay local.
    expect(m.seatRoute("beta", cloudParent(), "reviewer")).toEqual({ where: "local" });
    expect(m.seatRoute("beta", cloudParent("octo/repo"), "worker")).toEqual({ where: "local" });
    store.saveSettings({ disk: { localSeats: true } });
    expect(m.seatRoute("beta", cloudParent("octo/repo"), "reviewer")).toEqual({ where: "local" });
    // With an enabled Claude Code agent, an ACP agent reaches the cloud through the relay.
    store.saveSettings({ disk: {} });
    store.saveAgent({ id: "cc", name: "CC", driver: "claude", command: "claude", args: [], env: {}, enabled: true });
    expect(m.seatRoute("beta", cloudParent("octo/repo"), "reviewer")).toEqual({ where: "cloud", repo: "octo/repo" });
  });

  it("start a reviewer of cloud work as a cloud session on the same repository", async () => {
    const { m } = setup([acp("beta"), cloudCodex()]);
    diskProbe.free = async () => 100 * 1024 ** 3;
    m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
    const parent = await m.create({ agentId: "cx", cwd: process.cwd(), cloud: { repo: "octo/repo" } });
    const seat = await m.startSeat({ parentId: parent.id, agentId: "cx", prompt: "review it", title: "Review", role: "reviewer" });
    expect(seat.cloud?.repo).toBe("octo/repo");
    expect(seat.role).toBe("reviewer");
    expect(seat.nestedUnder).toBe(parent.id);
    await expect(m.startSeat({ parentId: parent.id, agentId: "beta", prompt: "review it", title: "Review", role: "reviewer" })).rejects.toThrow(/no cloud route/);
    expect(m.list().some((s) => s.agentId === "beta")).toBe(false);
  });

  it("run a few local seats at once; the rest wait for a slot", async () => {
    const { m } = setup([acp("slow", { FAKE_ACP_SLOW_PROMPT: "600" })], { maxLocalSeats: 1 });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-seat-"));
    const first = await m.startSeat({ agentId: "slow", cwd, prompt: "one", title: "A", role: "worker" });
    let second: SessionSummary | undefined;
    const pending = m.startSeat({ agentId: "slow", cwd, prompt: "two", title: "B", role: "worker" }).then((s) => (second = s));
    await new Promise((r) => setTimeout(r, 200));
    expect(second).toBeUndefined();
    await waitFor(async () => (await m.open(first.id)).summary.status === "idle", 10000);
    await pending;
    expect(second?.title).toBe("B");
    // An aborted wait gives up.
    const blocker = await m.startSeat({ agentId: "slow", cwd, prompt: "three", title: "C", role: "worker" });
    const ac = new AbortController();
    const waiting = m.startSeat({ agentId: "slow", cwd, prompt: "four", title: "D", role: "worker", signal: ac.signal });
    ac.abort();
    await expect(waiting).rejects.toThrow(/Stopped/);
    expect(m.list().some((x) => x.title === "D")).toBe(false);
    // A local seat's next turn waits for a slot as well.
    await waitFor(async () => (await m.open(blocker.id)).summary.status === "idle", 10000);
    await waitFor(async () => (await m.open(second!.id)).summary.status === "idle", 10000);
    const busy = await m.startSeat({ agentId: "slow", cwd, prompt: "five", title: "E", role: "worker" });
    let freed = false;
    const turn = m.seatTurnSlot(blocker.id).then((release) => {
      freed = true;
      release();
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(freed).toBe(false);
    await waitFor(async () => (await m.open(busy.id)).summary.status === "idle", 10000);
    await turn;
    expect(freed).toBe(true);
  });
});

describe("reviews of cloud work", () => {
  it("read the pushed branch; an empty change is 'no changes', never a pass", async () => {
    const prev = process.env.SOMNIO_REVIEWS;
    delete process.env.SOMNIO_REVIEWS;
    try {
      const { m, store } = setup([cloudCodex()]);
      store.saveSettings({ review: { seat: { agentId: "cx" } } });
      diskProbe.free = async () => 100 * 1024 ** 3;
      m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
      const reviews = new Reviews(m, store);
      // The fake Codex shares the real Codex home, which reads as signed out here.
      (reviews as unknown as { refreshSignIn: () => Promise<void> }).refreshSignIn = async () => undefined;
      let remote: RemoteChange = { repo: "octo/repo", branch: "feat", base: "main", head: "abc", pr: 7, files: [], diff: "" };
      const asked: string[] = [];
      reviews.remoteChange = async (repo, ref) => {
        asked.push(`${repo}@${ref.branch}#${ref.pr ?? ""}`);
        return remote;
      };
      const s = await m.create({ agentId: "cx", cwd: process.cwd(), cloud: { repo: "octo/repo" } });
      // No branch pushed yet.
      expect(await reviews.request(s.id, { force: true })).toEqual({ started: false, why: "The cloud session has not reported a pushed branch yet: nothing to review from GitHub" });
      const rec = (m as unknown as { sessions: Map<string, unknown>; patch: (s: unknown, p: Partial<SessionSummary>) => void });
      rec.patch(rec.sessions.get(s.id), { cloud: { repo: "octo/repo", branch: "feat" } });
      // A branch with nothing on it.
      expect(await reviews.request(s.id, { force: true })).toEqual({ started: false, why: "No changes on feat against main" });
      expect(asked).toEqual(["octo/repo@feat#"]);
      // A real change: a cloud reviewer reads the branch and its PR.
      remote = { ...remote, files: ["src/a.ts"], diff: "diff --git a/src/a.ts b/src/a.ts\n+x" };
      expect(await reviews.request(s.id, { force: true })).toEqual({ started: true });
      const seat = await waitFor(() => m.list().find((x) => x.role === "reviewer"));
      expect(seat.cloud?.repo).toBe("octo/repo");
      const brief = await waitFor(async () => (await m.open(seat.id)).items.find((i) => i.type === "user") as { text: string } | undefined);
      expect(brief.text).toContain("branch feat at abc, compared with main");
      expect(brief.text).toContain("+refs/pull/7/head:refs/remotes/review/head");
      expect(brief.text).toContain("+refs/heads/main:refs/remotes/review/base");
      expect(brief.text).toContain("src/a.ts");
      expect(brief.text).toContain("NO CHANGES");
    } finally {
      if (prev !== undefined) process.env.SOMNIO_REVIEWS = prev;
    }
  });

  it("nest a cloud caller's reviewer under it, on the agent and model it names", async () => {
    const prev = process.env.SOMNIO_REVIEWS;
    delete process.env.SOMNIO_REVIEWS;
    try {
      const { m, store } = setup([cloudCodex(), acp("lead")]);
      diskProbe.free = async () => 100 * 1024 ** 3;
      m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
      const reviews = new Reviews(m, store);
      (reviews as unknown as { refreshSignIn: () => Promise<void> }).refreshSignIn = async () => undefined;
      reviews.remoteChange = async (repo, ref) => ({ repo, branch: ref.branch ?? "", base: "main", head: "abc", files: ["src/a.ts"], diff: "diff --git a/src/a.ts b/src/a.ts\n+x" });
      const lead = await m.create({ agentId: "lead", cwd: process.cwd() });
      // A cloud thread nested under a local lead, with its branch pushed.
      const s = await m.create({ agentId: "cx", cwd: process.cwd(), nestedUnder: lead.id, cloud: { repo: "octo/repo", branch: "feat" } });
      const call = (reviews as unknown as { callTool: (id: string, name: string, a: Record<string, unknown>) => Promise<string> }).callTool.bind(reviews);
      expect(await call(s.id, "ready", { agent: "cx", model: "gpt-big" })).toMatch(/subagents of this session/);
      const seat = await waitFor(() => m.list().find((x) => x.role === "reviewer"));
      expect(seat).toMatchObject({ nestedUnder: s.id, agentId: "cx", cloud: { repo: "octo/repo" } });
      expect(m.summaryOf(s.id)!.review!.runs![0]).toMatchObject({ agentId: "cx", model: "gpt-big" });
      expect((await m.subagents(s.id)).find((x) => x.id === seat.id)).toMatchObject({ role: "reviewer", cloud: true });
      expect((await m.subagents(lead.id)).find((x) => x.id === seat.id)).toMatchObject({ role: "reviewer", under: s.id });
      expect(m.page({ all: true }).sessions.map((x) => x.id)).not.toContain(seat.id);
    } finally {
      if (prev !== undefined) process.env.SOMNIO_REVIEWS = prev;
    }
  });

  it("do not retry a cloud change whose round could not run on their own", async () => {
    const prev = process.env.SOMNIO_REVIEWS;
    delete process.env.SOMNIO_REVIEWS;
    try {
      const { m, store } = setup([cloudCodex()]);
      diskProbe.free = async () => 100 * 1024 ** 3;
      m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
      const reviews = new Reviews(m, store);
      (reviews as unknown as { refreshSignIn: () => Promise<void> }).refreshSignIn = async () => undefined;
      const remote: RemoteChange = { repo: "octo/repo", branch: "feat", base: "main", head: "abc", files: ["src/a.ts"], diff: "+x" };
      reviews.remoteChange = async () => remote;
      const s = await m.create({ agentId: "cx", cwd: process.cwd(), cloud: { repo: "octo/repo", branch: "feat" } });
      const fp = remoteToChange(s.cwd, "octo/repo", remote).fingerprint;
      // Findings were open and the fix round on this pushed change could not run.
      m.setReview(s.id, { state: "failed", streak: 1, round: 2, reviewed: "older", tried: fp });
      // The author's woken turn ends with nothing new pushed: no round starts (cloud turns record no start).
      expect(await reviews.request(s.id, { force: false })).toEqual({ started: false, why: "This turn changed nothing" });
      expect(m.list().some((x) => x.role === "reviewer")).toBe(false);
      // A new push is reviewed again.
      remote.head = "def";
      remote.diff = "+y";
      expect((await reviews.request(s.id, { force: false })).started).toBe(true);
    } finally {
      if (prev !== undefined) process.env.SOMNIO_REVIEWS = prev;
    }
  });

  it("read cloud work with Somnio's GitHub sign-in, except where its rules hide the repository", async () => {
    const prev = { r: process.env.SOMNIO_REVIEWS, gh: process.env.GH_TOKEN, gt: process.env.GITHUB_TOKEN };
    delete process.env.SOMNIO_REVIEWS;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    setGhToken(() => "somnio-token", (repo) => repo !== "octo/hidden");
    try {
      const { m, store } = setup([cloudCodex()]);
      diskProbe.free = async () => 100 * 1024 ** 3;
      m.cloudClone = async () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-clone-"));
      const reviews = new Reviews(m, store);
      const seen: Record<string, string | undefined> = {};
      reviews.remoteChange = async (repo, ref, env) => {
        seen[repo] = env.GH_TOKEN;
        return { repo, branch: ref.branch ?? "", base: "main", files: [], diff: "" };
      };
      const open = await m.create({ agentId: "cx", cwd: process.cwd(), cloud: { repo: "octo/repo", branch: "feat" } });
      const hidden = await m.create({ agentId: "cx", cwd: process.cwd(), cloud: { repo: "octo/hidden", branch: "feat" } });
      await reviews.changeOf(m.summaryOf(open.id)!);
      await reviews.changeOf(m.summaryOf(hidden.id)!);
      expect(seen["octo/repo"]).toBe("somnio-token");
      expect(seen["octo/hidden"]).toBeUndefined();
    } finally {
      setGhToken(() => undefined);
      for (const [k, v] of [["SOMNIO_REVIEWS", prev.r], ["GH_TOKEN", prev.gh], ["GITHUB_TOKEN", prev.gt]] as const) if (v !== undefined) process.env[k] = v;
    }
  });

  it("tell council seats where cloud work is", () => {
    expect(cloudWorkNote(undefined)).toBe("");
    expect(cloudWorkNote({ cloud: { repo: "octo/repo" } })).toMatch(/has not reported a pushed branch or pull request/);
    expect(cloudWorkNote({ cloud: { repo: "octo/repo", branch: "feat", pr: 4 } })).toMatch(/branch feat \(pull request #4 if its head is feat; otherwise ignore that PR\).*refs\/heads\/feat.*do not judge it/);
    expect(cloudWorkNote({ cloud: { repo: "octo/repo", pr: 4 } })).toMatch(/pull request #4.*refs\/pull\/4\/head/);
  });

  it("read a reviewer's 'NO CHANGES' as no pass", () => {
    expect(saysNoChanges("NO CHANGES")).toBe(true);
    expect(saysNoChanges("**Verdict:** No changes on the branch")).toBe(true);
    expect(saysNoChanges("\n\n1. no-changes")).toBe(true);
    expect(saysNoChanges("PASS\nno changes needed")).toBe(false);
    expect(saysNoChanges("Nothing")).toBe(false);
  });
});
