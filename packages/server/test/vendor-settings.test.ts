import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { VENDOR_SETTINGS, vendorSettingsFor, type AgentProfile } from "@somnio/protocol";

import { BUILTIN_AGENTS } from "../src/defaults.js";
import { readFileValues, readState, settingsFile, splitChanges, writeFileValues } from "../src/vendor-settings.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-vs-"));
const write = (p: string, text: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, text));
const read = (p: string) => fs.readFileSync(p, "utf8");
const agent = (id: string): AgentProfile => structuredClone(BUILTIN_AGENTS.find((a) => a.id === id)!);

describe("vendor settings catalog", () => {
  it("covers every built-in agent", () => {
    for (const a of BUILTIN_AGENTS) expect(vendorSettingsFor(a), a.id).toBeTruthy();
  });

  it("has unique keys, explanations and fixed values", () => {
    for (const spec of Object.values(VENDOR_SETTINGS)) {
      const keys = spec.settings.map((s) => s.key);
      expect(new Set(keys).size, spec.vendor).toBe(keys.length);
      for (const s of spec.settings) {
        expect(s.label && s.help && s.group, s.key).toBeTruthy();
        expect(s.options.length || s.source, s.key).toBeTruthy();
        for (const o of s.options) expect(o.label, s.key).toBeTruthy();
        if (s.env) for (const o of s.options) expect(typeof o.value, s.key).toBe("string");
      }
      expect(spec.settings.some((s) => !s.advanced), spec.vendor).toBe(true);
    }
  });

  it("finds each CLI's settings file in its home", () => {
    const home = tmp();
    const env = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "c"), CODEX_HOME: path.join(home, "x"), KIRO_HOME: path.join(home, "k"), GOOSE_PATH_ROOT: path.join(home, "g") };
    expect(settingsFile(VENDOR_SETTINGS.claude!, agent("claude"), env)).toBe(path.join(home, "c", "settings.json"));
    expect(settingsFile(VENDOR_SETTINGS.codex!, agent("codex"), env)).toBe(path.join(home, "x", "config.toml"));
    expect(settingsFile(VENDOR_SETTINGS.kiro!, agent("kiro"), env)).toBe(path.join(home, "k", "settings", "cli.json"));
    expect(settingsFile(VENDOR_SETTINGS.goose!, agent("goose"), env)).toBe(path.join(home, "g", "config", "config.yaml"));
    expect(vendorSettingsFor(agent("openrouter"))?.vendor).toBe("opencode");
  });
});

