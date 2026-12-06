import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, TranscriptItem } from "@somnio/protocol";

import { expandCommand, fill, frontMatter, fromRegistry, libraryCommand, LibraryStore, scanPlugin, SkillTools, withLibraryCommands } from "../src/library.js";
import { remoteBridge } from "../src/mcp.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { fixtures, waitFor } from "./helpers.js";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), `somnio-lib-${p}-`));
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const claude: AgentProfile = { id: "claude", name: "Claude", driver: "claude", command: "claude", args: [], env: {}, enabled: true };
const acp: AgentProfile = { id: "gemini", name: "Gemini", driver: "acp", command: "gemini", args: [], env: {}, enabled: true };

function skill(dir: string, name: string, description: string, body = "Do the thing.") {
  write(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
  write(path.join(dir, name, "scripts", "run.sh"), "echo hi\n");
}

/** A local marketplace with one plugin: a skill, a command, an MCP server using ${CLAUDE_PLUGIN_ROOT}. */
function marketplace(): string {
  const root = tmp("market");
  write(path.join(root, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "test-market", plugins: [{ name: "kit", description: "A kit", source: "./plugins/kit" }, { name: "inline", source: "./plugins/inline", strict: false, description: "Inline manifest" }] }));
  const kit = path.join(root, "plugins", "kit");
  write(path.join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "kit", version: "1.2.0", description: "A kit" }));
  skill(path.join(kit, "skills"), "review", "Review code carefully");
  write(path.join(kit, "commands", "greet.md"), "---\ndescription: Greet someone\nargument-hint: <name>\n---\nSay hello to $1 and mention $ARGUMENTS.\n");
  write(path.join(kit, "agents", "helper.md"), "---\nname: helper\n---\nHelp.\n");
  write(path.join(kit, ".mcp.json"), JSON.stringify({ mcpServers: { tools: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"], env: { KEY: "${MY_KEY}" } } } }));
  write(path.join(root, "plugins", "inline", "commands", "x.md"), "X\n");
  return root;
}

describe("library parsing", () => {
  it("reads front matter, folded blocks and quoted values", () => {
    const { data, body } = frontMatter('---\nname: a\ndescription: >\n  one\n  two\nquote: "x: y"\n---\nBody');
    expect(data).toEqual({ name: "a", description: "one two", quote: "x: y" });
    expect(body).toBe("Body");
    expect(frontMatter("no front matter").body).toBe("no front matter");
  });

  it("expands command templates and fills variables", () => {
    expect(expandCommand("---\nx: 1\n---\nHi $1, all: $ARGUMENTS", 'bob "and al"')).toBe('Hi bob, all: bob "and al"');
    expect(expandCommand("Plain prompt", "extra")).toBe("Plain prompt\n\nextra");
    expect(fill("${A}-${B:-dflt}-${C}", { A: "1" })).toBe("1-dflt-");
  });

  it("maps registry entries to servers with the inputs they need", () => {
    const npm = fromRegistry({ server: { name: "io.github.x/files", description: "Files", version: "1.0.0", packages: [{ registryType: "npm", identifier: "files-mcp", version: "1.0.0", transport: { type: "stdio" }, runtimeArguments: [{ type: "positional", value: "-y" }], packageArguments: [{ type: "named", name: "--root", value: "/tmp" }], environmentVariables: [{ name: "TOKEN", isRequired: true, isSecret: true }] }] } });
    expect(npm?.server).toMatchObject({ name: "files", transport: "stdio", command: "npx", args: ["-y", "files-mcp@1.0.0", "--root", "/tmp"], env: { TOKEN: "" }, source: "registry:io.github.x/files" });
    expect(npm?.inputs).toEqual([{ name: "TOKEN", description: undefined, required: true, secret: true, default: undefined, kind: "env" }]);
    const py = fromRegistry({ server: { name: "a/b", packages: [{ registryType: "pypi", identifier: "b-mcp", version: "2", transport: { type: "stdio" } }] } });
    expect(py?.server).toMatchObject({ command: "uvx", args: ["b-mcp==2"] });
    const remote = fromRegistry({ server: { name: "com.example/remote", remotes: [{ type: "streamable-http", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer {token}", isSecret: true }] }] } });
    expect(remote?.server).toMatchObject({ name: "remote", transport: "http", url: "https://example.com/mcp", headers: { Authorization: "" } });
    expect(remote?.inputs[0]).toMatchObject({ name: "Authorization", kind: "header", secret: true });
    expect(fromRegistry({ server: { name: "x/none" } })).toBeUndefined();
  });

  it("scans a plugin folder", () => {
    const sc = scanPlugin(path.join(marketplace(), "plugins", "kit"));
    expect(sc).toMatchObject({ name: "kit", version: "1.2.0", agents: ["helper"], hooks: false });
    expect(sc.skills.map((s) => s.name)).toEqual(["review"]);
    expect(sc.commands).toMatchObject([{ name: "greet", description: "Greet someone", argumentHint: "<name>" }]);
    expect(Object.keys(sc.mcps)).toEqual(["tools"]);
  });

  it("expands library commands only when the CLI doesn't own the name", () => {
    const dir = tmp("cmd");
    write(path.join(dir, "greet.md"), "Hello $ARGUMENTS");
    const lib = [{ name: "greet", path: path.join(dir, "greet.md"), source: "plugin:kit@m" }];
    expect(libraryCommand(lib, [], "/greet world")).toBe("Hello world");
    expect(libraryCommand(lib, [], "/kit:greet world")).toBe("Hello world");
    expect(libraryCommand(lib, [], "/other:greet world")).toBeUndefined();
    expect(libraryCommand(lib, [{ name: "greet" }], "/greet world")).toBeUndefined();
    expect(libraryCommand(lib, [], "greet world")).toBeUndefined();
    expect(withLibraryCommands([{ name: "$greet" }, { name: "compress" }], [...lib, { name: "new", path: "x" }]).map((c) => c.name)).toEqual(["$greet", "compress", "new"]);
  });
});

describe("library store", () => {
  it("adds skills, serves them natively to Claude and through the skill tool to others", async () => {
    const lib = new LibraryStore(tmp("store"));
    const src = tmp("skills");
    skill(src, "alpha", "First skill");
    skill(path.join(src, "nested"), "beta", "Second skill");
    let changed = 0;
    lib.onChange(() => changed++);
    const got = await lib.addSkills(src);
    expect(got.skills.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(changed).toBe(1);

    const c = lib.forLaunch(claude, {});
    expect(c.plugins).toEqual([lib.claudePluginDir]);
    expect(c.skills).toEqual([]);
    expect(fs.existsSync(path.join(lib.claudePluginDir, "skills", "beta", "SKILL.md"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(lib.claudePluginDir, ".claude-plugin", "plugin.json"), "utf8")).name).toBe("somnio");

    const g = lib.forLaunch(acp, {});
    expect(g.plugins).toEqual([]);
    expect(g.skills.map((s) => s.name)).toEqual(["alpha", "beta"]);

    const tools = new SkillTools((id) => (id === "s1" ? g.skills : undefined));
    expect(tools.tools("other")).toEqual([]);
    const [tool] = tools.tools("s1");
    expect(tool!.description).toContain("- alpha: First skill");
    const out = await tools.call("s1", "skill", { name: "beta" });
    expect(out).toContain("Do the thing.");
    expect(out).toContain("- scripts/run.sh");
    expect(out).not.toContain("description:");
    await expect(tools.call("s1", "skill", { name: "nope" })).rejects.toThrow(/No skill/);

    await lib.toggle("skill", "alpha", false);
    expect(lib.forLaunch(acp, {}).skills.map((s) => s.name)).toEqual(["beta"]);
    expect(fs.existsSync(path.join(lib.claudePluginDir, "skills", "alpha"))).toBe(false);
    await lib.deleteSkill("beta");
    expect(lib.forLaunch(claude, {}).plugins).toEqual([]);
    expect(fs.existsSync(lib.claudePluginDir)).toBe(false);
    // Kept across restarts.
    expect(new LibraryStore(lib.dir).get().skills.map((s) => [s.name, s.enabled])).toEqual([["alpha", false]]);
  });

  it("keeps MCP servers, fills variables per launch and refuses clashes", async () => {
    const lib = new LibraryStore(tmp("mcp"));
    await lib.saveMcp({ name: "files", enabled: true, transport: "stdio", command: "npx", args: ["-y", "x", "${ROOT}"], env: { T: "${TOKEN}" } });
    await lib.saveMcp({ name: "web", enabled: true, transport: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}" } });
    await expect(lib.saveMcp({ name: "somnio", enabled: true, transport: "stdio", command: "x" })).rejects.toThrow(/exists/);
    await expect(lib.saveMcp({ name: "bad name", enabled: true, transport: "stdio", command: "x" })).rejects.toThrow(/Names/);
    await expect(lib.saveMcp({ name: "nourl", enabled: true, transport: "http" })).rejects.toThrow(/URL/);
    await expect(lib.saveMcp({ name: "web", enabled: true, transport: "stdio", command: "x" }, "files")).rejects.toThrow(/exists/);
    const l = lib.forLaunch(acp, { ROOT: "/r", TOKEN: "t0k" });
    expect(l.servers).toEqual([
      { name: "files", transport: "stdio", command: "npx", args: ["-y", "x", "/r"], env: { T: "t0k" }, url: "", headers: {} },
      { name: "web", transport: "http", command: "", args: [], env: {}, url: "https://example.com/mcp", headers: { Authorization: "Bearer t0k" } },
    ]);
    await lib.toggle("mcp", "files", false);
    await lib.saveMcp({ name: "web2", enabled: true, transport: "http", url: "https://example.com/mcp" }, "web");
    expect(lib.forLaunch(claude, {}).servers.map((s) => s.name)).toEqual(["web2"]);
    await lib.deleteMcp("web2");
    expect(lib.get().mcps.map((m) => m.name)).toEqual(["files"]);
  });

  it("searches the MCP registry", async () => {
    const lib = new LibraryStore(tmp("reg"));
    let asked = "";
    lib.fetch = async (url) => {
      asked = url;
      return { ok: true, status: 200, json: async () => ({ servers: [{ server: { name: "a/b", packages: [{ registryType: "npm", identifier: "b", transport: { type: "stdio" } }] } }, { server: { name: "x/none" } }], metadata: { nextCursor: "n1" } }) };
    };
    const res = await lib.searchRegistry("files");
    expect(asked).toContain("search=files");
    expect(asked).toContain("version=latest");
    expect(res.next).toBe("n1");
    expect(res.servers.map((s) => s.id)).toEqual(["a/b"]);
  });

  it("installs plugins from a marketplace and translates them for every agent", async () => {
    const lib = new LibraryStore(tmp("plug"));
    const market = marketplace();
    let l = await lib.addMarketplace(market);
    const m = l.marketplaces.find((x) => x.name === "test-market")!;
    expect(m.plugins.map((p) => p.name)).toEqual(["kit", "inline"]);
    l = await lib.installPlugin("test-market", "kit");
    expect(l.plugins[0]).toMatchObject({ id: "kit@test-market", name: "kit", version: "1.2.0", skills: ["review"], commands: ["greet"], agents: ["helper"], mcps: ["tools"], enabled: true });
    expect(l.marketplaces.find((x) => x.name === "test-market")!.plugins[0]!.installed).toBe("kit@test-market");
    expect(l.skills.find((s) => s.name === "review")).toMatchObject({ source: "plugin:kit@test-market", enabled: true });

    const root = l.plugins[0]!.path;
    expect(lib.forLaunch(claude, {})).toMatchObject({ plugins: [root], servers: [], skills: [], commands: [] });
    const g = lib.forLaunch(acp, { MY_KEY: "k" });
    expect(g.servers).toEqual([{ name: "kit_tools", transport: "stdio", command: "node", args: [`${root}/server.js`], env: { KEY: "k" }, url: "", headers: {} }]);
    expect(g.skills.map((s) => s.name)).toEqual(["review"]);
    expect(g.commands.map((c) => c.name)).toEqual(["greet"]);
    expect(libraryCommand(g.commands, [], "/greet ann")).toBe("Say hello to ann and mention ann.");

    // A marketplace entry that describes the plugin itself gets a manifest Claude can read.
    l = await lib.installPlugin("test-market", "inline");
    const inline = l.plugins.find((p) => p.id === "inline@test-market")!;
    expect(JSON.parse(fs.readFileSync(path.join(inline.path, ".claude-plugin", "plugin.json"), "utf8"))).toEqual({ name: "inline", description: "Inline manifest" });

    await lib.toggle("plugin", "kit@test-market", false);
    expect(lib.forLaunch(acp, {}).servers).toEqual([]);
    await expect(lib.toggle("skill", "review", false)).rejects.toThrow(/follow their plugin/);
    await lib.deletePlugin("kit@test-market");
    expect(fs.existsSync(root)).toBe(false);
    await lib.deleteMarketplace("test-market");
    expect(lib.get().marketplaces.map((x) => x.name)).toEqual(["claude-plugins-official"]);
  });

  it("installs a plugin from a git source and adds skills from a repository", async () => {
    const repo = tmp("repo");
    const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    g("init", "-q");
    skill(path.join(repo, "plugins", "gp", "skills"), "deep", "Deep skill");
    write(path.join(repo, "plugins", "gp", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "gp" }));
    g("add", ".");
    g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    const market = tmp("gitmarket");
    write(path.join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "gm", plugins: [{ name: "gp", source: { source: "git-subdir", url: `file://${repo}`, path: "plugins/gp" } }] }));
    const lib = new LibraryStore(tmp("git"));
    await lib.addMarketplace(market);
    const l = await lib.installPlugin("gm", "gp");
    expect(l.plugins[0]).toMatchObject({ id: "gp@gm", skills: ["deep"] });
    expect(fs.readdirSync(path.join(lib.dir, "tmp"))).toEqual([]);

    const l2 = await lib.addSkills(`file://${repo}`);
    expect(l2.skills.filter((s) => !s.source?.startsWith("plugin:")).map((s) => s.name)).toEqual(["deep"]);
  });

  it("copies a local plugin folder", async () => {
    const lib = new LibraryStore(tmp("local"));
    const l = await lib.addPlugin(path.join(marketplace(), "plugins", "kit"));
    expect(l.plugins[0]).toMatchObject({ id: "kit", name: "kit" });
    await expect(lib.addPlugin(tmp("empty"))).rejects.toThrow(/Not a plugin/);
  });
});

describe("remote bridge", () => {
  let srv: http.Server | undefined;
  afterEach(() => srv?.close());

  it("forwards stdio to a streamable-HTTP server, keeping its session and reading event streams", async () => {
    const seen: { session?: string; auth?: string }[] = [];
    srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const msg = JSON.parse(body);
        seen.push({ session: req.headers["mcp-session-id"] as string | undefined, auth: req.headers.authorization });
        if (msg.id === undefined) return res.writeHead(202).end();
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: 1 } }));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } })}\n\n`);
      });
    });
    await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    const b = remoteBridge(`http://127.0.0.1:${port}/mcp`, { Authorization: "Bearer x" });
    const child = spawn(b.command, b.args, { env: { ...process.env, ...b.env }, stdio: ["pipe", "pipe", "inherit"] });
    const lines: any[] = [];
    createInterface({ input: child.stdout! }).on("line", (l) => lines.push(JSON.parse(l)));
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    await waitFor(() => lines.length >= 3);
    child.kill();
    expect(lines).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: 1 } }, { jsonrpc: "2.0", method: "notifications/progress", params: {} }, { jsonrpc: "2.0", id: 2, result: { tools: [] } }]);
    expect(seen).toEqual([{ session: undefined, auth: "Bearer x" }, { session: "sess-1", auth: "Bearer x" }, { session: "sess-1", auth: "Bearer x" }]);
  });
});

