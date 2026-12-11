import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { GithubSettings, SessionSummary } from "@somnio/protocol";

import type { SecretProtector } from "../src/github-auth.js";
import { gitAccessEnv, parseCommands, pkt, refusal, repoOfPath } from "../src/github-git.js";
import { branchMatches, demand, policyFor, repoOfRemote } from "../src/github-rules.js";
import { GithubService } from "../src/github-service.js";
import { GithubTools } from "../src/github-tools.js";
import { fakeGithub } from "./fixtures/fake-github.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-gh-"));
const RUN = "ab".repeat(24);

function service(settings: GithubSettings = {}, opts: { protector?: SecretProtector; webBase?: string; pendingPolls?: number } = {}) {
  const fake = fakeGithub({ pendingPolls: opts.pendingPolls });
  const dataDir = tmp();
  const cfg = { current: settings };
  const gh = new GithubService({ dataDir, settings: () => cfg.current, fetch: fake.fetch, protector: opts.protector, webBase: opts.webBase ?? "https://github.com" });
  gh.callerOf = (t) => (t === RUN ? "s_1" : undefined);
  gh.sessionOf = (id) => (id === "s_1" ? ({ id, agentId: "codex" } as SessionSummary) : undefined);
  return { gh, fake, dataDir, cfg };
}

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
function listen(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
}

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>, input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd, env, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
    if (input !== undefined) child.stdin!.end(input);
  });
}

/** A clean environment for git: no system or global config of this machine. */
function gitEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string" && !k.startsWith("GIT_")) env[k] = v;
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extra };
}

describe("GitHub rules", () => {
  it("picks the most specific rule and defaults to full access", () => {
    const rules = [{ repo: "*", access: "read" as const }, { repo: "acme/*", access: "write" as const, merge: false }, { repo: "acme/site", access: "none" as const }];
    expect(policyFor(undefined, "x/y")).toEqual({ access: "write", merge: true, protected: [] });
    expect(policyFor(rules, "x/y").access).toBe("read");
    expect(policyFor(rules, "ACME/api")).toMatchObject({ access: "write", merge: false });
    expect(policyFor(rules, "acme/site").access).toBe("none");
  });

  it("matches branch patterns and refuses what the policy forbids", () => {
    expect(branchMatches("main", "refs/heads/main")).toBe(true);
    expect(branchMatches("release/*", "release/1.0")).toBe(true);
    expect(branchMatches("release/*", "release/1/x")).toBe(false);
    expect(branchMatches("release/**", "release/1/x")).toBe(true);
    const p = { access: "write" as const, merge: false, protected: ["main"] };
    expect(() => demand(p, "o/r", "write", "feat")).not.toThrow();
    expect(() => demand(p, "o/r", "write", "main")).toThrow(/protected/);
    expect(() => demand(p, "o/r", "merge")).toThrow(/merging/);
    expect(() => demand({ ...p, access: "read" }, "o/r", "write")).toThrow(/read-only/);
    expect(() => demand({ ...p, access: "read" }, "o/r", "read", "main")).not.toThrow();
  });

  it("reads owner/name from remotes and paths", () => {
    expect(repoOfRemote("https://github.com/o/r.git")).toBe("o/r");
    expect(repoOfRemote("git@github.com:o/r.git")).toBe("o/r");
    expect(repoOfRemote("ssh://git@github.com/o/r")).toBe("o/r");
    expect(repoOfRemote("https://gitlab.com/o/r.git")).toBeUndefined();
    expect(repoOfPath("o/r.git/info/refs")).toBe("o/r");
    expect(repoOfPath("o/r.git")).toBe("o/r");
  });
});

