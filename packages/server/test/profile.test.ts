import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { dropJsonKeys, dropTomlTables, dropYamlKeys, parseJsonc, vendorOf } from "../src/profile.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore } from "./helpers.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-profile-"));
const write = (p: string, text: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, text));
const read = (p: string) => fs.readFileSync(p, "utf8");

const saved: Record<string, string | undefined> = {};
const setEnv = (k: string, v: string) => ((saved[k] = k in saved ? saved[k] : process.env[k]), (process.env[k] = v));
let mgr: SessionManager | undefined;
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  for (const k of Object.keys(saved)) delete saved[k];
  await mgr?.shutdown();
  mgr = undefined;
});

/** A usual Claude home with settings, plugins, memory, skills, an MCP server and a sign-in. */
function claudeHome(): string {
  const dir = tmp();
  write(path.join(dir, "settings.json"), JSON.stringify({ model: "opus", enabledPlugins: { "kit@market": true }, extraKnownMarketplaces: { market: { source: { source: "github", repo: "a/b" } } } }));
  write(path.join(dir, "keybindings.json"), "[]");
  write(path.join(dir, "commands", "ship.md"), "ship it");
  write(path.join(dir, "CLAUDE.md"), "be brief");
  write(path.join(dir, "rules", "style.md"), "tabs");
  write(path.join(dir, "projects", "C--proj", "memory", "MEMORY.md"), "remember");
  write(path.join(dir, "skills", "lint", "SKILL.md"), "---\nname: lint\n---");
  write(path.join(dir, ".credentials.json"), "{}");
  write(path.join(dir, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "docs-mcp" } }, oauthAccount: { email: "x" } }));
  write(path.join(dir, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "kit@market": [{ installPath: path.join(dir, "plugins", "cache", "kit") }] } }));
  write(path.join(dir, "plugins", "cache", "kit", "plugin.json"), "{}");
  return dir;
}

