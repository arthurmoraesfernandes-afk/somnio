import { describe, expect, it } from "vitest";

import { parsePr, toCheck } from "../src/pr";

describe("pull request status", () => {
  it("maps check runs and commit statuses", () => {
    expect(toCheck({ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "u" })).toEqual({ name: "ci", url: "u", state: "pass" });
    expect(toCheck({ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "TIMED_OUT" }).state).toBe("fail");
    expect(toCheck({ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SKIPPED" }).state).toBe("skip");
    expect(toCheck({ __typename: "CheckRun", name: "ci", status: "IN_PROGRESS", conclusion: "" }).state).toBe("pending");
    expect(toCheck({ __typename: "StatusContext", context: "deploy", state: "ERROR", targetUrl: "t" })).toEqual({ name: "deploy", url: "t", state: "fail" });
    expect(toCheck({ context: "deploy", state: "PENDING" }).state).toBe("pending");
    expect(toCheck({ context: "deploy", state: "SUCCESS" }).state).toBe("pass");
  });

  it("summarises a gh pr view payload", () => {
    const base = { number: 7, title: "Fix", url: "https://github.com/o/r/pull/7", state: "OPEN", isDraft: false, reviewDecision: "APPROVED" };
    const pass = parsePr(JSON.stringify({ ...base, statusCheckRollup: [{ __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "SUCCESS" }] }));
    expect(pass).toMatchObject({ number: 7, state: "open", review: "approved", summary: "pass" });
    expect(pass.draft).toBeUndefined();
    expect(pass.autoMerge).toBeUndefined();
    expect(parsePr(JSON.stringify({ ...base, autoMergeRequest: { mergeMethod: "SQUASH" }, statusCheckRollup: [] })).autoMerge).toBe(true);
    const mixed = parsePr(
      JSON.stringify({
        ...base,
        statusCheckRollup: [
          { __typename: "CheckRun", name: "a", status: "QUEUED" },
          { __typename: "CheckRun", name: "b", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      }),
    );
    expect(mixed.summary).toBe("fail");
    expect(parsePr(JSON.stringify({ ...base, statusCheckRollup: [{ __typename: "CheckRun", name: "a", status: "QUEUED" }] })).summary).toBe("pending");
    expect(parsePr(JSON.stringify({ ...base, state: "MERGED", isDraft: true, statusCheckRollup: [] }))).toMatchObject({ state: "merged", draft: true, summary: "none" });
    // The head branch and opening time tell whose pull request it is.
    expect(parsePr(JSON.stringify({ ...base, headRefName: "somnio/a", createdAt: "2026-01-02T03:04:05Z", statusCheckRollup: [] }))).toMatchObject({ branch: "somnio/a", createdAt: Date.UTC(2026, 0, 2, 3, 4, 5) });
    const bare = parsePr(JSON.stringify({ ...base, statusCheckRollup: [] }));
    expect([bare.branch, bare.createdAt]).toEqual([undefined, undefined]);
  });
});
