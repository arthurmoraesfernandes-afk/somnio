import { execSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { BUILTIN_AGENTS } from "../src/defaults.js";
import { resolveCommand } from "../src/proc.js";
import { fixtures } from "./helpers.js";
import { commandLine, isolationViolations, realAgent, takeViolations } from "./isolation.js";

// With SOMNIO_TEST_REAL_AGENTS=1 the run opted into real CLIs: there is nothing to isolate.
describe.skipIf(process.env.SOMNIO_TEST_REAL_AGENTS === "1")("test isolation", () => {
  it("finds no built-in agent's CLI on PATH", () => {
    for (const a of BUILTIN_AGENTS) expect(resolveCommand(a.command), a.command).toBeNull();
  });

  it("refuses to start a real agent CLI and fails the test that tried", () => {
    const sdkCli = path.join(process.cwd(), "node_modules", "@anthropic-ai", "claude-agent-sdk", "cli.js");
    expect(realAgent(process.execPath, [sdkCli])).toBeTruthy();
    expect(() => spawnSync(process.execPath, [sdkCli])).toThrow(/test isolation/);
    expect(() => spawn("/usr/local/bin/gemini", ["--acp"])).toThrow(/test isolation/);
    expect(isolationViolations()).toHaveLength(2);
    takeViolations();
  });

  it("looks past node's options and at every command of a shell line", () => {
    const sdkCli = path.join(process.cwd(), "node_modules", "@anthropic-ai", "claude-agent-sdk", "cli.js");
    const fake = path.join(fixtures, "fake-codex.mjs");
    expect(realAgent(process.execPath, ["--import", fake, sdkCli])).toBeTruthy();
    expect(realAgent(process.execPath, ["--import", sdkCli, fake])).toBeTruthy();
    expect(realAgent(process.execPath, ["--import", fake, fake])).toBeUndefined();
    expect(realAgent("/bin/sh", ["-c", "cd /x && FOO=1 gemini --acp"])).toBeTruthy();
    expect(commandLine(`A=1 node "a b.js" --x && echo 'x;y' | sh -c "claude -p"`)).toEqual([["node", "a b.js", "--x"], ["echo", "x;y"], ["sh", "-c", "claude -p"]]);
    expect(() => execSync("true; claude --version")).toThrow(/test isolation/);
    // A node script or a shell's command line in a shell line.
    expect(() => execSync(`node "${sdkCli}" --version`)).toThrow(/test isolation/);
    expect(() => execSync("sh -c 'claude --version'")).toThrow(/test isolation/);
    expect(() => spawnSync("sh", ["-c", `node "${sdkCli}"`])).toThrow(/test isolation/);
    expect(() => spawnSync("node", [sdkCli], { shell: true })).toThrow(/test isolation/);
    expect(() => execSync("echo $(gemini --version)")).toThrow(/test isolation/);
    expect(isolationViolations()).toHaveLength(6);
    takeViolations();
  });

  it("lets fakes run: the fixtures and anything in the temp folder", () => {
    expect(realAgent(process.execPath, [path.join(fixtures, "fake-codex.mjs"), "login", "status"])).toBeUndefined();
    const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-iso-")), "codex");
    expect(realAgent(bin, ["app-server"])).toBeUndefined();
    expect(spawnSync(process.execPath, [path.join(fixtures, "fake-codex.mjs"), "login", "status"]).status).toBe(0);
  });
});