describe("library in sessions", () => {
  let server: RunningServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("gives an ACP agent the library's servers, skill tool and commands", async () => {
    const dataDir = tmp("srv");
    const store = new Store(dataDir);
    store.saveSettings({ scanHistory: false, systemPrompt: "native" });
    store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.flush();
    server = await startServer({ dataDir, port: 0 });
    const lib = (server.manager as any).library as LibraryStore;
    const src = tmp("sk");
    skill(src, "alpha-skill", "A skill", "Skill body here.");
    await lib.addSkills(src);
    await lib.addMarketplace(marketplace());
    await lib.installPlugin("test-market", "kit");
    await lib.saveMcp({ name: "extra", enabled: true, transport: "stdio", command: "node", args: ["x.js"] });

    const m = server.manager;
    const s = await m.create({ agentId: "alpha", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    const last = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as any;

    await m.send(s.id, "servers");
    const names = await waitFor(async () => last((await m.open(s.id)).items)?.text.startsWith("[") && JSON.parse(last((await m.open(s.id)).items).text));
    expect(names).toEqual(["extra", "kit_tools", "somnio"]);

    // Commands: offered next to the CLI's own, expanded on send, typed text kept in the transcript.
    const opened = await waitFor(async () => {
      const o = await m.open(s.id);
      return o.options.commands.some((c) => c.name === "greet") && o.options.commands.some((c) => c.name === "compress") ? o : undefined;
    });
    expect(opened.options.commands.find((c) => c.name === "greet")).toMatchObject({ argumentHint: "<name>" });
    await m.send(s.id, "/greet bo");
    const reply = await waitFor(async () => (last((await m.open(s.id)).items)?.text.includes("Say hello") ? last((await m.open(s.id)).items).text : undefined));
    expect(reply).toContain("You said: Say hello to bo and mention bo.");
    expect((await m.open(s.id)).items.filter((i) => i.type === "user").map((i: any) => i.text)).toContain("/greet bo");

    // The skill tool, over the agent's own stdio bridge to Somnio's MCP server.
    await m.send(s.id, `mcp skill {"name":"alpha-skill"}`);
    const skillOut = await waitFor(async () => (last((await m.open(s.id)).items)?.text.includes("Skill body") ? last((await m.open(s.id)).items).text : undefined));
    expect(skillOut).toContain('<skill name="alpha-skill"');
    expect(m.librarySkills(s.id)?.map((x) => x.name).sort()).toEqual(["alpha-skill", "review"]);
  });
});

describe("library hardening", () => {
  it("refuses marketplace plugin sources that aren't repository URLs", async () => {
    const market = tmp("evil");
    write(path.join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "evil", plugins: [{ name: "p", source: { source: "url", url: "ext::sh -c touch% /tmp/pwned" } }, { name: "q", source: { source: "url", url: "--upload-pack=touch /tmp/x" } }] }));
    const lib = new LibraryStore(tmp("evil-lib"));
    await lib.addMarketplace(market);
    await expect(lib.installPlugin("evil", "p")).rejects.toThrow(/Not a repository URL/);
    await expect(lib.installPlugin("evil", "q")).rejects.toThrow(/Not a repository URL/);
  });

  it("leaves SSE servers out where only the bridge could carry them", async () => {
    const { libraryMcp } = await import("../src/drivers/acp.js");
    const servers = [
      { name: "a", transport: "sse" as const, command: "", args: [], env: {}, url: "https://x/sse", headers: {} },
      { name: "b", transport: "http" as const, command: "", args: [], env: {}, url: "https://x/mcp", headers: {} },
    ];
    expect((libraryMcp(servers, {}) as any[]).map((s) => s.name)).toEqual(["b"]);
    expect((libraryMcp(servers, { mcpCapabilities: { sse: true, http: true } }) as any[]).map((s) => s.type)).toEqual(["sse", "http"]);
  });
});

