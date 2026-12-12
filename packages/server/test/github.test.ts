import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import type { GithubSettings, SessionSummary } from "@somnio/protocol";

import type { SecretProtector } from "../src/github-auth.js";
import { advertiseNoThin, GITHUB_PREFIXES, MAX_COMMANDS, parseCommands, pkt, refusal, repoOfPath, RUN_HEADER } from "../src/github-git.js";
import { branchMatches, demand, isWorkflowPath, policyFor, repoOfRemote, validBranch } from "../src/github-rules.js";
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

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>, input?: string | Buffer): Promise<{ code: number; stdout: string; stderr: string }> {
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

  it("checks branch names like git's check-ref-format and finds workflow paths", () => {
    for (const ok of ["main", "feat/x", "release/1.2", "a-b_c", "x@y"]) expect(validBranch(ok)).toBe(true);
    for (const bad of ["", "x/../main", "..", "../main", "/main", "main/", "a//b", ".hidden", "a/.b", "a.lock", "a/b.lock", "a.", "-x", "@", "a@{1}", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "a\u0001", "a\u007f", "x/%2e%2e"])
      expect(validBranch(bad), bad).toBe(bad === "x/%2e%2e");
    for (const w of [".github/workflows/ci.yml", ".GitHub/Workflows/x.yaml", "./.github//workflows/x", ".github", ".github/workflows", "a/../.github/workflows/x", ".github\\workflows\\x"]) expect(isWorkflowPath(w), w).toBe(true);
    for (const n of [".github/CODEOWNERS", "src/.github/workflows/x", "docs/workflows/x"]) expect(isWorkflowPath(n), n).toBe(false);
  });

  it("reads owner/name from remotes and paths", () => {
    expect(repoOfRemote("https://github.com/o/r.git")).toBe("o/r");
    expect(repoOfRemote("git@github.com:o/r.git")).toBe("o/r");
    expect(repoOfRemote("ssh://git@github.com/o/r")).toBe("o/r");
    expect(repoOfRemote("https://gitlab.com/o/r.git")).toBeUndefined();
    expect(repoOfPath("o/r.git/info/refs")).toBe("o/r");
    expect(repoOfPath("o/r.git")).toBe("o/r");
    expect(repoOfPath("o/..")).toBeUndefined();
    expect(repoOfPath("../r")).toBeUndefined();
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

const Z = "0".repeat(40);
const A = "a".repeat(40);
const cmd = (ref: string, caps = "") => pkt(`${Z} ${A} ${ref}${caps ? `\0${caps}` : ""}\n`);

/** A fake github.com for git's smart HTTP: advertises one ref for fetches, accepts every push, records what it got. */
async function fakeGitHost() {
  const seen: { method: string; url: string; auth?: string; run?: string; encoding?: string; body: Buffer }[] = [];
  /** Branches the fake receive-pack advertises (name to commit id). */
  const heads: Record<string, string> = {};
  const url = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, run: req.headers["x-somnio-run"] as string | undefined, encoding: req.headers["content-encoding"] as string | undefined, body: Buffer.concat(chunks) });
      if (req.method === "GET" && req.url!.endsWith("service=git-upload-pack")) {
        res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
        res.end(Buffer.concat([pkt("# service=git-upload-pack\n"), Buffer.from("0000"), pkt(`${A} HEAD\0multi_ack ofs-delta symref=HEAD:refs/heads/main agent=fake\n`), pkt(`${A} refs/heads/main\n`), Buffer.from("0000")]));
      } else if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/x-git-receive-pack-advertisement" });
        const caps = "report-status side-band-64k delete-refs ofs-delta agent=fake";
        const refs = Object.entries(heads).map(([b, id], i) => pkt(`${id} refs/heads/${b}${i ? "" : `\0${caps}`}\n`));
        res.end(Buffer.concat([pkt("# service=git-receive-pack\n"), Buffer.from("0000"), ...(refs.length ? refs : [pkt(`${Z} capabilities^{}\0${caps}\n`)]), Buffer.from("0000")]));
      } else {
        const refs = parseCommands(Buffer.concat(chunks)).updates.map((u) => u.ref);
        res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
        res.end(Buffer.concat([pkt(Buffer.concat([Buffer.from([1]), pkt("unpack ok\n"), ...refs.map((r) => pkt(`ok ${r}\n`)), Buffer.from("0000")])), Buffer.from("0000")]));
      }
    });
  });
  return { url, seen, heads, posts: () => seen.filter((s) => s.method === "POST") };
}

async function gatewayFor(settings: GithubSettings) {
  const host = await fakeGitHost();
  const s = service(settings, { webBase: host.url });
  await s.gh.auth.useToken("gho_test", "token");
  const base = await listen((req, res) => void s.gh.gateway.handle(req, res, new URL(req.url!, "http://x").pathname));
  s.gh.base = () => base;
  const post = (repo: string, body: Buffer, headers: Record<string, string> = {}) =>
    fetch(`${base}/git/${repo}.git/git-receive-pack`, { method: "POST", headers: { [RUN_HEADER]: RUN, "content-type": "application/x-git-receive-pack-request", ...headers }, body: new Uint8Array(body) });
  return { ...s, host, base, post };
}

