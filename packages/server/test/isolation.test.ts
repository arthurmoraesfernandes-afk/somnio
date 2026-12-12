import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { BUILTIN_AGENTS } from "../src/defaults.js";
import { resolveCommand } from "../src/proc.js";
import { fixtures } from "./helpers.js";
import { isolationViolations, realAgent, takeViolations } from "./isolation.js";

describe("test isolation", () => {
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

  it("lets fakes run: the fixtures and anything in the temp folder", () => {
    expect(realAgent(process.execPath, [path.join(fixtures, "fake-codex.mjs"), "login", "status"])).toBeUndefined();
    const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-iso-")), "codex");
    expect(realAgent(bin, ["app-server"])).toBeUndefined();
    expect(spawnSync(process.execPath, [path.join(fixtures, "fake-codex.mjs"), "login", "status"]).status).toBe(0);
  });
});