describe("library per project", () => {
  it("turns items on or off for sessions in a project folder", async () => {
    const lib = new LibraryStore(tmp("proj"));
    const skills = tmp("projskills");
    skill(skills, "alpha", "Alpha skill");
    skill(skills, "beta", "Beta skill");
    await lib.addSkills(skills);
    await lib.saveMcp({ name: "web", enabled: true, transport: "http", url: "https://example.com/mcp" });
    await lib.saveMcp({ name: "db", enabled: false, transport: "stdio", command: "db-mcp" });
    const proj = tmp("project");
    const deep = path.join(proj, "packages", "app");
    fs.mkdirSync(deep, { recursive: true });

    await lib.setProjectOverride(proj, "mcp", "web", false);
    await lib.setProjectOverride(proj, "mcp", "db", true);
    await lib.setProjectOverride(proj, "skill", "beta", false);
    await lib.setProjectOverride(deep, "mcp", "web", true);
    await expect(lib.setProjectOverride(proj, "mcp", "nope", true)).rejects.toThrow(/Unknown/);
    await expect(lib.setProjectOverride("relative/dir", "mcp", "web", true)).rejects.toThrow(/folder/);

    const names = (cwd?: string) => lib.forLaunch(acp, {}, cwd).servers.map((s) => s.name).sort();
    expect(names()).toEqual(["web"]);
    expect(names(path.join(proj, "src"))).toEqual(["db"]);
    // The deepest project folder decides, and it only turns web on.
    expect(names(deep)).toEqual(["web"]);
    expect(lib.forLaunch(acp, {}, proj).skills.map((s) => s.name)).toEqual(["alpha"]);
    expect(lib.forLaunch(acp, {}, os.tmpdir()).skills.map((s) => s.name).sort()).toEqual(["alpha", "beta"]);

    // Claude gets a plugin with only the project's skills; elsewhere the shared one.
    const inProj = lib.forLaunch(claude, {}, proj).plugins;
    expect(inProj).toHaveLength(1);
    expect(inProj[0]).not.toBe(lib.claudePluginDir);
    expect(fs.readdirSync(path.join(inProj[0]!, "skills"))).toEqual(["alpha"]);
    expect(lib.forLaunch(claude, {}).plugins).toEqual([lib.claudePluginDir]);

    expect(lib.get().projects.find((p) => p.path === proj)?.overrides).toEqual({ "mcp:web": false, "mcp:db": true, "skill:beta": false });
    await lib.setProjectOverride(proj, "mcp", "db", null);
    await lib.deleteSkill("beta");
    expect(lib.get().projects.find((p) => p.path === proj)?.overrides).toEqual({ "mcp:web": false });
    await lib.setProject(proj, false);
    expect(lib.get().projects.map((p) => p.path)).toEqual([deep]);
  });
});