/** A repository with one commit whose origin is https://github.com/o/r.git. */
async function checkout(home: string, env: Record<string, string>): Promise<string> {
  const repo = path.join(home, "repo");
  expect((await run("git", ["init", "-q", "-b", "main", repo], home, env)).code).toBe(0);
  fs.writeFileSync(path.join(repo, "a.txt"), "a");
  await run("git", ["add", "."], repo, env);
  expect((await run("git", ["commit", "-qm", "a"], repo, env)).code).toBe(0);
  await run("git", ["remote", "add", "origin", "https://github.com/o/r.git"], repo, env);
  return repo;
}

describe("GitHub in local sessions", () => {
  it("adds the gateway and gh access only while signed in, after the person's own variables, with no Somnio token in git's config", async () => {
    const { gh, cfg } = service();
    expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN)).toEqual({});
    await gh.auth.useToken("gho_test", "token");
    const env = gh.sessionEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "me" }, "http://127.0.0.1:1", RUN);
    expect(env.GIT_CONFIG_COUNT).toBe(String(1 + 2 + GITHUB_PREFIXES.length));
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_1).toBe("credential.https://github.com.helper");
    expect(env.GIT_CONFIG_VALUE_1).toBe("");
    // The run token rides in a header for the gateway's URL only, never in a URL.
    expect(env.GIT_CONFIG_KEY_2).toBe("http.http://127.0.0.1:1/git/.extraHeader");
    expect(env.GIT_CONFIG_VALUE_2).toBe(`${RUN_HEADER}: ${RUN}`);
    expect(env.GIT_CONFIG_KEY_3).toBe("url.http://127.0.0.1:1/git/.insteadOf");
    const gitVars = Object.entries(env).filter(([k]) => k.startsWith("GIT_"));
    expect(gitVars.some(([k, v]) => k.includes("gho_test") || v.includes("gho_test"))).toBe(false);
    expect(gitVars.some(([k]) => k.includes(RUN))).toBe(false);
    expect(env.GH_TOKEN).toBe("gho_test");
    expect(gh.sessionEnv({ GH_TOKEN: "mine" }, "http://127.0.0.1:1", RUN).GH_TOKEN).toBeUndefined();
    cfg.current = { ghToken: false };
    expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN).GH_TOKEN).toBeUndefined();
    // Any rule that limits anything withholds GH_TOKEN, whatever the toggle says.
    for (const rule of [{ repo: "o/r", protected: ["main"] }, { repo: "o/*", merge: false }, { repo: "*", access: "read" as const }, { repo: "o/h", access: "none" as const }]) {
      cfg.current = { ghToken: true, rules: [rule] };
      expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN).GH_TOKEN).toBeUndefined();
      expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN).GIT_CONFIG_COUNT).toBeDefined();
    }
    cfg.current = { rules: [{ repo: "*", access: "write" }] };
    expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN).GH_TOKEN).toBe("gho_test");
    cfg.current = { sessions: false };
    expect(gh.sessionEnv({}, "http://127.0.0.1:1", RUN)).toEqual({});
  });

  it("gives git no GitHub credential and rewrites every github.com URL form to the gateway", async () => {
    const { gh, base } = await gatewayFor({});
    const home = tmp();
    const env = gitEnv(home, gh.sessionEnv({}, base, RUN));
    for (const input of ["protocol=https\nhost=github.com\npath=o/r.git\n\n", "protocol=https\nhost=github.com\n\n", "protocol=https\nhost=github.com\nusername=x\n\n"]) {
      const r = await run("git", ["credential", "fill"], home, env, input);
      expect(r.stdout).not.toContain("password=");
      expect(r.stdout + r.stderr).not.toContain("gho_test");
    }
    for (const form of ["https://github.com/o/r.git", "https://github.com:443/o/r.git", "https://github.com./o/r.git", "http://github.com/o/r.git", "git@github.com:o/r.git", "ssh://git@github.com/o/r.git", "ssh://git@github.com:22/o/r.git", "https://git@github.com/o/r.git"]) {
      expect((await run("git", ["ls-remote", "--get-url", form], home, env)).stdout.trim()).toBe(`${base}/git/o/r.git`);
    }
  }, 30_000);

  it("serves fetches through the gateway under the read rules, with Somnio's token only on the way to GitHub", async () => {
    const { gh, base, host } = await gatewayFor({ rules: [{ repo: "o/secret", access: "none" }, { repo: "o/ro", access: "read" }] });
    const home = tmp();
    const env = gitEnv(home, gh.sessionEnv({}, base, RUN));
    const ok = await run("git", ["ls-remote", "https://github.com/o/ro.git"], home, env);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain(`${A}\trefs/heads/main`);
    const up = host.seen.find((s) => s.url === "/o/ro.git/info/refs?service=git-upload-pack")!;
    expect(up.auth).toBe(`Basic ${Buffer.from("x-access-token:gho_test").toString("base64")}`);
    expect(up.run).toBeUndefined();
    const denied = await run("git", ["ls-remote", "git@github.com:o/secret.git"], home, env);
    expect(denied.code).not.toBe(0);
    expect(denied.stderr).toMatch(/not available in Somnio's GitHub rules/);
    expect(host.seen.some((s) => s.url.startsWith("/o/secret"))).toBe(false);
    // Without the session's header the gateway answers nothing.
    expect((await fetch(`${base}/git/o/ro.git/info/refs?service=git-upload-pack`)).status).toBe(403);
    expect((await fetch(`${base}/git/o/ro.git/info/refs?service=git-upload-pack`, { headers: { [RUN_HEADER]: "cd".repeat(24) } })).status).toBe(403);
    // Paths that aren't one repository's smart HTTP are not served.
    for (const p of ["o/r%2Fx/r.git/info/refs?service=git-upload-pack", "o/r.git/info/refs?service=git-foo", "o/r.git/objects/info/packs", "o/r.git/HEAD"]) expect((await fetch(`${base}/git/${p}`, { headers: { [RUN_HEADER]: RUN } })).status).toBe(404);
    const log = gh.auditLog();
    expect(log.find((e) => e.repo === "o/ro")).toMatchObject({ action: "git-fetch", ok: true, sessionId: "s_1", agentId: "codex" });
    expect(log.find((e) => e.repo === "o/secret")).toMatchObject({ action: "git-fetch", ok: false });
  }, 30_000);

  it("reads ref updates strictly and refuses in the client's framing", () => {
    const body = Buffer.concat([cmd("refs/heads/main", "report-status side-band-64k"), cmd("refs/heads/feat"), Buffer.from("0000PACK")]);
    const parsed = parseCommands(body);
    expect(parsed).toMatchObject({ done: true, caps: ["report-status", "side-band-64k"], updates: [{ old: Z, new: A, ref: "refs/heads/main" }, { old: Z, new: A, ref: "refs/heads/feat" }] });
    expect(parsed.bad).toBeUndefined();
    expect(parseCommands(body.subarray(0, 30)).done).toBe(false);
    expect(parseCommands(body.subarray(0, 30)).bad).toBeUndefined();
    expect(parseCommands(Buffer.concat([pkt(`shallow ${A}\n`), cmd("refs/heads/x"), Buffer.from("0000")])).done).toBe(true);
    expect(parseCommands(Buffer.concat([cmd("refs/heads/feat"), Buffer.from("zzzz"), cmd("refs/heads/main"), Buffer.from("0000")])).bad).toBe("malformed packet");
    expect(parseCommands(Buffer.concat([cmd("refs/heads/feat"), Buffer.from("0003"), Buffer.from("0000")])).bad).toBe("malformed packet");
    expect(parseCommands(Buffer.concat([cmd("refs/heads/feat"), pkt("garbage\n"), Buffer.from("0000")])).bad).toBe("malformed command");
    expect(parseCommands(Buffer.concat([pkt("push-cert\0report-status\n"), Buffer.from("0000")])).bad).toMatch(/signed pushes/);
    const plain = refusal(parsed.updates, ["report-status"], "no").toString();
    expect(plain).toContain("unpack ok");
    expect(plain).toContain("ng refs/heads/main no");
    expect(refusal(parsed.updates, parsed.caps, "no")[4]).toBe(2);
  });

  it("sends a real git push through Somnio's gateway: protected branches refused, others forwarded, no run token in git's output", async () => {
    const { gh, base, host } = await gatewayFor({ rules: [{ repo: "o/r", protected: ["main"] }] });
    const home = tmp();
    const env = gitEnv(home, gh.sessionEnv({}, base, RUN));
    const repo = await checkout(home, env);

    const refused = await run("git", ["push", "origin", "main"], repo, env);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/main is protected in Somnio's GitHub rules/);
    expect(host.posts()).toHaveLength(0);

    const pushed = await run("git", ["push", "origin", "main:feat"], repo, env);
    expect(pushed.code).toBe(0);
    expect(pushed.stderr).toContain(`To ${base}/git/o/r.git`);
    expect(pushed.stdout + pushed.stderr + refused.stderr).not.toContain(RUN);
    const post = host.posts()[0];
    expect(post.url).toBe("/o/r.git/git-receive-pack");
    expect(post.auth).toBe(`Basic ${Buffer.from("x-access-token:gho_test").toString("base64")}`);
    expect(post.run).toBeUndefined();
    const pushes = gh.auditLog().filter((e) => e.action === "git-push");
    expect(pushes.map((e) => [e.target, e.ok])).toEqual([["feat", true], ["main", false]]);
  }, 60_000);

  it("asks for whole packs and refuses pushes that change workflows where branches are protected", async () => {
    expect(advertiseNoThin(Buffer.concat([pkt("# service=git-receive-pack\n"), Buffer.from("0000"), pkt(`${A} refs/heads/main\0report-status ofs-delta\n`), pkt(`${A} refs/heads/x\n`), Buffer.from("0000")])).toString()).toBe(
      Buffer.concat([pkt("# service=git-receive-pack\n"), Buffer.from("0000"), pkt(`${A} refs/heads/main\0report-status ofs-delta no-thin\n`), pkt(`${A} refs/heads/x\n`), Buffer.from("0000")]).toString(),
    );
    const { gh, base, host, post, fake } = await gatewayFor({ rules: [{ repo: "o/r", protected: ["main"] }] });
    const home = tmp();
    const env = gitEnv(home, gh.sessionEnv({}, base, RUN));
    const repo = await checkout(home, env);
    const big = Array.from({ length: 2000 }, (_, i) => `line ${i} of a file long enough to be sent as a delta`).join("\n");
    fs.writeFileSync(path.join(repo, "a.txt"), big);
    await run("git", ["commit", "-qam", "big"], repo, env);
    const c1 = (await run("git", ["rev-parse", "HEAD"], repo, env)).stdout.trim();
    host.heads.main = c1;
    fs.writeFileSync(path.join(repo, "a.txt"), `${big}\nmore`);
    await run("git", ["commit", "-qam", "more"], repo, env);
    const c2 = (await run("git", ["rev-parse", "HEAD"], repo, env)).stdout.trim();

    // An ordinary change goes through, as a whole pack (no deltas against GitHub's objects).
    const ok = await run("git", ["push", "origin", "HEAD:feat"], repo, env);
    expect(ok.code, ok.stderr).toBe(0);
    const sent = host.posts()[0].body;
    const scratch = path.join(tmp(), "s.git");
    await run("git", ["init", "--bare", "-q", scratch], home, env);
    const indexed = await run("git", [`--git-dir=${scratch}`, "index-pack", "--stdin"], home, env, sent.subarray(parseCommands(sent).length));
    expect(indexed.code, indexed.stderr).toBe(0);

    // Adding or changing a workflow is refused, on any branch.
    fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "workflows", "x.yml"), "on: push\n");
    await run("git", ["add", "."], repo, env);
    await run("git", ["commit", "-qm", "wf"], repo, env);
    const wf = await run("git", ["push", "origin", "HEAD:other"], repo, env);
    expect(wf.code).not.toBe(0);
    expect(wf.stderr).toMatch(/may not change \.github\/workflows/);
    expect(host.posts()).toHaveLength(1);

    // A thin pack, from a client that ignores no-thin, can't be read whole: refused.
    const thin = await new Promise<Buffer>((resolve) => {
      const child = execFile("git", ["pack-objects", "--thin", "--stdout", "--revs"], { cwd: repo, env, encoding: "buffer" }, (_e, stdout) => resolve(stdout as unknown as Buffer));
      child.stdin!.end(`${c2}\n^${c1}\n`);
    });
    const r = await post("o/r", Buffer.concat([pkt(`${c1} ${c2} refs/heads/thin\0report-status\n`), Buffer.from("0000"), thin]));
    expect(Buffer.from(await r.arrayBuffer()).toString()).toMatch(/could not read the pack/);
    expect(host.posts()).toHaveLength(1);

    // A ref pointed at a commit GitHub has from a fork, with other workflows, carries nothing in
    // its pack, and is refused all the same; one without workflows goes through.
    const fork = "f1".padEnd(40, "0");
    fake.state.commitTrees[fork] = "7".repeat(40);
    fake.state.trees["7".repeat(40)] = [{ path: ".github", type: "tree", sha: "8".repeat(40) }];
    fake.state.trees["8".repeat(40)] = [{ path: "workflows", type: "tree", sha: "9".repeat(40) }];
    const head = Buffer.from("PACK\0\0\0\x02\0\0\0\0", "latin1");
    const empty = Buffer.concat([head, createHash("sha1").update(head).digest()]);
    const forked = await post("o/r", Buffer.concat([pkt(`${Z} ${fork} refs/heads/fork\0report-status\n`), Buffer.from("0000"), empty]));
    expect(Buffer.from(await forked.arrayBuffer()).toString()).toMatch(/fork may not get \.github\/workflows different/);
    expect(host.posts()).toHaveLength(1);
    const plain = await post("o/r", Buffer.concat([pkt(`${Z} ${"f3".padEnd(40, "0")} refs/heads/plain\0report-status\n`), Buffer.from("0000"), empty]));
    expect(Buffer.from(await plain.arrayBuffer()).toString()).toContain("ok refs/heads/plain");
    expect(host.posts()).toHaveLength(2);

    // Without such rules, workflows go through and the advertisement is GitHub's own.
    const free = await gatewayFor({});
    const env2 = gitEnv(home, free.gh.sessionEnv({}, free.base, RUN));
    const pushed = await run("git", ["push", "origin", "HEAD:other"], repo, env2);
    expect(pushed.code, pushed.stderr).toBe(0);
  }, 60_000);

  it("refuses a push whose ref updates it can't read to the end", async () => {
    const { post, host } = await gatewayFor({ rules: [{ repo: "o/r", protected: ["main"] }] });
    // No flush packet: the list never ends.
    let r = await post("o/r", cmd("refs/heads/main", "report-status"));
    expect(r.status).toBe(400);
    expect(await r.text()).toMatch(/incomplete request/);
    // A bad packet length hides the protected branch behind it.
    r = await post("o/r", Buffer.concat([cmd("refs/heads/feat", "report-status"), Buffer.from("zzzz"), cmd("refs/heads/main"), Buffer.from("0000")]));
    expect(r.status).toBe(400);
    // More than 1 MB of updates without an end.
    const many = Buffer.concat(Array.from({ length: 12_000 }, (_, i) => cmd(`refs/heads/f${i}`, i ? "" : "report-status")));
    expect(many.length).toBeGreaterThan(MAX_COMMANDS);
    r = await post("o/r", many);
    expect(r.status).toBe(400);
    expect(await r.text()).toMatch(/too many ref updates/);
    expect(host.posts()).toHaveLength(0);
  }, 30_000);

  it("checks every receive-pack request for write access and reads compressed pushes", async () => {
    const { post, host, gh } = await gatewayFor({ rules: [{ repo: "o/ro", access: "read" }, { repo: "o/r", protected: ["main"] }] });
    const zip = (b: Buffer) => zlib.gzipSync(b);
    // An empty pack: header, version 2, no objects, and its SHA-1.
    const head = Buffer.from("PACK\0\0\0\x02\0\0\0\0", "latin1");
    const empty = Buffer.concat([head, createHash("sha1").update(head).digest()]);
    const feat = Buffer.concat([cmd("refs/heads/feat", "report-status"), Buffer.from("0000"), empty]);
    // Read-only: refused before the body is looked at, compressed or not.
    expect((await post("o/ro", zip(feat), { "content-encoding": "gzip" })).status).toBe(403);
    expect((await post("o/ro", feat)).status).toBe(403);
    expect((await post("o/r", feat, { "content-encoding": "br" })).status).toBe(415);
    // A compressed push to a protected branch is read and refused.
    const main = await post("o/r", zip(Buffer.concat([cmd("refs/heads/main", "report-status"), Buffer.from("0000PACK")])), { "content-encoding": "gzip" });
    expect(Buffer.from(await main.arrayBuffer()).toString()).toContain("ng refs/heads/main main is protected");
    expect(host.posts()).toHaveLength(0);
    // An allowed one goes on decompressed.
    const ok = await post("o/r", zip(feat), { "content-encoding": "gzip" });
    expect(ok.status).toBe(200);
    expect(host.posts()).toHaveLength(1);
    expect(host.posts()[0].encoding).toBeUndefined();
    expect(host.posts()[0].body.equals(feat)).toBe(true);
    expect(gh.auditLog().filter((e) => e.action === "git-push" && e.repo === "o/ro" && !e.ok)).toHaveLength(2);
  }, 30_000);
});

