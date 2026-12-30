import { describe, expect, it } from "vitest";

import { idLikeTitle, TEAM_RESOLVE_AFTER_MS, teamSessionPick, teamPrOwned, teamPrTargets, teamThreadState, type GitPullRequest, type SessionSummary } from "@somnio/protocol";

import { groupThreads, isThread, threadLatest, threadName, withoutResolvedThreads } from "../src/teamThreads";

const NOW = 1_800_000_000_000;
let n = 0;
const thread = (p: Partial<SessionSummary> = {}): SessionSummary => ({ id: `s_${++n}`, agentId: "alpha", title: "T", cwd: `/work/${n}`, origin: "somnio", kind: "top", createdAt: NOW - 1000, updatedAt: NOW - 1000, status: "idle", live: true, team: "s_lead", nestedUnder: "s_lead", ...p });
const pr = (p: Partial<GitPullRequest> = {}): GitPullRequest => ({ number: 7, title: "Fix", url: "https://github.com/o/r/pull/7", state: "open", checks: [], summary: "none", ...p });

describe("Team thread states", () => {
  it("puts what needs the person first, then the work, then the pull request", () => {
    expect(teamThreadState(thread(), undefined, NOW)).toBe("idle");
    expect(teamThreadState(thread({ status: "running" }), pr(), NOW)).toBe("working");
    expect(teamThreadState(thread({ status: "awaiting" }), pr(), NOW)).toBe("waiting");
    expect(teamThreadState(thread({ status: "error" }), undefined, NOW)).toBe("waiting");
    expect(teamThreadState(thread({ turnState: { state: "blocked", detail: "d", at: NOW } }), pr({ state: "merged" }), NOW)).toBe("waiting");
    expect(teamThreadState(thread(), pr(), NOW)).toBe("review");
    expect(teamThreadState(thread(), pr({ draft: true }), NOW)).toBe("review");
    expect(teamThreadState(thread(), pr({ autoMerge: true, review: "approved" }), NOW)).toBe("landing");
    expect(teamThreadState(thread(), pr({ autoMerge: true }), NOW)).toBe("landing");
    expect(teamThreadState(thread(), pr({ autoMerge: true, review: "review_required" }), NOW)).toBe("review");
    expect(teamThreadState(thread(), pr({ autoMerge: true, review: "changes_requested" }), NOW)).toBe("review");
    // Auto-merge can't land over failing checks: that needs a look, however approved it is.
    expect(teamThreadState(thread(), pr({ autoMerge: true, review: "approved", summary: "fail" }), NOW)).toBe("review");
    expect(teamThreadState(thread({ status: "awaiting" }), pr({ autoMerge: true, review: "approved", summary: "fail" }), NOW)).toBe("waiting");
    expect(teamThreadState(thread(), pr({ autoMerge: true, review: "approved", summary: "pending" }), NOW)).toBe("landing");
    expect(teamThreadState(thread(), pr({ state: "merged" }), NOW)).toBe("resolved");
    expect(teamThreadState(thread(), pr({ state: "closed" }), NOW)).toBe("resolved");
  });

  it("resolves a thread the person or the lead marked, or one silent for a week", () => {
    expect(teamThreadState(thread({ archived: true, status: "running" }), pr(), NOW)).toBe("resolved");
    expect(teamThreadState(thread({ updatedAt: NOW - TEAM_RESOLVE_AFTER_MS - 1 }), undefined, NOW)).toBe("resolved");
    // An open pull request keeps a quiet thread in review.
    expect(teamThreadState(thread({ updatedAt: NOW - TEAM_RESOLVE_AFTER_MS - 1 }), pr(), NOW)).toBe("review");
  });

  it("looks a pull request up only where the thread owns the branch", () => {
    const cloud = thread({ origin: "cloud", cloud: { repo: "o/r", branch: "claude/x" } });
    const cloudNoBranch = thread({ origin: "cloud", cloud: { repo: "o/r" } });
    const alone = thread({ cwd: "/work/alone" });
    const sharedA = thread({ cwd: "/work/shared" });
    const sharedB = thread({ cwd: "/work/shared/" });
    const tree = thread({ cwd: "/work/shared", worktree: { branch: "somnio/a", repo: "/work/shared", root: "/work" } });
    const done = thread({ cwd: "/work/done", archived: true });
    const t = teamPrTargets([cloud, cloudNoBranch, alone, sharedA, sharedB, tree, done]);
    expect(t).toEqual({
      [cloud.id]: { repo: "o/r", branch: "claude/x" },
      [alone.id]: { cwd: "/work/alone", since: alone.createdAt },
      [tree.id]: { cwd: "/work/shared", branch: "somnio/a", since: tree.createdAt },
    });
    // A resolved thread no longer holds the folder.
    expect(teamPrTargets([sharedA, { ...sharedB, archived: true }])).toEqual({ [sharedA.id]: { cwd: "/work/shared", since: sharedA.createdAt } });
  });

  it("takes a checkout's pull request only when it is the thread's own", () => {
    const since = NOW - 1000;
    const plain = { cwd: "/work/alone", since };
    // The checkout's branch already had a pull request before the thread started: merged last week, or still open.
    expect(teamPrOwned(plain, pr({ state: "merged", branch: "old", createdAt: since - 7 * 86_400_000 }))).toBe(false);
    expect(teamPrOwned(plain, pr({ branch: "other", createdAt: since - 1 }))).toBe(false);
    // One opened since belongs to the folder's only thread, whatever the branch; an undated one is not trusted.
    expect(teamPrOwned(plain, pr({ branch: "feature", createdAt: since }))).toBe(true);
    expect(teamPrOwned(plain, pr({ branch: "feature" }))).toBe(false);
    // A worktree thread owns its worktree's branch and nothing else the folder gets switched to.
    const tree = { cwd: "/work/tree", branch: "somnio/a", since };
    expect(teamPrOwned(tree, pr({ branch: "somnio/a", createdAt: since + 5 }))).toBe(true);
    expect(teamPrOwned(tree, pr({ branch: "main-fix", createdAt: since + 5 }))).toBe(false);
    expect(teamPrOwned(tree, pr({ createdAt: since + 5 }))).toBe(false);
    expect(teamPrOwned(tree, pr({ branch: "somnio/a", createdAt: since - 5 }))).toBe(false);
    // A cloud thread asked for its branch by name.
    expect(teamPrOwned({ repo: "o/r", branch: "claude/x" }, pr())).toBe(true);
  });

  it("groups threads in the tab's order, newest first, without empty groups", () => {
    const review = thread({ updatedAt: NOW - 5000 });
    const working = thread({ status: "running", updatedAt: NOW - 10 });
    const idleOld = thread({ updatedAt: NOW - 9000 });
    const idleNew = thread({ updatedAt: NOW - 20, cloud: { repo: "o/r", branch: "claude/y" }, origin: "cloud" });
    const merged = thread({ worktree: { branch: "somnio/z", repo: "/r", root: "/r" } });
    const groups = groupThreads([idleOld, review, merged, working, idleNew], { [review.id]: pr(), [merged.id]: pr({ state: "merged" }) }, NOW);
    expect(groups.map(([g, rows]) => [g, rows.map((r) => r.s.id)])).toEqual([
      ["review", [review.id]],
      ["working", [working.id]],
      ["idle", [idleNew.id, idleOld.id]],
      ["resolved", [merged.id]],
    ]);
    expect(groups[2][1][0].branch).toBe("claude/y");
    expect(groups[3][1][0]).toMatchObject({ branch: "somnio/z", pr: { state: "merged" } });
  });

  it("shows the latest thing worth reading", () => {
    expect(threadLatest(thread({ status: "error", error: "boom" }))).toBe("boom");
    expect(threadLatest(thread({ status: "running", progress: "running tests", turnState: { state: "done", detail: "old", at: NOW } }))).toBe("running tests");
    expect(threadLatest(thread({ turnState: { state: "blocked", detail: "awaiting go", needs: "reply go", at: NOW } }))).toBe("reply go");
    expect(threadLatest(thread({ turnState: { state: "done", detail: "fixed it", at: NOW }, recap: { text: "long", at: NOW } }))).toBe("fixed it");
    expect(threadLatest(thread({ recap: { text: "recap", at: NOW } }))).toBe("recap");
    expect(threadLatest(thread())).toBe("");
  });

  it("keeps only open threads nested in the session list", () => {
    const lead = thread({ id: "s_lead", team: "s_lead", nestedUnder: undefined });
    const plain = thread({ team: undefined, nestedUnder: undefined, archived: true });
    const open = thread();
    const marked = thread({ archived: true });
    const merged = thread();
    const quiet = thread({ updatedAt: NOW - TEAM_RESOLVE_AFTER_MS - 1 });
    const holder = thread({ archived: true });
    const under = thread({ nestedUnder: holder.id, status: "running" });
    const sub = thread({ kind: "subagent", parentId: open.id, archived: true });
    expect([lead, plain, open, sub].map(isThread)).toEqual([false, false, true, false]);
    const rows = [lead, plain, open, marked, merged, quiet, holder, under, sub];
    const prs = { [merged.id]: pr({ state: "merged" }) };
    // Sessions outside a Team, the lead and subagents are not this filter's business.
    expect(withoutResolvedThreads(rows, prs, NOW).map((s) => s.id)).toEqual([lead, plain, open, holder, under, sub].map((s) => s.id));
    // The list and the Threads tab agree: what the list drops is what the tab files under resolved.
    const resolved = groupThreads(rows.filter(isThread), prs, NOW).find(([g]) => g === "resolved")![1].map((r) => r.s.id);
    expect(resolved.sort()).toEqual([marked, merged, quiet, holder].map((s) => s.id).sort());
    expect(withoutResolvedThreads([lead, open], {}, NOW)).toHaveLength(2);
  });

  it("never names a thread by an id", () => {
    for (const id of ["", "  ", "s_mxjgg2ujf8d226", "s_mxjg…", "S_MXJGNTFU8F5463", "s_mxjg...", "session_01AB3vVyDy8ynywkUCdeLRSa", "cse_01AB3vVyDy8y", "59eaefb3-b060-5a6f-bac5-f54d141101cf", "59eaefb3"]) expect(idLikeTitle(id), id).toBe(true);
    for (const name of ["Checkout webhook retries", "s_ prefix cleanup", "Session_store refactor", "session_store", "Fix #212", "deadbeef", "s_x"]) expect(idLikeTitle(name), name).toBe(false);
    expect(threadName({ title: "s_mxjgg2ujf8d226" })).toBe("");
    expect(threadName({ title: "Checkout webhook retries" })).toBe("Checkout webhook retries");
  });
});