describe("GitHub sign-in", () => {
  it("keeps a checked token outside every vendor home, readable only by the user", async () => {
    const { gh, dataDir } = service();
    await expect(gh.auth.useToken("nope", "token")).rejects.toThrow(/rejected/);
    const account = await gh.auth.useToken("gho_test", "token");
    expect(account).toMatchObject({ login: "octo", source: "token", scopes: ["repo", "workflow"], encrypted: false });
    const file = path.join(dataDir, "github", "credentials.json");
    expect(fs.existsSync(file)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o077).toBe(0);
    gh.auth.signOut();
    expect(gh.auth.token()).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("encrypts the token with the OS keychain when one is offered", async () => {
    const protector: SecretProtector = { available: () => true, encrypt: (s) => Buffer.from(s).reverse(), decrypt: (b) => Buffer.from(b).reverse().toString() };
    const { gh, dataDir, cfg } = service({}, { protector });
    await gh.auth.useToken("gho_test", "token");
    const bin = path.join(dataDir, "github", "credentials.bin");
    expect(fs.readFileSync(bin).includes(Buffer.from("gho_test"))).toBe(false);
    const again = new GithubService({ dataDir, settings: () => cfg.current, protector });
    expect(again.auth.token()).toBe("gho_test");
    expect(again.auth.account()?.encrypted).toBe(true);
  });

  it("signs in with GitHub's device flow", async () => {
    const { gh, fake } = service({ clientId: "Iv1.test" }, { pendingPolls: 1 });
    expect(gh.status().deviceFlow).toBe(true);
    const done = new Promise<Error | undefined>((resolve) => void gh.auth.startDeviceFlow(gh.clientId(), resolve).then((code) => expect(code).toMatchObject({ userCode: "ABCD-1234", verificationUri: "https://github.com/login/device" })));
    expect(await done).toBeUndefined();
    expect(gh.auth.account()).toMatchObject({ login: "octo", source: "device" });
    expect(fake.state.devicePolls).toBe(2);
    expect(fake.calls.find((c) => c.path === "/login/device/code")?.body).toMatchObject({ client_id: "Iv1.test" });
  }, 10_000);
});

describe("GitHub in local sessions", () => {
  it("adds git and gh access only while signed in, after the person's own variables", async () => {
    const { gh, cfg } = service();
    expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN)).toEqual({});
    await gh.auth.useToken("gho_test", "token");
    const env = gh.sessionEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "me" }, "http://127.0.0.1:1", RUN);
    expect(env.GIT_CONFIG_COUNT).toBe("7");
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_1).toBe("credential.https://github.com.helper");
    expect(env.GIT_CONFIG_VALUE_1).toBe("");
    expect(env.GIT_CONFIG_KEY_4).toBe(`url.http://127.0.0.1:1/git/${RUN}/.pushInsteadOf`);
    expect(env.GH_TOKEN).toBe("gho_test");
    expect(gh.sessionEnv({ GH_TOKEN: "mine" }, "http://127.0.0.1:1", RUN).GH_TOKEN).toBeUndefined();
    cfg.current = { ghToken: false };
    expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN).GH_TOKEN).toBeUndefined();
    cfg.current = { sessions: false };
    expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN)).toEqual({});
  });

  it("answers git's credential helper for allowed repositories and logs the grant", async () => {
    const { gh, cfg } = service({ rules: [{ repo: "o/secret", access: "none" }] });
    await gh.auth.useToken("gho_test", "token");
    const base = await listen((req, res) => void gh.gateway.handle(req, res, new URL(req.url!, "http://x").pathname));
    const home = tmp();
    const env = gitEnv(home, gitAccessEnv({}, base, RUN));
    const ok = await run("git", ["credential", "fill"], home, env, "protocol=https\nhost=github.com\npath=o/r.git\n\n");
    expect(ok.stdout).toContain("password=gho_test");
    expect(ok.stdout).toContain("username=x-access-token");
    const denied = await run("git", ["credential", "fill"], home, env, "protocol=https\nhost=github.com\npath=o/secret.git\n\n");
    expect(denied.stdout).not.toContain("gho_test");
    const other = await run("git", ["credential", "fill"], home, env, "protocol=https\nhost=example.com\n\n");
    expect(other.stdout).not.toContain("gho_test");
    const log = gh.auditLog();
    expect(log.find((e) => e.repo === "o/r")).toMatchObject({ action: "git-credential", ok: true, sessionId: "s_1", agentId: "codex" });
    expect(log.find((e) => e.repo === "o/secret")).toMatchObject({ ok: false });
    cfg.current = {};
  }, 30_000);

  it("reads ref updates and refuses in the client's framing", () => {
    const z = "0".repeat(40);
    const a = "a".repeat(40);
    const body = Buffer.concat([pkt(`${z} ${a} refs/heads/main\0report-status side-band-64k\n`), pkt(`${z} ${a} refs/heads/feat\n`), Buffer.from("0000PACK")]);
    const parsed = parseCommands(body);
    expect(parsed).toEqual({ done: true, caps: ["report-status", "side-band-64k"], updates: [{ old: z, new: a, ref: "refs/heads/main" }, { old: z, new: a, ref: "refs/heads/feat" }] });
    expect(parseCommands(body.subarray(0, 30)).done).toBe(false);
    const plain = refusal(parsed.updates, ["report-status"], "no").toString();
    expect(plain).toContain("unpack ok");
    expect(plain).toContain("ng refs/heads/main no");
    expect(refusal(parsed.updates, parsed.caps, "no")[4]).toBe(2);
  });

  it("sends a real git push through Somnio's gateway: protected branches refused, others forwarded with Somnio's token", async () => {
    const seen: { method: string; url: string; auth?: string }[] = [];
    const upstream = await listen((req, res) => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization });
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/x-git-receive-pack-advertisement" });
        res.end(Buffer.concat([pkt("# service=git-receive-pack\n"), Buffer.from("0000"), pkt(`${"0".repeat(40)} capabilities^{}\0report-status side-band-64k delete-refs ofs-delta agent=fake\n`), Buffer.from("0000")]));
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
        res.end(Buffer.concat([pkt(Buffer.concat([Buffer.from([1]), pkt("unpack ok\n"), pkt("ok refs/heads/feat\n"), Buffer.from("0000")])), Buffer.from("0000")]));
      });
    });
    const { gh } = service({ rules: [{ repo: "o/r", protected: ["main"] }] }, { webBase: upstream });
    await gh.auth.useToken("gho_test", "token");
    const base = await listen((req, res) => void gh.gateway.handle(req, res, new URL(req.url!, "http://x").pathname));
    const home = tmp();
    const repo = path.join(home, "repo");
    const env = gitEnv(home, gitAccessEnv({}, base, RUN));
    expect((await run("git", ["init", "-q", "-b", "main", repo], home, env)).code).toBe(0);
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    await run("git", ["add", "."], repo, env);
    expect((await run("git", ["commit", "-qm", "a"], repo, env)).code).toBe(0);
    await run("git", ["remote", "add", "origin", "https://github.com/o/r.git"], repo, env);

    const refused = await run("git", ["push", "origin", "main"], repo, env);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/main is protected in Somnio's GitHub rules/);
    expect(seen.filter((s) => s.method === "POST")).toHaveLength(0);

    const pushed = await run("git", ["push", "origin", "main:feat"], repo, env);
    expect(pushed.code).toBe(0);
    const post = seen.find((s) => s.method === "POST")!;
    expect(post.url).toBe("/o/r.git/git-receive-pack");
    expect(post.auth).toBe(`Basic ${Buffer.from("x-access-token:gho_test").toString("base64")}`);
    const pushes = gh.auditLog().filter((e) => e.action === "git-push");
    expect(pushes.map((e) => [e.target, e.ok])).toEqual([["feat", true], ["main", false]]);

    // An unknown run token gets nothing.
    const bad = await fetch(`${base}/git/${"cd".repeat(24)}/o/r.git/info/refs?service=git-receive-pack`);
    expect(bad.status).toBe(401);
  }, 60_000);
});

