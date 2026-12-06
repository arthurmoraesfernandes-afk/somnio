import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import type { CatalogItem, LibraryCatalog } from "@somnio/protocol";

import { CatalogCache, catalogScore, convertGeminiExtension, githubRepo, markInstalled, tomlStrings } from "../src/library-catalog.js";
import { LibraryStore, scanPlugin } from "../src/library.js";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), `somnio-cat-${p}-`));
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const gitRepo = (dir: string) => {
  const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  g("init", "-q");
  g("add", ".");
  g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return `file://${dir}`;
};

/** A Gemini CLI extension: an MCP server, a setting, a TOML command, a context file and hooks. */
function geminiExtension(dir: string): string {
  write(
    path.join(dir, "gemini-extension.json"),
    JSON.stringify({
      name: "weather",
      version: "1.2.0",
      description: "Forecasts",
      contextFileName: "WEATHER.md",
      settings: [{ name: "Key", envVar: "WEATHER_KEY", sensitive: true }],
      mcpServers: { forecast: { command: "node", args: ["${extensionPath}${/}server.js"] }, remote: { httpUrl: "https://example.com/mcp", headers: { "X-Key": "$WEATHER_KEY" } } },
    }),
  );
  write(path.join(dir, "WEATHER.md"), "Always answer in Celsius.");
  write(path.join(dir, "commands", "fc", "today.toml"), 'description = "Today\'s forecast"\nprompt = """\nForecast for {{args}}.\n"""\n');
  write(path.join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks: { BeforeTool: [] } }));
  write(path.join(dir, "server.js"), "");
  return dir;
}

describe("catalog helpers", () => {
  it("parses GitHub URLs and scores", () => {
    expect(githubRepo("https://github.com/a/b")).toBe("a/b");
    expect(githubRepo("https://github.com/a/b.git")).toBe("a/b");
    expect(githubRepo("https://github.com/a/b/tree/main/x")).toBe("a/b");
    expect(githubRepo("git@github.com:a/b.git")).toBe("a/b");
    expect(githubRepo("https://gitlab.com/a/b")).toBeUndefined();
    expect(catalogScore(undefined)).toBeUndefined();
    expect(catalogScore(100)!).toBeLessThan(catalogScore(10_000)!);
    expect(catalogScore(1000, 10)!).toBeLessThan(catalogScore(1000, 5000)!);
    expect(catalogScore(1000, 10, 0)!).toBeLessThan(catalogScore(1000, 10, 900)!);
    expect(catalogScore(10_000_000, 10_000_000, 10_000_000)).toBe(100);
  });

  it("reads TOML strings", () => {
    expect(tomlStrings('a = "x\\ny"\nb = \'lit\\n\'\nc = """\nmulti\n"line"\n"""\nd = \'\'\'\nraw\\n\'\'\'')).toEqual({ a: "x\ny", b: "lit\\n", c: 'multi\n"line"\n', d: "raw\\n" });
  });
});

