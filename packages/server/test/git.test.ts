import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { branches, commit, createWorktree, git, gitPipeGrace, isGitLockError, switchBranch, diff, discard, removeWorktree, parseNumstat, parseStatus, push, slug, stage, status, worktreeAdd } from "../src/git.js";

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-git-"));
  run(dir, "init", "-q", "-b", "main");
  run(dir, "config", "user.email", "t@example.com");
  run(dir, "config", "user.name", "T");
  run(dir, "config", "commit.gpgsign", "false");
  run(dir, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
  fs.writeFileSync(path.join(dir, "b.txt"), "bee\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "init");
  return dir;
}

describe("git parsing", () => {
  it("reads porcelain v2 records", () => {
    const out = ["# branch.oid abc", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1", "1 .M N... 100644 100644 100644 h1 h2 dir/a b.txt", "2 R. N... 100644 100644 100644 h1 h2 R100 new.txt", "old.txt", "u UU N... 1 2 3 4 h1 h2 h3 c.txt", "? new file.md", ""].join("\0");
    const s = parseStatus(out);
    expect(s).toMatchObject({ branch: "main", head: "abc", upstream: "origin/main", ahead: 2, behind: 1 });
    expect(s.files).toEqual([
      { path: "dir/a b.txt", index: ".", worktree: "M", conflict: undefined },
      { path: "new.txt", orig: "old.txt", index: "R", worktree: "." },
      { path: "c.txt", index: "U", worktree: "U", conflict: true },
      { path: "new file.md", index: "?", worktree: "?" },
    ]);
  });
  it("reads numstat with renames and binaries", () => {
    const m = parseNumstat(["3\t1\ta.txt", "-\t-\timg.png", "2\t0\t", "old.txt", "new.txt", ""].join("\0"));
    expect(m.get("a.txt")).toEqual({ add: 3, del: 1 });
    expect(m.get("img.png")).toEqual({ add: 0, del: 0 });
    expect(m.get("new.txt")).toEqual({ add: 2, del: 0 });
  });
});

describe("git operations", () => {
  let dir: string;
  beforeEach(() => {
    dir = repo();
  });

  it("lists branches and worktrees, and switches the checkout", async () => {
    run(dir, "branch", "feature");
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-wtb-"));
    const wt = await createWorktree(dir, wtBase, "try");
    const b = (await branches(dir))!;
    expect(b.current).toBe("main");
    expect(b.branches).toEqual(expect.arrayContaining(["main", "feature", wt.branch]));
    expect(b.worktrees.map((w) => w.branch)).toEqual(["main", wt.branch]);
    expect((await branches(wt.cwd))!.current).toBe(wt.branch);
    await switchBranch(dir, "feature");
    expect((await status(dir))!.branch).toBe("feature");
    await expect(switchBranch(dir, "--orphan")).rejects.toThrow();
    await expect(switchBranch(dir, "nope")).rejects.toThrow();
    expect(await branches(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-nogit-")))).toBeNull();
  });

  it("makes worktrees started at the same time with the same name, each on its own branch", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-wtp-"));
    const wts = await Promise.all([1, 2, 3, 4, 5, 6].map(() => createWorktree(dir, base, "same")));
    expect(new Set(wts.map((w) => w.branch)).size).toBe(6);
    expect(new Set(wts.map((w) => w.root)).size).toBe(6);
    for (const w of wts) expect(fs.existsSync(path.join(w.root, "a.txt"))).toBe(true);
  });

  it("retries a worktree add while another git holds a lock, and fails at once on other errors", async () => {
    expect(isGitLockError(new Error("fatal: Unable to create '/r/.git/config.lock': File exists."))).toBe(true);
    expect(isGitLockError(new Error("error: could not lock config file .git/config: File exists"))).toBe(true);
    expect(isGitLockError(new Error("fatal: a branch named 'x' already exists"))).toBe(false);
    // Another git process holds the new branch's ref lock for a moment: the add waits and then succeeds.
    const lock = path.join(dir, ".git", "refs", "heads", "somnio", "locked.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
    setTimeout(() => fs.rmSync(lock, { force: true }), 150);
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-wtl-")), "wt");
    await worktreeAdd(dir, ["worktree", "add", "-b", "somnio/locked", root, "HEAD"], [100, 200, 400, 800]);
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(true);
    await expect(worktreeAdd(dir, ["worktree", "add", "-b", "somnio/locked", root + "2", "HEAD"], [10, 10])).rejects.toThrow(/already exists/);
  });

  it("returns null outside a repository", async () => {
    expect(await status(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-nogit-")))).toBeNull();
  });

  it("lists changes with line counts, from a subfolder too", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n2\nthree\nfour\n");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "n.txt"), "x\ny");
    fs.writeFileSync(path.join(dir, "sub", "bin"), Buffer.from([1, 0, 2]));
    const s = (await status(path.join(dir, "sub")))!;
    expect(s.branch).toBe("main");
    expect(fs.realpathSync.native(s.root)).toBe(fs.realpathSync.native(dir));
    expect(s.files).toEqual([
      { path: "a.txt", index: ".", worktree: "M", add: 2, del: 1 },
      { path: "sub/bin", index: "?", worktree: "?" },
      { path: "sub/n.txt", index: "?", worktree: "?", add: 2, del: 0 },
    ]);
  });

  it("diffs staged, unstaged and untracked files", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\n");
    fs.writeFileSync(path.join(dir, "c.txt"), "new\n");
    expect((await diff(dir, "a.txt", false)).patch).toContain("-two\n+TWO");
    expect((await diff(dir, "a.txt", true)).patch).toBe("");
    expect((await diff(dir, "c.txt", false)).patch).toContain("+new");
    await stage(dir, ["a.txt"], true);
    expect((await diff(dir, "a.txt", true)).patch).toContain("+TWO");
    await stage(dir, ["a.txt"], false);
    expect((await status(dir))!.files[0]).toMatchObject({ path: "a.txt", index: ".", worktree: "M" });
  });

  it("refuses paths outside the repository", async () => {
    await expect(stage(dir, ["../x"], true)).rejects.toThrow(/Bad path/);
    await expect(diff(dir, path.join(dir, "a.txt"), false)).rejects.toThrow(/Bad path/);
  });

  it("discards tracked and untracked changes", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(dir, "c.txt"), "new\n");
    await discard(dir, ["a.txt", "c.txt"]);
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(fs.existsSync(path.join(dir, "c.txt"))).toBe(false);
  });

  it("treats file names as literal paths, not globs", async () => {
    fs.writeFileSync(path.join(dir, "r[1].txt"), "pick\n");
    fs.writeFileSync(path.join(dir, "r1.txt"), "keep\n");
    await discard(dir, ["r[1].txt"]);
    expect(fs.existsSync(path.join(dir, "r[1].txt"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "r1.txt"))).toBe(true);
  });

  it("commits everything and publishes a new branch", async () => {
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-remote-"));
    run(remote, "init", "-q", "--bare");
    run(dir, "remote", "add", "origin", remote);
    fs.writeFileSync(path.join(dir, "c.txt"), "new\n");
    await expect(commit(dir, "  ")).rejects.toThrow(/Empty/);
    const { head } = await commit(dir, "add c", { all: true });
    expect((await status(dir))!.files).toEqual([]);
    await push(dir);
    expect(run(remote, "rev-parse", "main").trim()).toBe(head);
    const s = (await status(dir))!;
    expect(s.upstream).toBe("origin/main");
    expect(s.ahead).toBe(0);
  });

  it("gives a session its own worktree and branch, copying .worktreeinclude files", async () => {
    fs.mkdirSync(path.join(dir, "pkg"));
    fs.writeFileSync(path.join(dir, "pkg", "x.txt"), "x\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n");
    run(dir, "add", "-A");
    run(dir, "commit", "-q", "-m", "pkg");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(dir, ".worktreeinclude"), "# local files\n.env\n../escape\n");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-wt-"));
    const wt = await createWorktree(path.join(dir, "pkg"), base, "Fix the Login bug!");
    expect(wt.branch).toMatch(/^somnio\/fix-the-login-bug-[a-z0-9]+$/);
    expect(path.dirname(wt.root)).toBe(base);
    expect(wt.cwd).toBe(path.join(wt.root, "pkg"));
    expect(fs.readFileSync(path.join(wt.root, ".env"), "utf8")).toBe("SECRET=1\n");
    expect((await status(wt.cwd))!.branch).toBe(wt.branch);
    expect(run(dir, "branch", "--list", wt.branch).trim()).toContain(wt.branch);
    // Removed only while clean; the branch stays.
    fs.writeFileSync(path.join(wt.cwd, "x.txt"), "dirty\n");
    expect(await removeWorktree(wt)).toBe(false);
    fs.writeFileSync(path.join(wt.cwd, "x.txt"), "x\n");
    expect(await removeWorktree(wt)).toBe(true);
    expect(fs.existsSync(wt.root)).toBe(false);
    expect(run(dir, "branch", "--list", wt.branch)).toContain(wt.branch);
  });
});

describe("slug", () => {
  it("makes branch-safe names", () => {
    expect(slug("Add OAuth & refresh tokens: v2")).toBe("add-oauth-refresh-tokens-v2");
    expect(slug("***")).toBe("session");
    expect(slug("a".repeat(60))).toHaveLength(40);
  });
});

// A stand-in git on PATH (a shell script, so not on Windows) to drive git()'s own limits.
describe.skipIf(process.platform === "win32")("git() limits", () => {
  const withGit = async (script: string, fn: () => Promise<void>) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-fakegit-"));
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const prev = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${prev}`;
    try {
      await fn();
    } finally {
      process.env.PATH = prev;
    }
  };

  it("limits stdout and stderr each on their own, as execFile does", async () => {
    await withGit("printf 12345678; printf 12345678 >&2", async () => {
      expect(await git(os.tmpdir(), ["x"], { maxBuffer: 10 })).toBe("12345678");
      await expect(git(os.tmpdir(), ["x"], { maxBuffer: 5 })).rejects.toThrow(/12345678|maxBuffer/);
    });
  });

  it("stops timing a git that exited, while another program keeps its output open", async () => {
    const prevGrace = gitPipeGrace.ms;
    gitPipeGrace.ms = 400;
    try {
      // The holder keeps git's stdout open past the timeout; git itself answers at once.
      await withGit("(sleep 2) & printf done", async () => {
        expect(await git(os.tmpdir(), ["x"], { timeout: 150 })).toBe("done");
      });
    } finally {
      gitPipeGrace.ms = prevGrace;
    }
  });

  it("takes a timeout of 0 as none, as execFile does", async () => {
    await withGit("sleep 0.2; printf late", async () => {
      expect(await git(os.tmpdir(), ["x"], { timeout: 0 })).toBe("late");
    });
  });
});