describe("Somnio profile", () => {
  it("names the vendor a profile runs", () => {
    expect(vendorOf({ driver: "claude", command: "anything" })).toBe("claude");
    expect(vendorOf({ driver: "acp", command: "C:\\bin\\gemini.cmd" })).toBe("gemini");
    expect(vendorOf({ driver: "acp", command: "/usr/bin/cursor-agent" })).toBe("cursor");
    expect(vendorOf({ driver: "acp", command: "kiro-cli" })).toBe("kiro");
    expect(vendorOf({ driver: "acp", command: "my-agent" })).toBeUndefined();
    expect(vendorOf({ driver: "acp", command: "constructor" })).toBeUndefined();
  });

  it("runs each CLI from its own home unless the user picked one or chose shared homes", () => {
    const store = tempStore();
    const claude = store.agent("claude")!;
    const home = path.join(store.dataDir, "homes", "claude");
    expect(store.profile.env(claude).CLAUDE_CONFIG_DIR).toBe(home);
    // Opencode's data moves with XDG_DATA_HOME; both OpenCode profiles share one home.
    expect(store.profile.env(store.agent("openrouter")!).XDG_DATA_HOME).toBe(path.join(store.dataDir, "homes", "opencode", "data"));
    expect(store.profile.env(store.agent("openrouter")!, undefined, true).XDG_DATA_HOME).not.toBe(path.join(store.dataDir, "homes", "opencode", "data"));
    expect(store.profile.env({ ...claude, env: { CLAUDE_CONFIG_DIR: "/mine" } }).CLAUDE_CONFIG_DIR).toBe("/mine");
    expect(store.profile.env(claude, { CLAUDE_CONFIG_DIR: "" }).CLAUDE_CONFIG_DIR).toBeUndefined();
    setEnv("CLAUDE_CONFIG_DIR", "/usual");
    expect(store.profile.originalEnv(claude).CLAUDE_CONFIG_DIR).toBe("/usual");
    store.saveSettings({ profile: "shared" });
    expect(store.profile.env(claude).CLAUDE_CONFIG_DIR).toBe("/usual");
  });

  it("reports a CLI that isn't installed as such, not as signed in by a key", async () => {
    const store = tempStore();
    store.saveSettings({ env: { OPENROUTER_API_KEY: "sk-test" } });
    const or = store.agent("openrouter")!;
    store.saveAgent({ ...or, command: path.join(tmp(), "opencode") });
    const homes = await store.profile.homes([store.agent("openrouter")!]);
    expect(homes[0]).toMatchObject({ vendor: "opencode", installed: false });
    expect(homes[0]?.signedIn).toBeUndefined();
    const bin = path.join(tmp(), process.platform === "win32" ? "opencode.cmd" : "opencode");
    write(bin, "");
    fs.chmodSync(bin, 0o755);
    store.saveAgent({ ...or, command: bin });
    const found = await store.profile.homes([store.agent("openrouter")!]);
    expect(found[0]).toMatchObject({ vendor: "opencode", signedIn: true });
    expect(found[0]?.installed).toBeUndefined();
  });

  it("reads Grok's sign-in from auth.json in its home", async () => {
    setEnv("XAI_API_KEY", "");
    const store = tempStore();
    const bin = path.join(tmp(), process.platform === "win32" ? "grok.cmd" : "grok");
    write(bin, "");
    fs.chmodSync(bin, 0o755);
    store.saveAgent({ ...store.agent("grok")!, command: bin });
    const grok = store.agent("grok")!;
    expect((await store.profile.homes([grok]))[0]?.signedIn).toBeUndefined();
    write(path.join(store.profile.env(grok).GROK_HOME!, "auth.json"), "{}");
    expect((await store.profile.homes([grok]))[0]).toMatchObject({ vendor: "grok", signedIn: true });
  });

  it("asks the fake Codex for its sign-in the way the driver starts it (profile arguments first)", async () => {
    const store = tempStore();
    const codex = { ...store.agent("codex")!, command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")] };
    store.saveAgent(codex);
    expect((await store.profile.homes([store.agent("codex")!]))[0]).toMatchObject({ vendor: "codex", signedIn: true });
    expect(store.profile.login(store.agent("codex")!).args).toEqual([path.join(fixtures, "fake-codex.mjs"), "login"]);
    store.saveAgent({ ...codex, env: { FAKE_CODEX_SIGNED_OUT: "1", OPENAI_API_KEY: "", CODEX_API_KEY: "" } });
    expect((await store.profile.homes([store.agent("codex")!]))[0]).toMatchObject({ vendor: "codex", signedIn: false });
  });

  it("copies settings on first run, never plugins, skills, MCP servers, memory or sign-ins", () => {
    const usual = claudeHome();
    setEnv("CLAUDE_CONFIG_DIR", usual);
    const store = tempStore();
    const before = fs.readdirSync(usual, { recursive: true }).map(String).sort();
    store.profile.prepare(store.agent("claude")!);
    const home = path.join(store.dataDir, "homes", "claude");
    expect(JSON.parse(read(path.join(home, "settings.json")))).toEqual({ model: "opus" });
    expect(read(path.join(home, "commands", "ship.md"))).toBe("ship it");
    expect(fs.existsSync(path.join(home, "keybindings.json"))).toBe(true);
    for (const gone of ["CLAUDE.md", "rules", "projects", "skills", ".credentials.json", ".claude.json", "plugins"]) expect(fs.existsSync(path.join(home, gone))).toBe(false);
    // The usual home is only read.
    expect(fs.readdirSync(usual, { recursive: true }).map(String).sort()).toEqual(before);
    // It runs once: later edits in Somnio's home are kept.
    write(path.join(home, "settings.json"), "{}");
    store.profile.prepare(store.agent("claude")!);
    expect(read(path.join(home, "settings.json"))).toBe("{}");
  });

  it("imports memory, skills, MCP servers and plugins on request, keeping what Somnio's home has", async () => {
    const usual = claudeHome();
    setEnv("CLAUDE_CONFIG_DIR", usual);
    const store = tempStore();
    const agents = store.agents();
    const opts = store.profile.imports(agents).filter((o) => o.vendor === "claude");
    const by = Object.fromEntries(opts.map((o) => [o.kind, o]));
    expect(by.memory.items).toEqual(["CLAUDE.md", "rules/style.md", "projects/C--proj/memory"]);
    expect(by.skills.items).toEqual(["skills/lint"]);
    expect(by.mcp.items).toEqual(["docs"]);
    expect(by.plugins.items).toEqual(["kit@market"]);
    const home = path.join(store.dataDir, "homes", "claude");
    write(path.join(home, "CLAUDE.md"), "mine");
    expect(store.profile.import(agents, "claude", "memory")).toEqual(["rules/style.md", "projects/C--proj/memory"]);
    expect(read(path.join(home, "CLAUDE.md"))).toBe("mine");
    expect(read(path.join(home, "projects", "C--proj", "memory", "MEMORY.md"))).toBe("remember");
    expect(store.profile.import(agents, "claude", "skills", ["skills/lint"])).toEqual(["skills/lint"]);
    expect(store.profile.import(agents, "claude", "mcp")).toEqual(["docs"]);
    expect(JSON.parse(read(path.join(home, ".claude.json"))).mcpServers.docs).toEqual({ command: "docs-mcp" });
    expect(store.profile.import(agents, "claude", "mcp")).toEqual([]);
    expect(store.profile.import(agents, "claude", "plugins")).toEqual(["kit@market"]);
    const settings = JSON.parse(read(path.join(home, "settings.json")));
    expect(settings.enabledPlugins).toEqual({ "kit@market": true });
    expect(settings.extraKnownMarketplaces.market).toBeTruthy();
    // Plugin paths point at Somnio's copy.
    expect(JSON.parse(read(path.join(home, "plugins", "installed_plugins.json"))).plugins["kit@market"][0].installPath).toBe(path.join(home, "plugins", "cache", "kit"));
    expect(store.profile.imports(store.agents()).find((o) => o.vendor === "claude" && o.kind === "mcp")?.present).toEqual(["docs"]);
  });

  it("moves Codex settings without MCP servers, and imports them as tables", () => {
    const usual = tmp();
    write(path.join(usual, "config.toml"), ['model = "gpt-6"', "mcp_servers.inline.command = \"x\"", "", "[mcp_servers.docs]", 'command = "docs"', "", "[mcp_servers.docs.env]", 'A = "1"', "", '[projects."C:\\\\code"]', 'trust_level = "trusted"', ""].join("\n"));
    write(path.join(usual, "auth.json"), "{}");
    write(path.join(usual, "AGENTS.md"), "codex memory");
    setEnv("CODEX_HOME", usual);
    const store = tempStore();
    store.profile.prepare(store.agent("codex")!);
    const home = path.join(store.dataDir, "homes", "codex");
    const cfg = read(path.join(home, "config.toml"));
    expect(cfg).toContain('model = "gpt-6"');
    expect(cfg).toContain("trust_level");
    expect(cfg).not.toContain("mcp_servers");
    expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
    expect(store.profile.import(store.agents(), "codex", "mcp")).toEqual(["docs"]);
    const after = read(path.join(home, "config.toml"));
    expect(after).toContain("[mcp_servers.docs]");
    expect(after).toContain("[mcp_servers.docs.env]");
    expect(after).toContain('model = "gpt-6"');
  });

  it("names the MCP servers configured in the home a CLI runs with", () => {
    const usual = tmp();
    write(path.join(usual, "config.toml"), ["[mcp_servers.docs]", 'command = "docs"', ""].join("\n"));
    setEnv("CODEX_HOME", usual);
    const store = tempStore();
    const codex = store.agent("codex")!;
    expect(store.profile.ownMcp(codex, { CODEX_HOME: usual })).toEqual(["docs"]);
    expect(store.profile.ownMcp(codex, store.profile.env(codex))).toEqual([]);
  });

  it("filters JSONC, TOML and YAML settings", () => {
    expect(parseJsonc('{ // c\n "a": "//x", /* b */ "b": [1,], }')).toEqual({ a: "//x", b: [1] });
    expect(parseJsonc('{"p": "choose [A,B,]", "q": "x,}"}')).toEqual({ p: "choose [A,B,]", q: "x,}" });
    expect(dropJsonKeys(["mcpServers"])('{"mcpServers":{},"theme":"x"}')).toBe('{\n  "theme": "x"\n}\n');
    expect(dropJsonKeys(["x"])("not json")).toBeNull();
    expect(dropTomlTables(["mcp_servers"])('a = 1\n[mcp_servers."my server"]\nc = 2\n[other]\nd = 3')).toBe("a = 1\n[other]\nd = 3");
    expect(dropYamlKeys(["extensions"])("GOOSE_MODEL: x\nextensions:\n  dev:\n    enabled: true\n\nGOOSE_MODE: auto\n")).toBe("GOOSE_MODEL: x\n\nGOOSE_MODE: auto\n");
  });

  it("imports goose extensions into an existing config", () => {
    const root = tmp();
    write(path.join(root, "config", "config.yaml"), "GOOSE_MODEL: x\nextensions:\n  developer:\n    enabled: true\n  docs:\n    cmd: docs\n");
    setEnv("GOOSE_PATH_ROOT", root);
    const store = tempStore();
    store.profile.prepare(store.agent("goose")!);
    const cfg = path.join(store.dataDir, "homes", "goose", "config", "config.yaml");
    expect(read(cfg)).toBe("GOOSE_MODEL: x\n");
    expect(store.profile.imports(store.agents()).find((o) => o.vendor === "goose")).toMatchObject({ kind: "mcp", items: ["developer", "docs"], present: [] });
    expect(store.profile.import(store.agents(), "goose", "mcp", ["docs"])).toEqual(["docs"]);
    expect(read(cfg)).toBe("GOOSE_MODEL: x\nextensions:\n  docs:\n    cmd: docs\n");
    expect(store.profile.import(store.agents(), "goose", "mcp", ["developer"])).toEqual(["developer"]);
    expect(read(cfg)).toContain("  developer:\n    enabled: true");
  });

  it("lists history from the usual home and Somnio's, and brings a resumed session over", async () => {
    const usual = tmp();
    setEnv("CLAUDE_CONFIG_DIR", usual);
    const rec = (id: string, uuid: string, role: string) =>
      JSON.stringify({ type: role, sessionId: id, uuid, entrypoint: "claude-desktop", cwd: "C:\\proj", timestamp: new Date().toISOString(), message: { role, content: role === "user" ? "hi" : [{ type: "text", text: "ok" }] } });
    write(path.join(usual, "projects", "C--proj", "old.jsonl"), [rec("old", "u1", "user"), rec("old", "a1", "assistant")].join("\n") + "\n");
    write(path.join(usual, "projects", "C--proj", "old", "subagents", "agent-1.jsonl"), "");
    const store = tempStore();
    store.saveSettings({ scanHistory: true });
    for (const a of store.agents()) if (a.id !== "claude") store.saveAgent({ ...a, enabled: false });
    const home = path.join(store.dataDir, "homes", "claude");
    write(path.join(home, "projects", "C--proj", "new.jsonl"), [rec("new", "u2", "user"), rec("new", "a2", "assistant")].join("\n") + "\n");
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    expect(
      mgr
        .page({ limit: 10, origins: ["desktop"] })
        .sessions.map((s) => s.nativeId)
        .sort(),
    ).toEqual(["new", "old"]);
    (mgr as any).adoptHistory(store.agent("claude")!, "old");
    expect(read(path.join(home, "projects", "C--proj", "old.jsonl"))).toContain('"sessionId":"old"');
    expect(fs.existsSync(path.join(home, "projects", "C--proj", "old", "subagents", "agent-1.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(usual, "projects", "C--proj", "old.jsonl"))).toBe(true);
  });
});

describe("Import your settings into the library", () => {
  it("reads skills, plugins and MCP servers in the library's form", async () => {
    const usual = claudeHome();
    write(path.join(usual, "plugins", "cache", "kit", "skills", "k", "SKILL.md"), "---\nname: k\n---\nK");
    setEnv("CLAUDE_CONFIG_DIR", usual);
    const store = tempStore();
    const agents = store.agents();
    expect(store.profile.librarySource(agents, "claude", "memory")).toBeUndefined();
    expect(store.profile.librarySource(agents, "claude", "skills")).toEqual({ dirs: [path.join(usual, "skills", "lint")] });
    expect(store.profile.librarySource(agents, "claude", "plugins", ["kit@market"])).toEqual({ dirs: [path.join(usual, "plugins", "cache", "kit")] });
    expect(store.profile.librarySource(agents, "claude", "mcp")).toEqual({ mcps: { docs: { command: "docs-mcp" } } });

    const { LibraryStore } = await import("../src/library.js");
    const lib = new LibraryStore(path.join(store.dataDir, "library"));
    expect(await lib.importMcps({ docs: { command: "docs-mcp" }, web: { type: "http", url: "https://x/mcp" }, bad: { foo: 1 } }, "import:claude")).toEqual(["docs", "web"]);
    expect(await lib.importMcps({ docs: { command: "other" } }, "import:claude")).toEqual([]);
    await lib.addSkills(path.join(usual, "skills", "lint"), "import:claude");
    await lib.addPlugin(path.join(usual, "plugins", "cache", "kit"), "import:claude");
    const got = lib.get();
    expect(got.mcps.map((m) => [m.name, m.source])).toEqual([["docs", "import:claude"], ["web", "import:claude"]]);
    expect(got.skills.map((s) => s.name).sort()).toEqual(["k", "lint"]);
    expect(got.plugins.map((p) => p.id)).toEqual(["kit"]);
  });

  it("reads Codex MCP tables and OpenCode entries", async () => {
    const { tomlTablesOf, tomlValue } = await import("../src/profile.js");
    const { parseMcpMap } = await import("../src/library.js");
    const toml = ['[mcp_servers.docs]', 'command = "docs"', 'args = [', '  "-y", # comment', "  'pkg'", "]", 'enabled = false', "", "[mcp_servers.docs.env]", 'A = "1"', "", "[mcp_servers.web]", 'url = "https://x/mcp"', 'bearer_token_env_var = "TOK"', 'env_http_headers = { "X-Key" = "KEY" }', "", "[mcp_servers.broken]", "command = [unterminated", "", "[other]", "x = 1"].join("\n");
    const tables = tomlTablesOf(toml, "mcp_servers");
    expect(tables).toEqual({ docs: { command: "docs", args: ["-y", "pkg"], enabled: false, env: { A: "1" } }, web: { url: "https://x/mcp", bearer_token_env_var: "TOK", env_http_headers: { "X-Key": "KEY" } } });
    expect(tomlValue('{ a = "b", c = [1, true] }')).toEqual({ a: "b", c: [1, true] });
    const servers = parseMcpMap({ ...tables, oc: { type: "local", command: ["npx", "-y", "oc"], environment: { B: "2" } }, rem: { type: "remote", url: "https://y" } }, "import:x");
    expect(servers.docs).toMatchObject({ enabled: false, command: "docs", args: ["-y", "pkg"], env: { A: "1" } });
    expect(servers.web).toMatchObject({ transport: "http", headers: { "X-Key": "${KEY}", Authorization: "Bearer ${TOK}" } });
    expect(servers.oc).toMatchObject({ command: "npx", args: ["-y", "oc"], env: { B: "2" } });
    expect(servers.rem).toMatchObject({ transport: "http", url: "https://y" });
  });
});