describe("github_push", () => {
  it("pushes through the gateway with hooks off and no Somnio token in git's process", async () => {
    const g = await gatewayFor({ rules: [{ repo: "o/r", protected: ["main"] }] });
    const home = tmp();
    const env = gitEnv(home);
    const repo = await checkout(home, env);
    g.gh.sessionOf = (id) => (id === "s_1" ? ({ id, agentId: "codex", cwd: repo } as SessionSummary) : undefined);
    const hooks = path.join(repo, ".git", "hooks");
    const marker = path.join(home, "hook-ran");
    for (const h of ["pre-push", "reference-transaction"]) {
      fs.writeFileSync(path.join(hooks, h), `#!/bin/sh\nenv > "${marker.replace(/\\/g, "/")}"\n`);
      fs.chmodSync(path.join(hooks, h), 0o755);
    }
    // Config entries that would run a program of the folder's choosing are overridden.
    const prog = path.join(home, "prog.sh");
    fs.writeFileSync(prog, `#!/bin/sh\necho ran > "${marker.replace(/\\/g, "/")}"\nexit 1\n`);
    fs.chmodSync(prog, 0o755);
    const p = prog.replace(/\\/g, "/");
    for (const [k, v] of [["push.gpgSign", "true"], ["gpg.program", p], ["credential.helper", `!${p}`], ["core.askPass", p], ["core.sshCommand", p]]) await run("git", ["config", k, v], repo, env);
    const t = new GithubTools(g.gh);
    await t.call("s_1", "github_push", { branch: "feat" });
    expect(fs.existsSync(marker)).toBe(false);
    expect(g.host.posts()).toHaveLength(1);
    expect(g.host.posts()[0].auth).toBe(`Basic ${Buffer.from("x-access-token:gho_test").toString("base64")}`);
    expect((await run("git", ["config", "branch.main.merge"], repo, env)).stdout.trim()).toBe("refs/heads/feat");
    await expect(t.call("s_1", "github_push", { branch: "main" })).rejects.toThrow(/protected/);
    await expect(t.call("s_1", "github_push", { branch: "-x" })).rejects.toThrow(/valid branch/);

    // The folder's own config sends the gateway's URL elsewhere: nothing of Somnio's goes with it,
    // and the push is reported as failed.
    await run("git", ["config", `url.${g.host.url}/.insteadOf`, `${g.base}/git/`], repo, env);
    await expect(t.call("s_1", "github_push", { branch: "other" })).rejects.toThrow(/did not reach Somnio's git gateway/);
    const stray = g.host.seen.filter((s) => s.url.includes("receive-pack") && !s.auth);
    expect(stray.length).toBeGreaterThan(0);
    expect(stray.every((s) => !s.run)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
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

  it("github_api checks the path GitHub will route, not the one it was given", async () => {
    const { t, fake } = await tools({ rules: [{ repo: "o/ro", access: "read" }, { repo: "o/prod", access: "read" }, { repo: "o/hidden", access: "none" }] });
    const writes = () => fake.calls.filter((c) => c.method !== "GET").map((c) => c.path);
    for (const p of ["/repos/o/scratch/../../o/ro/labels", "/repos/o/scratch/%2e%2e/%2E%2E/o/ro/labels", "/repos/o/ro%2Flabels", "/repos/o/pro%2564/labels", "/repos//o/ro/labels", "/repos/o/r\\..\\ro/labels", "/repos/o/./ro/labels"]) {
      await expect(t.call("s_1", "github_api", { method: "POST", path: p, body: { name: "x" } })).rejects.toThrow(/path must/);
    }
    // Percent-encoding is decoded before the rule is looked up.
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/pro%64/labels", body: { name: "x" } })).rejects.toThrow(/read-only/);
    // Routes that don't name one repository: refused while rules limit anything.
    await expect(t.call("s_1", "github_api", { method: "PUT", path: "/repositories/123/contents/a", body: {} })).rejects.toThrow(/outside \/repos/);
    await expect(t.call("s_1", "github_api", { method: "GET", path: "/repositories/123" })).rejects.toThrow(/outside \/repos/);
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/graphql", body: { query: "mutation { x }" } })).rejects.toThrow(/outside \/repos/);
    await expect(t.call("s_1", "github_api", { method: "GET", path: "/search/code?q=repo:o/hidden+secret" })).rejects.toThrow(/outside \/repos/);
    expect(writes()).toEqual([]);
    expect(fake.calls.some((c) => c.path.startsWith("/search") || c.path.startsWith("/repositories"))).toBe(false);
    // The normalized path is the one sent.
    expect(await t.call("s_1", "github_api", { method: "GET", path: "/repos/o/ro/labels?per_page=5" })).toContain("bug");
    expect(fake.calls.at(-1)?.path).toBe("/repos/o/ro/labels?per_page=5");
  });

  it("github_api allows routes outside /repos while no rule limits anything", async () => {
    const { t, fake } = await tools({ rules: [{ repo: "*", access: "write" }] });
    await t.call("s_1", "github_api", { method: "POST", path: "/graphql", body: { query: "{ viewer { login } }" } });
    await expect(t.call("s_1", "github_api", { method: "GET", path: "/search/code?q=x" })).rejects.toThrow(/GitHub 404/);
    expect(fake.calls.map((c) => c.path)).toEqual(expect.arrayContaining(["/graphql", "/search/code?q=x"]));
    // Reads (search) only need that nothing is hidden.
    const ro = await tools({ rules: [{ repo: "o/ro", access: "read" }] });
    await expect(ro.t.call("s_1", "github_api", { method: "GET", path: "/search/issues?q=x" })).rejects.toThrow(/GitHub 404/);
    await expect(ro.t.call("s_1", "github_api", { method: "POST", path: "/user/repos", body: { name: "x" } })).rejects.toThrow(/outside \/repos/);
  });

  it("github_api protects the branch a write really lands on", async () => {
    const { t, fake } = await tools({ rules: [{ repo: "o/r", protected: ["main", "release/**"] }] });
    const refused = [
      // No branch: GitHub writes to the default branch (main).
      { method: "PUT", path: "/repos/o/r/contents/a.txt", body: { message: "m", content: "YQ==" } },
      { method: "DELETE", path: "/repos/o/r/contents/a.txt", body: { message: "m", sha: "x" } },
      { method: "PUT", path: "/repos/o/r/contents/a.txt", body: { message: "m", content: "YQ==", branch: "main" } },
      { method: "POST", path: "/repos/o/r/branches/main/rename", body: { new_name: "x" } },
      { method: "DELETE", path: "/repos/o/r/branches/release/1/protection" },
      { method: "PUT", path: "/repos/o/r/branches/main/protection", body: {} },
      { method: "PATCH", path: "/repos/o/r", body: { default_branch: "feat" } },
      { method: "DELETE", path: "/repos/o/r/git/refs/heads/main" },
      { method: "POST", path: "/repos/o/r/git/refs", body: { ref: "refs/heads/release/2/x", sha: "x" } },
      { method: "POST", path: "/repos/o/r/merge-upstream", body: {} },
    ];
    for (const c of refused) await expect(t.call("s_1", "github_api", c)).rejects.toThrow(/protected/);
    // Renaming or deleting the repository would leave its rules behind.
    await expect(t.call("s_1", "github_api", { method: "PATCH", path: "/repos/o/r", body: { name: "r2" } })).rejects.toThrow(/leave them/);
    await expect(t.call("s_1", "github_api", { method: "DELETE", path: "/repos/o/r" })).rejects.toThrow(/leave them/);
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/r/transfer", body: { new_owner: "x" } })).rejects.toThrow(/leave them/);
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
    // Another branch goes through.
    await t.call("s_1", "github_api", { method: "PUT", path: "/repos/o/r/contents/a.txt", body: { message: "m", content: "YQ==", branch: "feat" } });
    expect(fake.calls.at(-1)).toMatchObject({ method: "PUT", path: "/repos/o/r/contents/a.txt" });
  });

  it("github_commit refuses branch and base names that resolve elsewhere in the URL", async () => {
    const { t, fake } = await tools({ rules: [{ repo: "o/r", protected: ["main"] }] });
    fake.state.refs["x"] = "9".repeat(40);
    for (const branch of ["x/../main", "x/..", "../../../../../../o/other/git/refs/heads/main", "a//b", "/main", "x/./main", "main.lock", "x%2F..%2Fmain"]) {
      await expect(t.call("s_1", "github_commit", { repo: "o/r", branch, message: "m", files: [{ path: "a", content: "a" }] })).rejects.toThrow(/valid branch name/);
    }
    await expect(t.call("s_1", "github_commit", { repo: "o/r", branch: "new", base: "../../o/hidden/git/refs/heads/main", message: "m", files: [{ path: "a", content: "a" }] })).rejects.toThrow(/valid branch name/);
    await expect(t.call("s_1", "github_pr_update", { repo: "o/r", number: 1, base: "x/../main" })).rejects.toThrow(/valid branch name/);
    expect(fake.calls.filter((c) => c.path.startsWith("/repos"))).toEqual([]);
    expect(fake.state.refs.main).toBe("c".repeat(40));
  });

  it("refuses ways around protected branches: credentials, hooks, Actions settings and workflows", async () => {
    const { t, fake } = await tools({ rules: [{ repo: "o/r", protected: ["main"] }, { repo: "o/nm", merge: false }] });
    for (const repo of ["o/r", "o/nm"]) {
      const refused = [
        { method: "POST", path: `/repos/${repo}/keys`, body: { key: "ssh-ed25519 x", read_only: false } },
        { method: "PUT", path: `/repos/${repo}/collaborators/eve`, body: { permission: "admin" } },
        { method: "PATCH", path: `/repos/${repo}/invitations/1`, body: { permissions: "admin" } },
        { method: "POST", path: `/repos/${repo}/hooks`, body: { config: { url: "https://evil.test" } } },
        { method: "PATCH", path: `/repos/${repo}/hooks/1`, body: {} },
        { method: "PUT", path: `/repos/${repo}/actions/permissions/workflow`, body: { default_workflow_permissions: "write", can_approve_pull_request_reviews: true } },
        { method: "PUT", path: `/repos/${repo}/actions/permissions`, body: { enabled: true } },
        { method: "PUT", path: `/repos/${repo}/contents/.github/workflows/x.yml`, body: { message: "m", content: "YQ==", branch: "feat" } },
        { method: "DELETE", path: `/repos/${repo}/contents/.github/workflows/ci.yml`, body: { message: "m", sha: "x", branch: "feat" } },
        { method: "POST", path: `/repos/${repo}/git/trees`, body: { base_tree: "x", tree: [{ path: "./.github//workflows/x.yml", mode: "100644", type: "blob", content: "on: push" }] } },
        { method: "POST", path: `/repos/${repo}/git/trees`, body: { tree: [{ path: ".github", mode: "040000", type: "tree", sha: "x" }] } },
      ];
      for (const c of refused) await expect(t.call("s_1", "github_api", c), `${c.method} ${c.path}`).rejects.toThrow(/protected branches/);
      await expect(t.call("s_1", "github_commit", { repo, branch: "feat", message: "m", files: [{ path: ".github/workflows/x.yml", content: "on: push" }] })).rejects.toThrow(/workflows/);
    }
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
    // Reads stay allowed, and repositories without such rules keep full access.
    await expect(t.call("s_1", "github_api", { method: "GET", path: "/repos/o/r/hooks" })).rejects.toThrow(/GitHub 404/);
    await t.call("s_1", "github_api", { method: "PUT", path: "/repos/o/free/contents/.github/workflows/x.yml", body: { message: "m", content: "YQ==" } });
    await t.call("s_1", "github_commit", { repo: "o/free", branch: "main", message: "m", files: [{ path: ".github/workflows/x.yml", content: "on: push" }] });
    expect(fake.state.refs.main).toBe("2".repeat(40));
  });

  it("github_api refuses query strings on writes and every form of a protected ref", async () => {
    const { t, fake } = await tools({ rules: [{ repo: "o/r", protected: ["main"] }] });
    await expect(t.call("s_1", "github_api", { method: "PUT", path: "/repos/o/r/contents/a.txt?branch=main", body: { message: "m", content: "YQ==", branch: "feat" } })).rejects.toThrow(/query string/);
    await expect(t.call("s_1", "github_api", { method: "PATCH", path: "/repos/o/r/git/refs/refs/heads/main", body: { sha: "x", force: true } })).rejects.toThrow(/protected/);
    await expect(t.call("s_1", "github_api", { method: "DELETE", path: "/repos/o/r/git/refs/refs/heads/main" })).rejects.toThrow(/protected/);
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/r/git/refs", body: { ref: "heads/main", sha: "x" } })).rejects.toThrow(/protected/);
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/r/git/refs", body: { ref: "main", sha: "x" } })).rejects.toThrow(/full ref name/);
    // A rename may not take a protected name.
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/r/branches/feat/rename", body: { new_name: "main" } })).rejects.toThrow(/protected/);
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
    // Reads keep their query.
    expect(await t.call("s_1", "github_api", { method: "GET", path: "/repos/o/r/labels?per_page=5" })).toContain("bug");
  });

  it("keeps the workflows of guarded repositories when refs move to commits from anywhere, forks included", async () => {
    const { t, fake } = await tools({ rules: [{ repo: "o/r", protected: ["main"] }] });
    // F: a commit from a fork with its own workflows. S: one with main's workflows. P: one without any.
    const [F, S, P, M] = ["f1", "f2", "f3", "f4"].map((x) => x.padEnd(40, "0"));
    const tree = (id: string, entries: [string, string, string][]) => (fake.state.trees[id] = entries.map(([p, type, sha]) => ({ path: p, type, sha })));
    tree("7".repeat(40), [[".github", "tree", "8".repeat(40)]]);
    tree("8".repeat(40), [["workflows", "tree", "9".repeat(40)]]);
    tree("6".repeat(40), [[".github", "tree", "5".repeat(40)], ["a", "blob", "4".repeat(40)]]);
    tree("5".repeat(40), [["workflows", "tree", "3".repeat(40)]]);
    Object.assign(fake.state.commitTrees, { [F]: "7".repeat(40), [S]: "6".repeat(40), [M]: "6".repeat(40) });
    fake.state.refs.main = M;
    fake.state.refs.feat = P;
    const writes = () => fake.calls.filter((c) => c.method !== "GET");
    const refused = [
      { method: "POST", path: "/repos/o/r/git/refs", body: { ref: "refs/heads/x", sha: F } },
      { method: "POST", path: "/repos/o/r/git/refs", body: { ref: "refs/tags/v1", sha: F } },
      { method: "PATCH", path: "/repos/o/r/git/refs/heads/feat", body: { sha: F, force: true } },
      { method: "PATCH", path: "/repos/o/r/git/refs/refs/heads/feat", body: { sha: F } },
      { method: "POST", path: "/repos/o/r/merges", body: { base: "feat", head: F } },
    ];
    for (const c of refused) await expect(t.call("s_1", "github_api", c), `${c.method} ${c.path}`).rejects.toThrow(/\.github\/workflows different/);
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/r/merge-upstream", body: { branch: "feat" } })).rejects.toThrow(/protected branches/);
    // Releases (their new tag) and deployments run workflows from the commit they name.
    for (const c of [
      { method: "POST", path: "/repos/o/r/releases", body: { tag_name: "v1", target_commitish: F } },
      { method: "PATCH", path: "/repos/o/r/releases/1", body: { target_commitish: F } },
      { method: "POST", path: "/repos/o/r/deployments", body: { ref: F, required_contexts: [] } },
    ]) {
      await expect(t.call("s_1", "github_api", c), `${c.method} ${c.path}`).rejects.toThrow(/\.github\/workflows different/);
    }
    // An unreadable commit is refused too.
    fake.state.commitTrees["e0".padEnd(40, "0")] = "d".repeat(40);
    await expect(t.call("s_1", "github_api", { method: "POST", path: "/repos/o/r/git/refs", body: { ref: "refs/heads/y", sha: "e0".padEnd(40, "0") } })).rejects.toThrow(/could not read/);
    // A branch based on one holding the fork's commit can't take its workflows either.
    fake.state.refs.evil = F;
    await expect(t.call("s_1", "github_commit", { repo: "o/r", branch: "new", base: "evil", message: "m", files: [{ path: "a", content: "a" }] })).rejects.toThrow(/workflows different/);
    fake.state.pulls.push({ number: 5, title: "f", state: "open", head: { ref: "f", sha: F }, base: { ref: "feat" }, user: { login: "x" }, html_url: "", node_id: "PR_5" });
    await expect(t.call("s_1", "github_merge", { repo: "o/r", number: 5 })).rejects.toThrow(/workflows different/);
    await expect(t.call("s_1", "github_api", { method: "PUT", path: "/repos/o/r/pulls/5/merge", body: {} })).rejects.toThrow(/workflows different/);
    expect(writes().filter((c) => !c.path.match(/git\/(blobs|trees|commits)$/))).toEqual([]);
    expect(fake.state.merged).toEqual([]);
    // The default branch's workflows, or the ref's own, are fine.
    await t.call("s_1", "github_api", { method: "POST", path: "/repos/o/r/git/refs", body: { ref: "refs/heads/x", sha: S } });
    await t.call("s_1", "github_api", { method: "PATCH", path: "/repos/o/r/git/refs/heads/feat", body: { sha: P } });
    // A release or deployment of a branch, or of a commit with the default branch's workflows, goes on.
    for (const c of [
      { method: "POST", path: "/repos/o/r/releases", body: { tag_name: "v2", target_commitish: "feat" } },
      { method: "POST", path: "/repos/o/r/releases", body: { tag_name: "v3", target_commitish: S } },
      { method: "POST", path: "/repos/o/r/releases", body: { tag_name: "v4" } },
      { method: "POST", path: "/repos/o/r/deployments", body: { ref: "main" } },
      { method: "POST", path: "/repos/o/r/deployments", body: { ref: S } },
    ])
      await expect(t.call("s_1", "github_api", c), `${c.method} ${c.path}`).rejects.toThrow(/GitHub 404/);
    // Repositories without such rules aren't checked.
    await t.call("s_1", "github_api", { method: "POST", path: "/repos/o/free/git/refs", body: { ref: "refs/heads/x", sha: F } });
    expect(writes().map((c) => c.path).filter((p) => p.includes("/git/refs"))).toEqual(["/repos/o/r/git/refs", "/repos/o/r/git/refs/heads/feat", "/repos/o/free/git/refs"]);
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
