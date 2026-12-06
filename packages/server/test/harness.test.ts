import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";

import { BUILTIN_AGENTS } from "../src/defaults.js";
import { harnessSpecs, listHarness, newItemPath, template } from "../src/harness.js";
import { startServer } from "../src/server.js";
import { waitFor } from "./helpers.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-harness-"));
const agent = (id: string) => BUILTIN_AGENTS.find((a) => a.id === id)!;

describe("harness", () => {
  it("maps each vendor's user and project files", () => {
    const home = path.resolve("/h");
    const cwd = path.resolve("/p");
    const j = (...p: string[]) => path.join(...p);
    const paths = (id: string, env: Record<string, string> = {}) => harnessSpecs(agent(id), { HOME: home, ...env }, cwd).map((s) => `${s.scope}:${s.kind}:${s.path}`);
    expect(paths("claude")).toEqual(expect.arrayContaining([`user:instructions:${j(home, ".claude", "CLAUDE.md")}`, `user:mcp:${j(home, ".claude.json")}`, `project:mcp:${j(cwd, ".mcp.json")}`, `user:skill:${j(home, ".claude", "skills")}`]));
    expect(paths("codex")).toEqual(expect.arrayContaining([`user:settings:${j(home, ".codex", "config.toml")}`, `user:skill:${j(home, ".agents", "skills")}`, `project:instructions:${j(cwd, "AGENTS.md")}`]));
    expect(paths("gemini")).toContain(`user:instructions:${j(home, ".gemini", "GEMINI.md")}`);
    expect(paths("kimi")).toContain(`user:mcp:${j(home, ".kimi-code", "mcp.json")}`);
    // Output styles, keybindings, execpolicy rules and the CLIs' own .env files.
    expect(paths("claude")).toEqual(expect.arrayContaining([`user:style:${j(home, ".claude", "output-styles")}`, `project:style:${j(cwd, ".claude", "output-styles")}`, `user:settings:${j(home, ".claude", "keybindings.json")}`]));
    expect(paths("codex")).toContain(`user:rule:${j(home, ".codex", "rules")}`);
    expect(paths("gemini")).toEqual(expect.arrayContaining([`user:settings:${j(home, ".gemini", ".env")}`, `project:settings:${j(cwd, ".gemini", ".env")}`]));
    expect(template("style", ".md", "terse")).toMatch(/^---\nname: terse\n/);
    // Config-dir env overrides are honoured.
    const c = path.resolve("/c");
    expect(paths("claude", { CLAUDE_CONFIG_DIR: c })).toEqual(expect.arrayContaining([`user:instructions:${j(c, "CLAUDE.md")}`, `user:mcp:${j(c, ".claude.json")}`]));
    expect(paths("grok", { GROK_HOME: c })).toContain(`user:settings:${j(c, "config.toml")}`);
    expect(paths("kimi", { KIMI_CODE_HOME: c })).toContain(`user:mcp:${j(c, "mcp.json")}`);
  });

  it("lists shared files once and expands folders", async () => {
    const home = tmp();
    const cwd = tmp();
    fs.mkdirSync(path.join(home, ".claude", "skills", "review"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "skills", "review", "SKILL.md"), "---\nname: review\n---\n");
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# rules");
    const entries = await listHarness(["claude", "codex", "opencode"].map((id) => ({ profile: agent(id), env: { HOME: home } })), cwd);
    const agentsMd = entries.filter((e) => e.path === path.join(cwd, "AGENTS.md"));
    expect(agentsMd).toHaveLength(1);
    expect(agentsMd[0]!.agentIds).toEqual(["codex", "opencode"]);
    expect(agentsMd[0]!.exists).toBe(true);
    expect(entries.find((e) => e.name === "review")).toMatchObject({ kind: "skill", parent: path.join(home, ".claude", "skills"), format: "markdown" });
  });

  it("builds item paths and templates", () => {
    expect(newItemPath("/s", "SKILL.md", "lint")).toBe(path.join("/s", "lint", "SKILL.md"));
    for (const bad of ["a/b", "..", ".hidden", "CON", "nul.txt", "x.", "a\u0000b", "c:d"]) expect(() => newItemPath("/c", ".md", bad)).toThrow();
    expect(template("skill", "SKILL.md", "lint")).toContain("name: lint");
  });

  it("reads, writes, creates and deletes only harness files over RPC", async () => {
    const home = tmp();
    const cwd = tmp();
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    const dataDir = tmp();
    const srv = await startServer({ dataDir, port: 0 });
    const ws = new WebSocket(`${srv.url.replace("http", "ws")}/ws`);
    const replies = new Map<number, any>();
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.id) replies.set(m.id, m);
    });
    let n = 0;
    const call = async (method: string, params: unknown) => {
      const id = ++n;
      ws.send(JSON.stringify({ id, method, params }));
      const m = await waitFor(() => replies.get(id));
      if (m.error) throw new Error(m.error.message);
      return m.result;
    };
    try {
      await new Promise((r) => ws.once("open", r));
      // User files are Somnio's own home for the CLI, not the usual ~/.claude.
      const md = path.join(dataDir, "homes", "claude", "CLAUDE.md");
      expect(await call("harness.read", { path: path.join(home, ".claude", "CLAUDE.md") }).catch((e) => String(e))).toMatch(/Not a harness file/);
      expect(await call("harness.read", { path: md })).toEqual({ content: "", exists: false, rev: "absent" });
      const first = await call("harness.write", { path: md, content: "be brief", rev: "absent" });
      // The returned revision is immediately reusable, after a first save and after an overwrite.
      // Each matches what a fresh read sees once published (link for a new file, rename otherwise).
      expect((await call("harness.read", { path: md })).rev).toBe(first.rev);
      const second = await call("harness.write", { path: md, content: "be brief!", rev: first.rev });
      expect((await call("harness.read", { path: md })).rev).toBe(second.rev);
      const { rev } = await call("harness.write", { path: md, content: "be brief", rev: second.rev });
      expect(fs.readFileSync(md, "utf8")).toBe("be brief");
      // A save against a stale revision is refused and leaves the newer file alone.
      fs.writeFileSync(md, "changed by the CLI, longer");
      await expect(call("harness.write", { path: md, content: "mine", rev })).rejects.toThrow(/Changed on disk/);
      expect(fs.readFileSync(md, "utf8")).toBe("changed by the CLI, longer");
      await expect(call("harness.read", { path: "relative/CLAUDE.md" })).rejects.toThrow(/Not a harness file/);
      // A missing project folder hides project files only; user files still list.
      const listed = await call("harness.list", { cwd: path.join(cwd, "missing") });
      expect(listed.some((e: any) => e.scope === "project")).toBe(false);
      expect(listed.some((e: any) => e.path === md)).toBe(true);
      await expect(call("harness.read", { path: path.join(cwd, "AGENTS.md"), cwd: path.join(cwd, "missing") })).rejects.toThrow(/Not a folder/);
      await expect(call("harness.create", { folder: path.join(cwd, ".claude", "skills"), name: "../x", cwd })).rejects.toThrow(/Invalid name/);
      await expect(call("harness.write", { path: path.join(home, "elsewhere.txt"), content: "x", rev: "absent" })).rejects.toThrow(/Not a harness file/);
      await expect(call("harness.write", { path: md, content: "no rev" })).rejects.toThrow(/Revision required/);
      const { path: skill } = await call("harness.create", { folder: path.join(cwd, ".claude", "skills"), name: "ship", cwd });
      expect(fs.readFileSync(skill, "utf8")).toContain("name: ship");
      await expect(call("harness.create", { folder: path.join(cwd, ".claude", "skills"), name: "ship", cwd })).rejects.toThrow(/Already exists/);
      // Deleting a definition-only skill removes its folder; one with assets keeps them.
      const r1 = await call("harness.read", { path: skill, cwd });
      await call("harness.delete", { path: skill, cwd, rev: r1.rev });
      expect(fs.existsSync(path.dirname(skill))).toBe(false);
      const { path: skill2 } = await call("harness.create", { folder: path.join(cwd, ".claude", "skills"), name: "kit", cwd });
      fs.writeFileSync(path.join(path.dirname(skill2), "notes.txt"), "asset");
      const r2 = await call("harness.read", { path: skill2, cwd });
      fs.writeFileSync(skill2, "edited elsewhere, longer text");
      await expect(call("harness.delete", { path: skill2, cwd, rev: r2.rev })).rejects.toThrow(/Changed on disk/);
      await call("harness.delete", { path: skill2, cwd, rev: (await call("harness.read", { path: skill2, cwd })).rev });
      expect(fs.existsSync(skill2)).toBe(false);
      expect(fs.readFileSync(path.join(path.dirname(skill2), "notes.txt"), "utf8")).toBe("asset");
      if (process.platform !== "win32") {
        // Saving a linked file writes through the link, which stays a link.
        const src = path.join(tmp(), "dotfiles-CLAUDE.md");
        fs.writeFileSync(src, "from dotfiles");
        const linked = path.join(cwd, "CLAUDE.md");
        fs.symlinkSync(src, linked);
        const r3 = await call("harness.read", { path: linked, cwd });
        await call("harness.write", { path: linked, content: "edited", cwd, rev: r3.rev });
        expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(src, "utf8")).toBe("edited");
        // Two saves of one file through different links: one wins, the other sees the conflict.
        const alias = path.join(cwd, "AGENTS.md");
        fs.symlinkSync(src, alias);
        const base = (await call("harness.read", { path: linked, cwd })).rev;
        const results = await Promise.allSettled([call("harness.write", { path: linked, content: "via one", cwd, rev: base }), call("harness.write", { path: alias, content: "via two", cwd, rev: base })]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        // Retargeting a link to another file with identical bytes still counts as a different file.
        const twin = path.join(tmp(), "twin.md");
        fs.writeFileSync(twin, fs.readFileSync(src));
        const seen = (await call("harness.read", { path: linked, cwd })).rev;
        fs.rmSync(linked);
        fs.symlinkSync(twin, linked);
        await expect(call("harness.write", { path: linked, content: "stale", cwd, rev: seen })).rejects.toThrow(/Changed on disk/);
        // A FIFO is refused, never waited on.
        const fifo = path.join(cwd, "GEMINI.md");
        execFileSync("mkfifo", [fifo]);
        await expect(call("harness.read", { path: fifo, cwd })).rejects.toThrow(/regular file/);
      }
      if (process.platform !== "win32") {
        // A first save through a linked project folder creates the missing folder and succeeds.
        const real = tmp();
        const linkedProject = path.join(tmp(), "proj");
        fs.symlinkSync(real, linkedProject);
        const settings = path.join(linkedProject, ".claude", "settings.json");
        await call("harness.write", { path: settings, content: "{}", cwd: linkedProject, rev: "absent" });
        expect(fs.readFileSync(path.join(real, ".claude", "settings.json"), "utf8")).toBe("{}");
      }
      // Concurrent creates of one name: exactly one succeeds.
      const folder = path.join(cwd, ".claude", "agents");
      const made = await Promise.allSettled([1, 2, 3].map(() => call("harness.create", { folder, name: "twin", cwd })));
      expect(made.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await expect(call("harness.delete", { path: md, rev: "absent" })).rejects.toThrow(/folder/);
    } finally {
      ws.close();
      await srv.close();
      process.env.HOME = prevHome;
    }
  });
});