describe("Somnio's GitHub tools", () => {
  async function tools(settings: GithubSettings = {}) {
    const s = service(settings);
    const t = new GithubTools(s.gh);
    expect(t.tools()).toEqual([]);
    await s.gh.auth.useToken("gho_test", "token");
    return { ...s, t };
  }

  it("works on pull requests, checks and logs, and logs each call with its session", async () => {
    const { t, fake, gh } = await tools();
    expect(t.tools().map((x) => x.name)).toContain("github_pr_create");
    const created = JSON.parse(await t.call("s_1", "github_pr_create", { repo: "o/r", title: "Add", head: "feat", draft: true }));
    expect(created).toMatchObject({ number: 2, base: "main", head: "feat", draft: true });
    await t.call("s_1", "github_pr_update", { repo: "o/r", number: 2, draft: false });
    expect(fake.calls.find((c) => c.path === "/graphql")?.body.query).toContain("markPullRequestReadyForReview");
    await t.call("s_1", "github_comment", { repo: "o/r", number: 2, body: "hi" });
    expect(fake.state.comments).toEqual([{ number: 2, body: "hi" }]);
    const checks = JSON.parse(await t.call("s_1", "github_checks", { repo: "o/r", number: 1 }));
    expect(checks).toMatchObject({ summary: "fail", checks: [{ name: "test", state: "fail", job_id: 77 }, { name: "lint", state: "pending" }] });
    const log = await t.call("s_1", "github_ci_log", { repo: "o/r", job_id: 77, lines: 2 });
    expect(log).toBe("[498 earlier lines left out]\nline 499\nline 500");
    expect(JSON.parse(await t.call("s_1", "github_issues", { repo: "o/r" }))).toEqual([]);
    expect(JSON.parse(await t.call("s_1", "github_merge", { repo: "o/r", number: 1, method: "squash" }))).toMatchObject({ merged: true });
    const entries = gh.auditLog();
    expect(entries[0]).toMatchObject({ action: "github_merge", repo: "o/r", target: "#1", ok: true, sessionId: "s_1", agentId: "codex" });
    expect(entries.find((e) => e.action === "github_pr_create")?.target).toBe("#2");
  });

  it("follows the person's rules: read-only, no merging, protected branches", async () => {
    const { t, fake, gh } = await tools({ rules: [{ repo: "o/ro", access: "read" }, { repo: "o/r", merge: false, protected: ["main"] }, { repo: "o/hidden", access: "none" }] });
    await expect(t.call("s_1", "github_pr_create", { repo: "o/ro", title: "x", head: "feat" })).rejects.toThrow(/read-only/);
    expect(JSON.parse(await t.call("s_1", "github_prs", { repo: "o/ro" }))).toHaveLength(1);
    await expect(t.call("s_1", "github_repo", { repo: "o/hidden" })).rejects.toThrow(/no access/);
    await expect(t.call("s_1", "github_merge", { repo: "o/r", number: 1 })).rejects.toThrow(/merging/);
    await expect(t.call("s_1", "github_commit", { repo: "o/r", branch: "main", message: "m", files: [{ path: "a", content: "a" }] })).rejects.toThrow(/protected/);
    await expect(t.call("s_1", "github_api", { method: "PUT", path: "/repos/o/r/pulls/1/merge" })).rejects.toThrow(/merging/);
    await expect(t.call("s_1", "github_api", { method: "PATCH", path: "/repos/o/r/git/refs/heads/main", body: { sha: "x" } })).rejects.toThrow(/protected/);
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/ro/labels", body: { name: "x" } })).rejects.toThrow(/read-only/);
    expect(await t.call("s_1", "github_api", { method: "GET", path: "/repos/o/ro/labels" })).toContain("bug");
    await expect(t.call("s_1", "github_api", { method: "GET", path: "https://evil.test/x" })).rejects.toThrow(/path/);
    expect(fake.state.merged).toEqual([]);
    expect(gh.auditLog().filter((e) => !e.ok).length).toBeGreaterThanOrEqual(7);
  });

  it("commits files straight to a new branch for cloud sessions", async () => {
    const { t, fake } = await tools();
    const r = JSON.parse(await t.call("s_1", "github_commit", { repo: "o/r", branch: "cloud/fix", message: "Fix", files: [{ path: "src/a.ts", content: "x" }, { path: "old.txt", delete: true }] }));
    expect(r).toMatchObject({ branch: "cloud/fix", sha: "2".repeat(40), created: true });
    expect(fake.state.refs["cloud/fix"]).toBe("2".repeat(40));
    expect(fake.calls.find((c) => c.path.endsWith("/git/trees"))?.body.tree).toEqual([
      { path: "src/a.ts", mode: "100644", type: "blob", sha: "f".repeat(40) },
      { path: "old.txt", mode: "100644", type: "blob", sha: null },
    ]);
  });
});
