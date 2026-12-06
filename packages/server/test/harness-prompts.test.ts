import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { dueReminders, harnessSupport, stripHarness, type AgentProfile } from "@somnio/protocol";

import { claudeSystemPrompt } from "../src/drivers/claude.js";
import { harnessLaunch } from "../src/prompts.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

const profile = (p: Partial<AgentProfile>): AgentProfile => ({ id: "x", name: "X", driver: "acp", command: "x", args: [], env: {}, enabled: true, ...p });

describe("harness prompts", () => {
  it("says how each CLI takes each part", () => {
    expect(harnessSupport(profile({ driver: "claude", id: "claude" }))).toEqual({ append: "native", replace: "native", tools: "native", reminders: "native" });
    expect(harnessSupport(profile({ driver: "codex" })).tools).toBe("none");
    expect(harnessSupport(profile({ id: "g2", command: "C:\\bin\\gemini.cmd" })).replace).toBe("native");
    expect(harnessSupport(profile({ id: "goose", command: "goose" }))).toEqual({ append: "inline", replace: "none", tools: "none", reminders: "inline" });
  });

  it("schedules reminders: first only, every prompt, every Nth, off", () => {
    const h = { reminders: [
      { id: "a", text: "first", every: 0 },
      { id: "b", text: "always" },
      { id: "c", text: "third", every: 3 },
      { id: "d", text: "off", off: true },
      { id: "e", text: "  " },
    ] };
    expect(dueReminders(h, 1).map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(dueReminders(h, 2).map((r) => r.id)).toEqual(["b"]);
    expect(dueReminders(h, 4).map((r) => r.id)).toEqual(["b", "c"]);
    expect(dueReminders(undefined, 1)).toEqual([]);
  });

  it("hides the added text from a prompt", () => {
    expect(stripHarness("hello\n\n<somnio-harness>\n<system-reminder>x</system-reminder>\n</somnio-harness>")).toBe("hello");
    expect(stripHarness("plain")).toBe("plain");
  });

  it("builds Claude's system prompt option", () => {
    expect(claudeSystemPrompt(undefined)).toEqual({ type: "preset", preset: "claude_code" });
    expect(claudeSystemPrompt({ systemPrompt: " be brief " })).toEqual({ type: "preset", preset: "claude_code", append: "be brief" });
    expect(claudeSystemPrompt({ systemPrompt: "only this", systemPromptMode: "replace" })).toBe("only this");
  });

  it("gives Gemini a system prompt file and a policy file", async () => {
    const store = tempStore();
    const out = await harnessLaunch(profile({ id: "gemini", command: "gemini", harness: { systemPrompt: "You are terse.", systemPromptMode: "replace", denyTools: ["run_shell_command"], allowTools: ["read_file", "glob"] } }), store.dataDir);
    expect(fs.readFileSync(out.env.GEMINI_SYSTEM_MD!, "utf8")).toBe("You are terse.\n");
    expect(out.args[0]).toBe("--policy");
    const policy = fs.readFileSync(out.args[1]!, "utf8");
    expect(policy).toContain('toolName = ["run_shell_command"]\ndecision = "deny"');
    expect(policy).toContain('toolName = ["read_file", "glob"]\ndecision = "allow"');
    // Appending isn't a Gemini startup option (it goes inline), and other CLIs get nothing here.
    expect(await harnessLaunch(profile({ id: "gemini", command: "gemini", harness: { systemPrompt: "x" } }), store.dataDir)).toEqual({ args: [], env: {} });
    expect(await harnessLaunch(profile({ id: "goose", command: "goose", harness: { systemPrompt: "x", systemPromptMode: "replace" } }), store.dataDir)).toEqual({ args: [], env: {} });
  });

  it("adds inline parts to what an ACP agent receives, not to the transcript", async () => {
    const store = tempStore();
    store.saveAgent({
      id: "fake",
      name: "Fake",
      driver: "acp",
      command: process.execPath,
      args: [path.join(fixtures, "fake-acp.mjs")],
      env: {},
      enabled: true,
      harness: { systemPrompt: "Be kind.", reminders: [{ id: "r", text: "Check tests.", every: 2 }] },
    });
    mgr = new SessionManager(store);
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    const replies = async () => (await mgr!.open(s.id)).items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text);
    await mgr.send(s.id, "one");
    await waitFor(async () => (await replies()).length === 1);
    await mgr.send(s.id, "two");
    await waitFor(async () => (await replies()).length === 2);
    await mgr.send(s.id, "three");
    await waitFor(async () => (await replies()).length === 3);
    const [r1, r2, r3] = await replies();
    expect(r1).toBe("You said: one\n\n<somnio-harness>\n<system-instructions>\nBe kind.\n</system-instructions>\n<system-reminder>\nCheck tests.\n</system-reminder>\n</somnio-harness>");
    // The system prompt goes once per process; the reminder every second prompt.
    expect(r2).toBe("You said: two");
    expect(r3).toBe("You said: three\n\n<somnio-harness>\n<system-reminder>\nCheck tests.\n</system-reminder>\n</somnio-harness>");
    const prompts = (await mgr.open(s.id)).items.filter((i) => i.type === "user").map((i) => (i as { text: string }).text);
    expect(prompts).toEqual(["one", "two", "three"]);
  });

  it("starts a Codex thread with the harness system prompt", async () => {
    const store = tempStore();
    const base = { id: "codex", name: "Codex", driver: "codex" as const, command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")], env: {}, enabled: true };
    store.saveAgent({ ...base, harness: { systemPrompt: "Extra rules." } });
    mgr = new SessionManager(store);
    const ask = async () => {
      const s = await mgr!.create({ agentId: "codex", cwd: process.cwd() });
      await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
      await mgr!.send(s.id, "instructions");
      const reply = await waitFor(async () => (await mgr!.open(s.id)).items.find((i) => i.type === "assistant") as { text: string } | undefined);
      return JSON.parse(reply.text);
    };
    expect(await ask()).toEqual({ base: null, developer: "Extra rules." });
    store.saveAgent({ ...base, harness: { systemPrompt: "Whole prompt.", systemPromptMode: "replace" } });
    expect(await ask()).toEqual({ base: "Whole prompt.", developer: null });
  });
});