describe("library readme", () => {
  it("reads a library folder's README or SKILL.md and a repository's README, nothing outside", async () => {
    const lib = new LibraryStore(tmp("readme"));
    const skills = tmp("readmeskills");
    skill(skills, "notes", "Notes", "Write the notes.");
    await lib.addSkills(skills);
    const r = await lib.readme({ path: lib.skillDir("notes") });
    expect(r?.text.trim()).toBe("Write the notes.");
    await expect(lib.readme({ path: os.tmpdir() })).rejects.toThrow(/Not in the library/);
    const outside = path.join(tmp("secret"), "key.md");
    fs.writeFileSync(outside, "SECRET");
    const linked = path.join(lib.dir, "skills", "linked");
    fs.mkdirSync(linked, { recursive: true });
    fs.symlinkSync(outside, path.join(linked, "README.md"));
    expect(await lib.readme({ path: linked })).toBeNull();
    lib.fetch = (async (url: string) => ({ ok: url.endsWith("/README.md"), status: 200, json: async () => ({}), text: async () => `# ${url}` })) as never;
    expect((await lib.readme({ repo: "a/b" }))?.text).toBe("# https://raw.githubusercontent.com/a/b/HEAD/README.md");
    expect(await lib.readme({ repo: "../x/y" })).toBeNull();
  });
});
