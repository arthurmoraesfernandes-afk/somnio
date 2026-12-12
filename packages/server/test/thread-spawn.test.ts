import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { killTree } from "../src/proc.js";
import { spawnOnThread } from "../src/thread-spawn.js";

const env = { ...process.env } as Record<string, string>;
const done = (c: { once(e: string, f: (...a: any[]) => void): unknown }) => new Promise<[number | null, string | null]>((r) => c.once("close", (code: number | null, sig: string | null) => r([code, sig])));

describe("spawnOnThread", () => {
  it("relays stdin, stdout, stderr and the exit code", async () => {
    const child = spawnOnThread(process.execPath, ["-e", "process.stdin.on('data', d => process.stdout.write('got ' + d)); process.stdin.on('end', () => { console.error('bye'); process.exit(3); })"], { env });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    let exit: unknown;
    child.once("exit", (code) => (exit = code));
    child.stdin.write("hello");
    child.stdin.end();
    expect(await done(child)).toEqual([3, null]);
    expect(exit).toBe(3);
    expect(out).toBe("got hello");
    expect(err.trim()).toBe("bye");
    expect(child.pid).toBeGreaterThan(0);
  });

  it("kills the program, even before it reported its pid", async () => {
    const child = spawnOnThread(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env });
    killTree(child as never);
    const [code, sig] = await done(child);
    expect(code !== 0 || sig !== null).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("ends a running program's tree from its own thread, never by a pid that may be stale here", async () => {
    const child = spawnOnThread(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env });
    await new Promise<void>((r) => child.once("spawn", () => r()));
    const viaThread = vi.spyOn(child, "killTree");
    killTree(child as never);
    expect(viaThread).toHaveBeenCalledTimes(1);
    const [code, sig] = await done(child);
    expect(code !== 0 || sig !== null).toBe(true);
    expect(child.killed).toBe(true);
    // Gone: nothing is sent, so no pid is looked up again.
    expect(child.killTree()).toBe(false);
  });

  it("stops on an abort signal", async () => {
    const ac = new AbortController();
    const child = spawnOnThread(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env, signal: ac.signal });
    await new Promise<void>((r) => child.once("spawn", () => r()));
    ac.abort();
    await done(child);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it("reports a program that doesn't exist", async () => {
    const child = spawnOnThread(path.join(process.cwd(), "no-such-program-xyz"), [], { env });
    const e = await new Promise<any>((r) => child.once("error", r));
    expect(e.code).toBe("ENOENT");
    await done(child);
  });
});

describe("Claude Agent SDK", () => {
  it("still offers the hostSpawn hook Somnio starts Claude Code through on Windows", () => {
    const req = createRequire(path.join(process.cwd(), "packages/server/package.json"));
    const file = path.join(path.dirname(req.resolve("@anthropic-ai/claude-agent-sdk")), "sdk.mjs");
    expect(fs.readFileSync(file, "utf8")).toContain("this.options.hostSpawn??");
  });
});
