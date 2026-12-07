import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import type { AgentProfile } from "@somnio/protocol";

import { folderTrust, instructionFolders, instructionsText, missingInstructions, nativeInstructionFiles, trustGrokFolder } from "../src/project-context.js";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-pc-")));
const write = (p: string, t: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, t));
const agent = (driver: AgentProfile["driver"], command: string) => ({ driver, command });
const claude = agent("claude", "claude");
const codex = agent("codex", "codex");
const gemini = agent("acp", "gemini");
const opencode = agent("acp", "opencode");
const grok = agent("acp", "/usr/bin/grok");
const names = (files: { rel: string }[]) => files.map((f) => f.rel);

describe("project instruction files", () => {
  it("knows which file each CLI reads itself", () => {
    expect(nativeInstructionFiles(claude)).toEqual([["CLAUDE.md"], ["CLAUDE.local.md"]]);
    expect(nativeInstructionFiles(agent("acp", "C:\\bin\\gemini.cmd"))).toEqual([["GEMINI.md"]]);
    expect(nativeInstructionFiles(agent("acp", "some-new-agent"))).toEqual([["AGENTS.md"]]);
  });

  it("walks from the git root down to the working folder", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".git"));
    const deep = path.join(root, "a", "b");
    fs.mkdirSync(deep, { recursive: true });
    expect(instructionFolders(deep)).toEqual([root, path.join(root, "a"), deep]);
    const loose = tmp();
    expect(instructionFolders(loose)).toEqual([loose]);
  });

  it("gives every CLI AGENTS.md, and a vendor file only where a folder has no AGENTS.md", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".git"));
    write(path.join(root, "AGENTS.md"), "shared rules");
    write(path.join(root, "CLAUDE.md"), "claude rules");
    write(path.join(root, "pkg", "CLAUDE.md"), "pkg rules");
    const cwd = path.join(root, "pkg");
    expect(names(missingInstructions(claude, cwd))).toEqual(["AGENTS.md"]);
    expect(names(missingInstructions(gemini, cwd))).toEqual(["AGENTS.md", "pkg/CLAUDE.md"]);
    expect(names(missingInstructions(codex, cwd))).toEqual(["pkg/CLAUDE.md"]);
    // OpenCode falls back to CLAUDE.md where AGENTS.md is missing; Grok reads both.
    expect(names(missingInstructions(opencode, cwd))).toEqual([]);
    expect(names(missingInstructions(grok, cwd))).toEqual([]);
  });

  it("skips a file the CLI already gets through an import or an identical copy", () => {
    const a = tmp();
    write(path.join(a, "AGENTS.md"), "rules");
    write(path.join(a, "CLAUDE.md"), "@AGENTS.md\n\n# Claude only\n");
    expect(missingInstructions(claude, a)).toEqual([]);
    const b = tmp();
    write(path.join(b, "AGENTS.md"), "same\n");
    write(path.join(b, "GEMINI.md"), "same");
    expect(missingInstructions(gemini, b)).toEqual([]);
    const c = tmp();
    write(path.join(c, "GEMINI.md"), "only gemini");
    expect(names(missingInstructions(claude, c))).toEqual(["GEMINI.md"]);
    expect(missingInstructions(gemini, c)).toEqual([]);
    expect(missingInstructions(claude, "")).toEqual([]);
    // A link that leaves the project is not read.
    const d = tmp();
    const secret = path.join(tmp(), "secret.txt");
    write(secret, "private");
    let linked = true;
    try {
      fs.symlinkSync(secret, path.join(d, "AGENTS.md"));
    } catch {
      linked = false; // Windows without the symlink privilege
    }
    if (linked) expect(missingInstructions(claude, d)).toEqual([]);
  });

  it("wraps each file and caps the total, keeping the deeper files that take precedence", () => {
    const text = instructionsText([{ path: "/r/AGENTS.md", rel: "AGENTS.md", text: "a".repeat(50) }, { path: "/r/x/AGENTS.md", rel: "x/AGENTS.md", text: "b" }], 20);
    expect(text).toBe('<file path="AGENTS.md">\n' + "a".repeat(19) + '\n[cut: the rest of AGENTS.md is in the file]\n</file>\n<file path="x/AGENTS.md">\nb\n</file>');
    expect(instructionsText([])).toBe("");
  });
});

describe("folder trust", () => {
  it("trusts the folder for Gemini unless the user set the variable", () => {
    expect(folderTrust(gemini, "/w", {}, undefined)).toEqual({ GEMINI_CLI_TRUST_WORKSPACE: "true" });
    expect(folderTrust(gemini, "/w", { GEMINI_CLI_TRUST_WORKSPACE: "false" }, undefined)).toEqual({});
    expect(folderTrust(claude, "/w", {}, undefined)).toEqual({});
    expect(folderTrust(codex, "/w", {}, undefined)).toEqual({});
  });

  it("adds the folder to Grok's trust store in Somnio's home only, once, keeping other entries", () => {
    const home = tmp();
    const cwd = tmp();
    const file = path.join(home, "trusted_folders.toml");
    folderTrust(grok, cwd, {}, undefined);
    expect(fs.existsSync(file)).toBe(false);
    const untrusted = tmp();
    const before = `[folders.${JSON.stringify(untrusted)}]\ntrusted = false\ndecided_at = 1\n`;
    fs.writeFileSync(file, before);
    folderTrust(grok, cwd, {}, home);
    expect(fs.readFileSync(file, "utf8")).toBe(`${before}\n[folders.${JSON.stringify(cwd)}]\ntrusted = true\ndecided_at = 1700000000\n`.replace("1700000000", fs.readFileSync(file, "utf8").match(/decided_at = (\d+)\n$/)![1]!));
    expect(trustGrokFolder(file, cwd)).toBe(false);
    // The same folder written with a literal-string key counts too.
    const other = path.join(home, "single.toml");
    fs.writeFileSync(other, `[folders.'${cwd}']\ntrusted = true\n`);
    expect(trustGrokFolder(other, cwd)).toBe(false);
    // A folder the user marked untrusted stays untrusted.
    expect(trustGrokFolder(file, untrusted)).toBe(false);
  });
});