describe("vendor settings files", () => {
  it("edits only the chosen keys of a TOML file", () => {
    const f = path.join(tmp(), "config.toml");
    const before = '# mine\nmodel = "gpt-a" # keep\n\n[mcp_servers.x]\ncommand = "x"\n\n[[hooks]]\nevent = "a"\n\n[sandbox_workspace_write]\nwritable_roots = []\n';
    write(f, before);
    const spec = VENDOR_SETTINGS.codex!;
    expect(readFileValues(spec, f).values).toEqual({ model: "gpt-a" });
    writeFileValues(spec, f, { model: "gpt-b", model_reasoning_effort: "high", "sandbox_workspace_write.network_access": true, "features.memories": false });
    const after = read(f);
    expect(after).toContain('# mine\nmodel = "gpt-b"\nmodel_reasoning_effort = "high"\n');
    expect(after).toContain("[sandbox_workspace_write]\nwritable_roots = []\nnetwork_access = true\n");
    expect(after).toContain('[mcp_servers.x]\ncommand = "x"');
    expect(after).toContain("[features]\nmemories = false\n");
    expect(readFileValues(spec, f).values).toEqual({ model: "gpt-b", model_reasoning_effort: "high", "sandbox_workspace_write.network_access": true, "features.memories": false });
    writeFileValues(spec, f, { model_reasoning_effort: null, "features.memories": null });
    expect(read(f)).not.toContain("model_reasoning_effort");
    expect(readFileValues(spec, f).values["features.memories"]).toBeUndefined();
  });

  it("reads dotted TOML keys under a parent table", () => {
    const f = path.join(tmp(), "config.toml");
    write(f, "[sandbox]\nprofile = 'workspace'\n\n[toolset]\nbash.timeout_secs = 60\n");
    const spec = VENDOR_SETTINGS.grok!;
    expect(readFileValues(spec, f).values).toMatchObject({ "sandbox.profile": "workspace", "toolset.bash.timeout_secs": 60 });
    writeFileValues(spec, f, { "toolset.bash.timeout_secs": 300 });
    expect(read(f)).toContain("bash.timeout_secs = 300");
  });

  it("joins dotted keys and refuses inline tables instead of reopening a table", () => {
    const f = path.join(tmp(), "config.toml");
    write(f, 'model = "a"\nfeatures.web_search = true\n\n[profiles.x]\nmodel = "b"\n');
    writeFileValues(VENDOR_SETTINGS.codex!, f, { "features.memories": false });
    expect(read(f)).toBe('model = "a"\nfeatures.web_search = true\nfeatures.memories = false\n\n[profiles.x]\nmodel = "b"\n');
    expect(readFileValues(VENDOR_SETTINGS.codex!, f).values["features.memories"]).toBe(false);
    write(f, "sandbox_workspace_write = { network_access = false }\n");
    expect(() => writeFileValues(VENDOR_SETTINGS.codex!, f, { "sandbox_workspace_write.network_access": true })).toThrow(/inline table/);
    expect(read(f)).toBe("sandbox_workspace_write = { network_access = false }\n");
    write(f, "[toolset]\nbash.timeout_secs = 60\n");
    writeFileValues(VENDOR_SETTINGS.grok!, f, { "toolset.bash.output_byte_limit": 50000 });
    expect(read(f)).toBe("[toolset]\nbash.timeout_secs = 60\nbash.output_byte_limit = 50000\n");
  });

  it("writes and reads three-level TOML keys", () => {
    const f = path.join(tmp(), "config.toml");
    const spec = VENDOR_SETTINGS.codex!;
    writeFileValues(spec, f, { "browser_use.default_origin_policy.access": "allow", "skills.bundled.enabled": false, "skills.max_context_tokens": 1000 });
    expect(readFileValues(spec, f).values).toMatchObject({ "browser_use.default_origin_policy.access": "allow", "skills.bundled.enabled": false, "skills.max_context_tokens": 1000 });
    writeFileValues(spec, f, { "browser_use.default_origin_policy.uploads": "deny" });
    expect(read(f).match(/\[browser_use\.default_origin_policy\]/g)).toHaveLength(1);
    expect(readFileValues(spec, f).values).toMatchObject({ "browser_use.default_origin_policy.access": "allow", "browser_use.default_origin_policy.uploads": "deny" });
  });

  it("refuses a TOML value spread over several lines", () => {
    const f = path.join(tmp(), "config.toml");
    write(f, 'model = """\nx\n"""\n');
    expect(() => writeFileValues(VENDOR_SETTINGS.codex!, f, { model: "y" })).toThrow(/several lines/);
  });

  it("edits nested JSON and removes emptied objects", () => {
    const f = path.join(tmp(), "settings.json");
    write(f, JSON.stringify({ hooks: { a: 1 }, permissions: { allow: ["Read"] } }));
    const spec = VENDOR_SETTINGS.claude!;
    writeFileValues(spec, f, { "permissions.defaultMode": "plan", autoMemoryEnabled: false });
    expect(JSON.parse(read(f))).toEqual({ hooks: { a: 1 }, permissions: { allow: ["Read"], defaultMode: "plan" }, autoMemoryEnabled: false });
    writeFileValues(VENDOR_SETTINGS.gemini!, f, { "general.checkpointing.enabled": true });
    writeFileValues(VENDOR_SETTINGS.gemini!, f, { "general.checkpointing.enabled": null });
    expect(JSON.parse(read(f)).general).toBeUndefined();
  });

  it("never overwrites a JSON file it can't parse", () => {
    const f = path.join(tmp(), "settings.json");
    write(f, "{ broken");
    expect(readFileValues(VENDOR_SETTINGS.claude!, f).error).toBeTruthy();
    expect(() => writeFileValues(VENDOR_SETTINGS.claude!, f, { fastMode: true })).toThrow();
    expect(read(f)).toBe("{ broken");
  });

  it("keeps Kiro's keys flat", () => {
    const f = path.join(tmp(), "cli.json");
    writeFileValues(VENDOR_SETTINGS.kiro!, f, { "chat.enableThinking": true });
    expect(JSON.parse(read(f))).toEqual({ "chat.enableThinking": true });
  });

  it("edits top-level YAML keys and leaves blocks alone", () => {
    const f = path.join(tmp(), "config.yaml");
    write(f, "GOOSE_PROVIDER: anthropic\nextensions:\n  dev:\n    enabled: true\nGOOSE_MODE: approve\n");
    const spec = VENDOR_SETTINGS.goose!;
    expect(readFileValues(spec, f).values).toEqual({ GOOSE_PROVIDER: "anthropic", GOOSE_MODE: "approve" });
    writeFileValues(spec, f, { GOOSE_MODE: "smart_approve", GOOSE_TEMPERATURE: 0.2 });
    expect(read(f)).toBe('GOOSE_PROVIDER: anthropic\nextensions:\n  dev:\n    enabled: true\nGOOSE_MODE: "smart_approve"\nGOOSE_TEMPERATURE: 0.2\n');
    expect(readFileValues(spec, f).values).toEqual({ GOOSE_PROVIDER: "anthropic", GOOSE_MODE: "smart_approve", GOOSE_TEMPERATURE: 0.2 });
  });
});

describe("vendor settings changes", () => {
  it("accepts only known keys and fixed values", () => {
    const spec = VENDOR_SETTINGS.claude!;
    expect(splitChanges(spec, { fastMode: true, BASH_DEFAULT_TIMEOUT_MS: "300000", model: "claude-x", effortLevel: null })).toEqual({
      file: { fastMode: true, model: "claude-x", effortLevel: null },
      env: { BASH_DEFAULT_TIMEOUT_MS: "300000" },
    });
    expect(() => splitChanges(spec, { apiKeyHelper: "x" })).toThrow(/Unknown/);
    expect(() => splitChanges(spec, { fastMode: "yes" })).toThrow(/Invalid/);
    expect(() => splitChanges(spec, { BASH_DEFAULT_TIMEOUT_MS: "1" })).toThrow(/Invalid/);
  });

  it("reports file keys, the agent's variables and inherited ones", () => {
    const home = tmp();
    const a = agent("claude");
    a.env = { MCP_TIMEOUT: "60000" };
    write(path.join(home, "settings.json"), JSON.stringify({ fastMode: true, apiKeyHelper: "/x" }));
    const st = readState(a, { HOME: home, CLAUDE_CONFIG_DIR: home }, { DO_NOT_TRACK: "1" });
    expect(st.vendor).toBe("claude");
    expect(st.values).toEqual({ fastMode: true, MCP_TIMEOUT: "60000" });
    expect(st.inherited).toEqual({ DO_NOT_TRACK: "1" });
  });
});
