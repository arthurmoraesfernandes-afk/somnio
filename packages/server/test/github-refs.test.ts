import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import type { GithubSettings } from "@somnio/protocol";

import { GithubRefs } from "../src/github-refs.js";
import { GithubService } from "../src/github-service.js";
import { fakeGithub } from "./fixtures/fake-github.js";

function setup(settings: GithubSettings = {}) {
  const fake = fakeGithub();
  const gh = new GithubService({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "somnio-refs-")), settings: () => settings, fetch: fake.fetch, webBase: "https://github.com" });
  return { gh, fake, refs: new GithubRefs(gh) };
}
const lookups = (fake: ReturnType<typeof fakeGithub>) => fake.calls.filter((c) => /\/issues\/\d+$/.test(c.path)).length;

describe("GitHub refs", () => {
  it("asks nothing while Somnio is signed out", async () => {
    const { refs, fake } = setup();
    expect(await refs.lookup(["o/r#1"])).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("reads titles and states once, then from the cache", async () => {
    const { gh, refs, fake } = setup();
    await gh.auth.useToken("gho_test", "token");
    fake.state.pulls.push({ number: 2, title: "Second", state: "open", draft: true });
    fake.state.pulls.push({ number: 3, title: "Third", state: "closed" });
    fake.state.merged.push(3);
    fake.state.issues.push({ number: 7, title: "A bug", state: "closed" });
    const got = await refs.lookup(["o/r#1", "o/r#2", "o/r#3", "o/r#7", "o/r#99", "not a ref", 5, "o/r#1"]);
    expect(got).toEqual([
      { ref: "o/r#1", title: "First", state: "open", pr: true },
      { ref: "o/r#2", title: "Second", state: "draft", pr: true },
      { ref: "o/r#3", title: "Third", state: "merged", pr: true },
      { ref: "o/r#7", title: "A bug", state: "closed", pr: false },
    ]);
    const n = lookups(fake);
    expect(n).toBe(5);
    await refs.lookup(["o/r#1", "O/R#2"]);
    expect(lookups(fake)).toBe(n);
  });

  it("caps a request and skips repositories the rules hide", async () => {
    const { gh, refs, fake } = setup({ rules: [{ repo: "secret/*", access: "none" }] });
    await gh.auth.useToken("gho_test", "token");
    await refs.lookup(Array.from({ length: 50 }, (_, i) => `o/r#${i + 1}`));
    expect(lookups(fake)).toBe(20);
    expect(await refs.lookup(["secret/x#1"])).toEqual([]);
    expect(fake.calls.some((c) => c.path.startsWith("/repos/secret/"))).toBe(false);
  });

  it("asks the rules on every lookup, cached or not", async () => {
    const settings: GithubSettings = {};
    const { gh, refs } = setup(settings);
    await gh.auth.useToken("gho_test", "token");
    expect(await refs.lookup(["o/r#1"])).toHaveLength(1);
    settings.rules = [{ repo: "o/r", access: "none" }];
    expect(await refs.lookup(["o/r#1"])).toEqual([]);
  });

  it("follows no redirect, which could lead to a repository the rules hide", async () => {
    const { gh, refs, fake } = setup();
    await gh.auth.useToken("gho_test", "token");
    const inner = fake.fetch;
    const seen: (RequestRedirect | undefined)[] = [];
    (gh as unknown as { fetch: typeof fetch }).fetch = ((input: string, init: RequestInit = {}) => {
      if (String(input).includes("/repos/old/name/")) {
        seen.push(init.redirect);
        return Promise.resolve(new Response("", { status: 301, headers: { location: "https://api.github.com/repos/hidden/x/issues/1" } }));
      }
      return inner(input, init);
    }) as typeof fetch;
    expect(await refs.lookup(["old/name#1"])).toEqual([]);
    expect(seen).toEqual(["manual"]);
  });

  it("finds a folder's github.com remote, origin first", async () => {
    const { refs } = setup();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-refs-git-"));
    const run = (...a: string[]) => execFileSync("git", a, { cwd: dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
    run("init", "-q");
    expect(await refs.repoOf(dir)).toBeNull();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-refs-git-"));
    execFileSync("git", ["init", "-q"], { cwd: other });
    execFileSync("git", ["remote", "add", "upstream", "https://github.com/up/stream.git"], { cwd: other });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/app.git"], { cwd: other });
    expect(await refs.repoOf(other)).toBe("acme/app");
    expect(await refs.repoOf("")).toBeNull();
  });
});