describe("Gemini extensions", () => {
  it("converts an extension into a plugin", () => {
    const dir = geminiExtension(tmp("ext"));
    expect(convertGeminiExtension(dir)).toBe(true);
    const sc = scanPlugin(dir);
    expect(sc.name).toBe("weather");
    expect(sc.version).toBe("1.2.0");
    expect(sc.mcps.forecast).toMatchObject({ transport: "stdio", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"], env: { WEATHER_KEY: "${WEATHER_KEY}" } });
    expect(sc.mcps.remote).toMatchObject({ transport: "http", url: "https://example.com/mcp" });
    expect(sc.commands.map((c) => [c.name, c.description])).toEqual([["fc-today", "Today's forecast"]]);
    expect(fs.readFileSync(sc.commands[0]!.path, "utf8")).toContain("Forecast for $ARGUMENTS.");
    expect(sc.skills.map((s) => s.name)).toEqual(["weather-guide"]);
    expect(fs.readFileSync(path.join(sc.skills[0]!.path, "SKILL.md"), "utf8")).toContain("Always answer in Celsius.");
    expect(sc.hooks).toBe(false);
    expect(convertGeminiExtension(tmp("none"))).toBe(false);
  });
});

describe("catalog cache", () => {
  const catalog = (at: number): LibraryCatalog => ({ at, items: [{ id: "github:a/b", name: "b", kind: "skills", source: "github", install: { type: "skills", source: "a/b" } }] });

  it("fetches, keeps the copy on disk and falls back when offline", async () => {
    const dir = tmp("cache");
    const c = new CatalogCache(dir);
    let calls = 0;
    c.fetch = async () => {
      calls++;
      return { ok: true, status: 200, json: async () => catalog(Date.now()) };
    };
    expect((await c.get()).items).toHaveLength(1);
    await c.get();
    expect(calls).toBe(1);
    expect(fs.existsSync(path.join(dir, "catalog.json"))).toBe(true);

    // A new process reads the disk copy without fetching.
    const c2 = new CatalogCache(dir);
    c2.fetch = async () => {
      throw new Error("offline");
    };
    expect((await c2.get()).items).toHaveLength(1);
    const forced = await c2.get(true);
    expect(forced.items).toHaveLength(1);
    expect(forced.stale).toBe(true);

    // Nothing on disk and no network: the bundled copy.
    const c3 = new CatalogCache(tmp("empty"));
    c3.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    const b = await c3.get();
    expect(Array.isArray(b.items)).toBe(true);
    expect(b.stale).toBe(true);
  });
});

describe("catalog installs", () => {
  it("installs a Gemini extension repository as a plugin", async () => {
    const url = gitRepo(geminiExtension(tmp("extrepo")));
    const lib = Object.assign(new LibraryStore(tmp("lib")), { allowLocalCatalog: true });
    const l = await lib.installCatalog({ id: "gemini:x/weather", name: "weather", kind: "plugin", source: "google", install: { type: "repo", source: url } });
    expect(l.plugins[0]).toMatchObject({ id: "weather", source: "catalog:gemini:x/weather", mcps: ["forecast", "remote"], commands: ["fc-today"], skills: ["weather-guide"] });
    expect(fs.readdirSync(path.join(lib.dir, "tmp"))).toEqual([]);
    const marked = markInstalled([{ id: "gemini:x/weather", name: "weather", kind: "plugin", source: "google", install: { type: "repo", source: url } }], l);
    expect(marked[0]!.installed).toBe(true);
  });

  it("installs a plugin from a Codex marketplace, adding the marketplace first", async () => {
    const market = tmp("codexmarket");
    write(path.join(market, ".agents", "plugins", "marketplace.json"), JSON.stringify({ name: "openai-curated", plugins: [{ name: "linear", source: { source: "local", path: "./plugins/linear" }, policy: { installation: "AVAILABLE" }, category: "Productivity" }] }));
    write(path.join(market, "plugins", "linear", ".codex-plugin", "plugin.json"), JSON.stringify({ name: "linear", version: "5.0.1", description: "Issues", skills: "./skills/", mcpServers: "./.mcp.json", apps: "./.app.json", author: { name: "L" } }));
    write(path.join(market, "plugins", "linear", ".mcp.json"), JSON.stringify({ mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp", oauth_resource: "https://mcp.linear.app/mcp" } } }));
    write(path.join(market, "plugins", "linear", "skills", "triage", "SKILL.md"), "---\nname: triage\ndescription: Triage issues\n---\n\nDo it.");
    const lib = Object.assign(new LibraryStore(tmp("lib2")), { allowLocalCatalog: true });
    const item: CatalogItem = { id: "openai:x/linear", name: "linear", kind: "plugin", source: "openai", official: true, install: { type: "plugin", marketplace: market, plugin: "linear" } };
    const l = await lib.installCatalog(item);
    expect(l.marketplaces.map((m) => m.name)).toContain("openai-curated");
    expect(l.plugins[0]).toMatchObject({ id: "linear@openai-curated", version: "5.0.1", skills: ["triage"], mcps: ["linear"] });
    const manifest = JSON.parse(fs.readFileSync(path.join(l.plugins[0]!.path, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "linear", version: "5.0.1", skills: "./skills/" });
    expect(manifest.policy).toBeUndefined();
    expect(markInstalled([item], l)[0]!.installed).toBe(true);
    // Installing again reuses the marketplace.
    await lib.installCatalog(item);
    expect(lib.get().marketplaces.filter((m) => m.name === "openai-curated")).toHaveLength(1);
  });

  it("keeps a Gemini extension's links inside its checkout and refuses name clashes and local sources", async () => {
    const dir = geminiExtension(tmp("evil"));
    const outside = tmp("outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET");
    fs.writeFileSync(path.join(outside, "target.json"), "keep");
    fs.rmSync(path.join(dir, "WEATHER.md"));
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "WEATHER.md"));
    fs.symlinkSync(path.join(outside, "target.json"), path.join(dir, ".mcp.json"));
    const url = gitRepo(dir);
    const lib = Object.assign(new LibraryStore(tmp("lib4")), { allowLocalCatalog: true });
    const l = await lib.installCatalog({ id: "gemini:x/evil", name: "weather", kind: "plugin", source: "google", install: { type: "repo", source: url } });
    expect(fs.readFileSync(path.join(outside, "target.json"), "utf8")).toBe("keep");
    expect(l.plugins[0]!.skills).toEqual([]);
    const all = fs.readdirSync(l.plugins[0]!.path, { recursive: true }).map(String);
    for (const f of all) {
      const p = path.join(l.plugins[0]!.path, f);
      if (fs.statSync(p).isFile()) expect(fs.readFileSync(p, "utf8")).not.toContain("TOP SECRET");
    }
    await expect(lib.installCatalog({ id: "gemini:y/other", name: "weather", kind: "plugin", source: "google", install: { type: "repo", source: url } })).rejects.toThrow(/already installed/);
    const strict = new LibraryStore(tmp("lib5"));
    await expect(strict.installCatalog({ id: "github:a/b", name: "b", kind: "skills", source: "github", install: { type: "skills", source: url } })).rejects.toThrow(/GitHub only/);
  });

  it("installs skills and refuses MCP entries", async () => {
    const repo = tmp("skillrepo");
    write(path.join(repo, "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: PDFs\n---\n\nRead PDFs.");
    const url = gitRepo(repo);
    const lib = Object.assign(new LibraryStore(tmp("lib3")), { allowLocalCatalog: true });
    const l = await lib.installCatalog({ id: "github:a/pdf", name: "pdf", kind: "skills", source: "github", install: { type: "skills", source: url } });
    expect(l.skills.map((s) => [s.name, s.source])).toEqual([["pdf", "catalog:github:a/pdf"]]);
    await expect(lib.installCatalog({ id: "registry:x", name: "x", kind: "mcp", source: "registry", install: { type: "mcp", server: { name: "x", enabled: true, transport: "http", url: "https://x" }, inputs: [] } })).rejects.toThrow();
  });
});