describe("New thread composer", () => {
  // The composer shows what the server starts the thread with (both use teamSessionPick).
  const config = { threads: { agentId: "claude", model: "sonnet", effort: "low", mode: "auto" }, models: { claude: { model: "opus" }, codex: { model: "gpt-5", effort: "high" } } };
  it("shows the Team's model for the agent over the thread defaults", () => {
    expect(teamSessionPick(config, "claude")).toEqual({ model: "opus", effort: "low", mode: "auto" });
  });
  it("gives another agent its own Team model and none of the default agent's", () => {
    expect(teamSessionPick(config, "codex")).toEqual({ model: "gpt-5", effort: "high", mode: undefined });
    expect(teamSessionPick(config, "gemini")).toEqual({ model: undefined, effort: undefined, mode: undefined });
  });
  it("lets what is picked win, and passes nothing outside a Team", () => {
    expect(teamSessionPick(config, "claude", { model: "haiku", effort: "max" })).toEqual({ model: "haiku", effort: "max", mode: "auto" });
    expect(teamSessionPick({ threads: { model: "m" } }, "any")).toEqual({ model: "m", effort: undefined, mode: undefined });
    expect(teamSessionPick(undefined, "claude", {})).toEqual({ model: undefined, effort: undefined, mode: undefined });
  });
});
