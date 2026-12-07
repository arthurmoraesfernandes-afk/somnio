import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentProfile, PromptFeature } from "@somnio/protocol";

import { SessionManager } from "../src/sessions.js";
import { BUILTIN_SECTIONS } from "../src/sysprompt-sections.js";
import { compose, matches, modelMaker, modelName, PromptStore, render, sessionHarness, type PromptContext } from "../src/sysprompt.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

const ALL: PromptFeature[] = ["sessions", "browser", "artifacts", "skills", "memory", "review", "swarm", "council"];
const ctx = (p: Partial<PromptContext> = {}): PromptContext => ({
  family: "claude",
  agentId: "claude",
  agentName: "Claude",
  cwd: "/work",
  kind: "top",
  session: "s1",
  features: new Set(ALL),
  delivery: "replace",
  os: "linux",
  git: true,
  date: "2026-12-06",
  ...p,
});
const profile = (p: Partial<AgentProfile>): AgentProfile => ({ id: "x", name: "X", driver: "acp", command: "x", args: [], env: {}, enabled: true, ...p });
const ids = (c: PromptContext) => compose(BUILTIN_SECTIONS, c).ids;

describe("system prompt sections", () => {
  it("fills variables, drops lines whose variable is empty, and names Somnio's tools per CLI", () => {
    expect(render("Model: {{model}}\nFolder: {{cwd}}\n{{unknown}} stays", ctx())).toBe("Folder: /work\n{{unknown}} stays");
    expect(render("Model: {{model}}", ctx({ model: "opus" }))).toBe("Model: opus");
    expect(render("{{tool:start_session}}", ctx())).toBe("mcp__somnio__start_session");
    expect(render("{{tool:start_session}}", ctx({ family: "codex" }))).toBe("mcp__somnio__start_session");
    expect(render("{{tool:start_session}}", ctx({ family: "gemini" }))).toBe("start_session");
  });

  it("lists the session's MCP servers in the native tools part, only when there are some", () => {
    const withMcp = ctx({ features: new Set<PromptFeature>([...ALL, "mcp"]), mcp: ["somnio", "github"] });
    expect(ids(withMcp)).toContain("tools.mcp");
    expect(compose(BUILTIN_SECTIONS, withMcp).text).toContain("MCP servers connected to this session: somnio, github.");
    expect(ids(ctx())).not.toContain("tools.mcp");
    // Other CLIs keep their own prompt but still hear which servers they have.
    expect(ids({ ...withMcp, family: "other", delivery: "append" })).toContain("tools.mcp");
  });

  it("matches conditions on vendor, model, kind, role, features and delivery", () => {
    expect(matches({ family: ["codex"] }, ctx())).toBe(false);
    expect(matches({ model: "haiku" }, ctx())).toBe(false);
    expect(matches({ model: "haiku" }, ctx({ model: "claude-haiku-4-5" }))).toBe(true);
    expect(matches({ notModel: "haiku" }, ctx())).toBe(true);
    expect(matches({ model: "(" }, ctx({ model: "x" }))).toBe(false);
    expect(matches({ role: ["none"] }, ctx({ role: "worker" }))).toBe(false);
    expect(matches({ features: ["council"] }, ctx({ features: new Set(["sessions"]) }))).toBe(false);
    expect(matches({ without: ["council"] }, ctx({ features: new Set(["sessions"]) }))).toBe(true);
    expect(matches({ delivery: ["replace"] }, ctx({ delivery: "append" }))).toBe(false);
  });

  it("names the model and its maker for the identity line", () => {
    expect(modelName("claude-opus-5-5", "claude", "x")).toBe("Claude Opus 5.5");
    expect(modelName("opus", "claude", "x")).toBe("Claude Opus");
    expect(modelName("kimi-k3", "claude", "x")).toBe("Kimi K3");
    expect(modelName("claude-haiku-4-5-20251001", "claude", "x")).toBe("Claude Haiku 4.5");
    expect(modelName("gpt-6-luna", "codex", "x")).toBe("GPT 6 Luna");
    expect(modelName(undefined, "codex", "x")).toBe("GPT");
    expect(modelName("x-ai/grok-4.7", "other", "Grok")).toBe("Grok 4.7");
    expect(modelMaker("openrouter/moonshotai/kimi-k3", "other")).toBe("Moonshot AI");
    expect(modelMaker("gemini-3-pro", "gemini")).toBe("Google");
    expect(modelMaker("mystery", "other")).toBe("");
  });

  it("builds a whole prompt for CLIs whose prompt Somnio replaces, adapted to vendor and model", () => {
    const claude = ids(ctx({ model: "claude-opus-5-5" }));
    expect(claude).toContain("identity");
    expect(claude).toContain("tools.claude");
    expect(claude).toContain("somnio.council");
    expect(claude).not.toContain("tools.codex");
    expect(claude).not.toContain("model.fast");
    expect(ids(ctx({ model: "claude-haiku-4-5" }))).toContain("model.fast");
    const codex = ids(ctx({ family: "codex", model: "gpt-6.2-sol" }));
    expect(codex).toEqual(expect.arrayContaining(["identity", "tools.codex", "model.gpt"]));
    // "gemini" contains "mini", but a Pro model isn't a fast one.
    expect(ids(ctx({ family: "gemini", model: "gemini-3-pro" }))).not.toContain("model.fast");
    expect(ids(ctx({ family: "gemini", model: "gemini-2.5-flash" }))).toContain("model.fast");
    const text = compose(BUILTIN_SECTIONS, ctx({ family: "gemini" })).text;
    expect(text).toContain("You are Gemini, an AI model made by Google, running inside the Somnio Desktop App.");
    const opus = compose(BUILTIN_SECTIONS, ctx({ model: "claude-opus-5-5" })).text;
    expect(opus).toContain("You are Claude Opus 5.5, an AI model made by Anthropic, running inside the Somnio Desktop App.\nYour model id in this session is `claude-opus-5-5`.");
    expect(compose(BUILTIN_SECTIONS, ctx({ family: "codex", model: "gpt-6.2-astra" })).text).toContain("You are GPT 6.2 Astra, an AI model made by OpenAI");
    expect(text).toContain("${AvailableTools}");
    // Nothing about code only, and no vendor policy boilerplate.
    expect(text).toContain("don't assume it is about code");
    expect(text).not.toMatch(/malicious|copyright|intellectual property/i);
  });

  it("adds only Somnio's own sections to CLIs that keep their prompt", () => {
    const other = ids(ctx({ family: "other", delivery: "append" }));
    expect(other[0]).toBe("somnio");
    expect(other).not.toContain("doing-tasks");
    expect(other).not.toContain("environment");
    expect(other).toContain("somnio.sessions");
  });

  it("gives seats and nested sessions their role, without the tools meant for the person's own sessions", () => {
    const worker = ids(ctx({ role: "worker" }));
    expect(worker).toEqual(expect.arrayContaining(["role.seat", "role.worker"]));
    expect(worker).not.toContain("somnio.swarm");
    expect(worker).not.toContain("somnio.review");
    const nested = compose(BUILTIN_SECTIONS, ctx({ kind: "nested", parent: "p1" }));
    expect(nested.ids).toContain("role.nested");
    expect(nested.text).toContain("(`p1`)");
    expect(ids(ctx({ features: new Set(["sessions"]) }))).not.toContain("somnio.browser");
  });

  it("lets an agent's own harness replace it, follow it, or Settings turn it off", () => {
    const base = { agentId: "claude", agentName: "Claude", cwd: "/w", kind: "top" as const, session: "s", features: new Set<PromptFeature>(), os: "linux" as const, git: false, date: "2026-12-06" };
    const claude = profile({ id: "claude", driver: "claude", harness: { systemPrompt: "Mine.", reminders: [{ id: "r", text: "x" }] } });
    const somnio = sessionHarness(claude, undefined, BUILTIN_SECTIONS, base);
    expect(somnio.harness?.systemPromptMode).toBe("replace");
    expect(somnio.harness?.systemPrompt).toMatch(/^You are Claude[\s\S]*\n\nMine\.$/);
    expect(somnio.harness?.reminders).toHaveLength(1);
    expect(somnio.preview.delivery).toBe("replace");
    expect(sessionHarness(claude, "native", BUILTIN_SECTIONS, base).harness).toBe(claude.harness);
    const own = profile({ id: "claude", driver: "claude", harness: { systemPrompt: "Only mine.", systemPromptMode: "replace" } });
    expect(sessionHarness(own, undefined, BUILTIN_SECTIONS, base).harness?.systemPrompt).toBe("Only mine.");
    const goose = sessionHarness(profile({ id: "goose", command: "goose" }), undefined, BUILTIN_SECTIONS, base);
    expect(goose.harness?.systemPromptMode).toBe("append");
    expect(goose.preview.via).toBe("inline");
  });

  it("stores only edits, keeps removed built-ins off, and survives a broken file", () => {
    const store = tempStore();
    const p = new PromptStore(store.dataDir);
    const file = path.join(store.dataDir, "system-prompt.json");
    const list = p.list();
    expect(list.every((s) => s.builtin && !s.edited)).toBe(true);
    const edited = list.filter((s) => s.id !== "role.planner").map((s) => (s.id === "judgment" ? { ...s, body: "Use judgment." } : s));
    p.save([...edited, { id: "mine", title: "Mine", body: "Hello {{agent}}.", order: 5, when: { family: ["claude"], bogus: 1 } as never }]);
    const stored = JSON.parse(fs.readFileSync(file, "utf8")).sections.map((s: { id: string }) => s.id).sort();
    expect(stored).toEqual(["judgment", "mine", "role.planner"]);
    const after = p.list();
    expect(after.find((s) => s.id === "judgment")).toMatchObject({ edited: true, body: "Use judgment." });
    expect(after.find((s) => s.id === "role.planner")).toMatchObject({ off: true, edited: true });
    expect(after.find((s) => s.id === "mine")).toMatchObject({ builtin: false, when: { family: ["claude"] } });
    expect(() => p.save([{ id: "a b", title: "", body: "", order: 1 }])).toThrow();
    fs.writeFileSync(file, "{nope");
    expect(new PromptStore(store.dataDir).list().find((s) => s.id === "judgment")?.edited).toBe(false);
  });

  it("starts sessions with it by default: inline for ACP agents, as base instructions for Codex", async () => {
    const store = tempStore();
    store.saveSettings({ systemPrompt: "somnio" });
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")], env: {}, enabled: true });
    mgr = new SessionManager(store);
    // A folder without instruction files: those get a section of their own (project-context.test.ts).
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-sp-"));
    const s = await mgr.create({ agentId: "fake", cwd });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    await mgr.send(s.id, "one");
    const reply = await waitFor(async () => (await mgr!.open(s.id)).items.find((i) => i.type === "assistant") as { text: string } | undefined);
    expect(reply.text).toContain("<system-instructions>\n# Somnio\nYou are session");
    expect(reply.text).not.toContain("# Doing tasks");
    expect(reply.text).not.toContain("now runs with");
    // A model switch later is told once, since the prompt named the model the process started with.
    await mgr.setModel(s.id, "fake-large");
    await mgr.send(s.id, "two");
    const replies = async () => (await mgr!.open(s.id)).items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text);
    const second = (await waitFor(async () => ((await replies()).length >= 2 ? await replies() : undefined)))[1]!;
    expect(second).toContain("This session now runs with model fake-large");
    expect(second).not.toContain("<system-instructions>");
    await mgr.send(s.id, "three");
    expect((await waitFor(async () => ((await replies()).length >= 3 ? await replies() : undefined)))[2]).toBe("You said: three");

    const c = await mgr.create({ agentId: "codex", cwd });
    await waitFor(async () => (await mgr!.open(c.id)).summary.status === "idle");
    await mgr.send(c.id, "instructions");
    const got = await waitFor(async () => (await mgr!.open(c.id)).items.find((i) => i.type === "assistant") as { text: string } | undefined);
    const sent = JSON.parse(got.text);
    expect(sent.developer).toBeNull();
    expect(sent.base).toContain("You are GPT, an AI model made by OpenAI");
    expect(sent.base).toContain("## Tool guidelines");

    const preview = mgr.previewPrompt({ agentId: "codex", model: "gpt-6-luna", kind: "nested" });
    expect(preview.ids).toEqual(expect.arrayContaining(["model.fast", "model.gpt", "role.nested"]));
    expect(preview.text).toContain("Your model id in this session is `gpt-6-luna`.");
    // A project written for Claude Code reaches Codex too.
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), "Run the checks before pushing.\n");
    const withDocs = mgr.previewPrompt({ agentId: "codex", cwd });
    expect(withDocs.ids).toContain("project.instructions");
    expect(withDocs.text).toContain('<file path="CLAUDE.md">\nRun the checks before pushing.\n</file>');
    store.saveSettings({ systemPrompt: "native" });
    expect(mgr.previewPrompt({ agentId: "codex" })).toMatchObject({ delivery: "native", text: "" });
  });
});
