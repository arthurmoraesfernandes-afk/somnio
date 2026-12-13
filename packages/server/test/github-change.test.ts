import { describe, expect, it } from "vitest";

import { githubChange, type GhApi } from "../src/cloud-setup.js";
import { setGhToken, withGhToken } from "../src/pr.js";

const nf = () => Object.assign(new Error("gh: Not Found (HTTP 404)"), { status: 404 });

/** A fake `gh api`: routes by path; anything else is GitHub's 404. */
function fakeApi(routes: Record<string, unknown>): GhApi & { asked: string[] } {
  const asked: string[] = [];
  const api = (async (p: string) => {
    asked.push(p);
    for (const [k, v] of Object.entries(routes)) if (p === k || (k.endsWith("*") && p.startsWith(k.slice(0, -1)))) return v;
    throw nf();
  }) as GhApi & { asked: string[] };
  api.asked = asked;
  return api;
}

const repo = "octo/repo";
const pr217 = { number: 217, head: { ref: "claude/fix-x", sha: "4353477" }, base: { ref: "main" } };
const files = [{ filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }];

describe("reading cloud work from GitHub", () => {
  it("reads the pull request a session reported when its branch name is not on GitHub", async () => {
    const api = fakeApi({ [`repos/${repo}/pulls/217`]: pr217, [`repos/${repo}/pulls/217/files*`]: files, [`repos/${repo}/pulls?*`]: [] });
    // The session's records named a local branch that was never pushed.
    const ch = await githubChange(repo, { branch: "local-only", pr: 217 }, {}, api);
    expect(ch).toMatchObject({ pr: 217, branch: "claude/fix-x", head: "4353477", base: "main", files: ["src/a.ts"] });
  });

  it("keeps a pushed branch's own work over a pull request from another branch", async () => {
    const api = fakeApi({
      [`repos/${repo}/pulls/217`]: pr217,
      [`repos/${repo}/pulls?*`]: [],
      [`repos/${repo}/branches/feat`]: { name: "feat" },
      [`repos/${repo}`]: { default_branch: "main" },
      [`repos/${repo}/compare/main...feat`]: { commits: [{ sha: "f00" }], files },
    });
    const ch = await githubChange(repo, { branch: "feat", pr: 217 }, {}, api);
    expect(ch).toMatchObject({ branch: "feat", head: "f00", files: ["src/a.ts"] });
    expect(ch.pr).toBeUndefined();
  });

  it("finds the open pull request from the branch, and treats a detached HEAD as no branch", async () => {
    const api = fakeApi({ [`repos/${repo}/pulls?state=open&head=${encodeURIComponent("octo:claude/fix-x")}`]: [{ number: 217 }], [`repos/${repo}/pulls/217`]: pr217, [`repos/${repo}/pulls/217/files*`]: files });
    expect(await githubChange(repo, { branch: "claude/fix-x" }, {}, api)).toMatchObject({ pr: 217, files: ["src/a.ts"] });
    await expect(githubChange(repo, { branch: "HEAD" }, {}, api)).rejects.toThrow(/No branch or pull request/);
    expect(await githubChange(repo, { branch: "HEAD", pr: 217 }, {}, api)).toMatchObject({ pr: 217 });
  });

  it("says whether the branch or the repository could not be read", async () => {
    const noBranch = fakeApi({ [`repos/${repo}/pulls?*`]: [], [`repos/${repo}`]: { default_branch: "main" } });
    await expect(githubChange(repo, { branch: "gone" }, {}, noBranch)).rejects.toThrow(/Branch gone is not on GitHub/);
    // A private repository the sign-in can't see answers 404 everywhere.
    const hidden = fakeApi({});
    await expect(githubChange(repo, { branch: "feat" }, {}, hidden)).rejects.toThrow(/can't show octo\/repo to the account gh uses here/);
    await expect(githubChange(repo, { pr: 9 }, {}, hidden)).rejects.toThrow(/can't show octo\/repo/);
    // A pull request number GitHub doesn't have, on a readable repository.
    await expect(githubChange(repo, { pr: 9 }, {}, noBranch)).rejects.toThrow(/Pull request #9 is not on octo\/repo/);
  });

  it("reads with Somnio's own GitHub sign-in unless the environment names a token", () => {
    setGhToken(() => "somnio-token");
    try {
      expect(withGhToken({ PATH: "x" })).toEqual({ PATH: "x", GH_TOKEN: "somnio-token" });
      expect(withGhToken({ GH_TOKEN: "mine" })).toEqual({ GH_TOKEN: "mine" });
      expect(withGhToken({ GITHUB_TOKEN: "mine" })).toEqual({ GITHUB_TOKEN: "mine" });
    } finally {
      setGhToken(() => undefined);
    }
    // A repository Somnio's rules hide gets no token.
    setGhToken(() => "somnio-token", (r) => r !== "octo/hidden");
    try {
      expect(withGhToken({}, "octo/hidden")).toEqual({});
      expect(withGhToken({}, "octo/repo")).toEqual({ GH_TOKEN: "somnio-token" });
    } finally {
      setGhToken(() => undefined);
    }
    expect(withGhToken({ PATH: "x" })).toEqual({ PATH: "x" });
  });
});
