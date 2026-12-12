import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TeamPromptId, TranscriptItem } from "@somnio/protocol";

import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { fillTeamPrompt, TEAM_PROMPT_DEFAULTS, TeamPromptStore, type TeamPromptVars } from "../src/team-prompts.js";
import { cleanConfig, teamBrief } from "../src/teams.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-team-prompts-"));
const vars = (over: Partial<TeamPromptVars> = {}): TeamPromptVars => ({
  values: { name: "T", defaults: "" },
  flags: { cloud: false, local: true, passiveMemory: false },
  tool: (n) => `mcp__somnio__${n}`,
  ...over,
});
const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;

describe("Team prompts", () => {
  it("fills variables, drops lines and parts with empty ones, and never rescans values", () => {
    expect(fillTeamPrompt("Team {{name}} uses {{tool:ready}}.", vars())).toBe("Team T uses mcp__somnio__ready.");
    expect(fillTeamPrompt("a\n\n{{defaults}}\n\nb", vars())).toBe("a\n\nb");
    expect(fillTeamPrompt("x[[ (defaults {{defaults}})]]!", vars())).toBe("x!");
    expect(fillTeamPrompt("x[[ (defaults {{defaults}})]]!", vars({ values: { defaults: "agent a" } }))).toBe("x (defaults agent a)!");
    expect(fillTeamPrompt("{{if:cloud}}cloud\n{{if:local}}local", vars())).toBe("local");
    expect(fillTeamPrompt("[[Head:\n{{instructions}}]]\nend", vars())).toBe("end");
    expect(fillTeamPrompt("[[Head:\n{{instructions}}]]", vars({ values: { instructions: "{{name}} [[x]]" } }))).toBe("Head:\n{{name}} [[x]]");
    expect(fillTeamPrompt("{{unknown}} {{if:nope}}", vars())).toBe("{{unknown}} {{if:nope}}");
  });

  it("stores edits, resets them, and keeps an edit when the default changes", () => {
    const dir = tmp();
    const store = new TeamPromptStore(dir);
    expect(store.list().map((p) => [p.id, p.edited])).toEqual([["lead", false], ["thread", false], ["shared", false], ["relay", false]]);
    store.save("lead", "Lead {{name}}.");
    expect(new TeamPromptStore(dir).texts().lead).toBe("Lead {{name}}.");
    // Saving the default's own text, or null, resets.
    expect(store.save("lead", TEAM_PROMPT_DEFAULTS.lead).find((p) => p.id === "lead")).toMatchObject({ edited: false, text: TEAM_PROMPT_DEFAULTS.lead });
    store.save("thread", "Mine");
    expect(store.save("thread", null).find((p) => p.id === "thread")!.edited).toBe(false);
    expect(() => store.save("nope" as TeamPromptId, "x")).toThrow(/Unknown/);

    // A new version ships a new default: untouched prompts follow it, an edit stays and is flagged.
    store.save("thread", "Mine");
    const next = { ...TEAM_PROMPT_DEFAULTS, thread: "New thread default", lead: "New lead default" };
    const upgraded = new TeamPromptStore(dir, next);
    expect(upgraded.texts()).toMatchObject({ thread: "Mine", lead: "New lead default" });
    expect(upgraded.list().find((p) => p.id === "thread")).toMatchObject({ edited: true, stale: true, default: "New thread default", text: "Mine" });
    // Saving the edit again keeps it against the new default.
    expect(upgraded.save("thread", "Mine").find((p) => p.id === "thread")).toMatchObject({ edited: true, stale: false });
  });

  it("builds the brief from edited prompts", () => {
    const config = cleanConfig({ name: "C", instructions: "Rule." }, "s_1");
    const prompts = { ...TEAM_PROMPT_DEFAULTS, lead: "Lead of {{name}} via {{tool:start_session}}.\n{{relay}}", shared: "[[Rules: {{instructions}}]]" };
    const brief = (session: object) => teamBrief({ config, session: session as any, dirs: { memory: "/m", outputs: "/o" }, index: "", tool: (n) => `mcp__somnio__${n}`, prompts });
    expect(brief({ id: "s_1" })).toBe("<somnio-team>\nLead of C via mcp__somnio__start_session.\n\nRules: Rule.\n</somnio-team>");
    expect(brief({ id: "s_1", cloud: {} })).toContain(`Lead of C via start_session.\n${TEAM_PROMPT_DEFAULTS.relay}`);
    expect(brief({ id: "s_2", nestedUnder: "s_1" })).toContain('You are a thread of the Team "C"');
  });

  it("reaches new leads and threads through the app's calls", async () => {
    const dataDir = tmp();
    const store = new Store(dataDir);
    store.saveSettings({ scanHistory: false, systemPrompt: "native" });
    store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.flush();
    server = await startServer({ dataDir, port: 0 });
    const m = server.manager;
    m.teamPrompts.save("lead", "Edited lead brief for {{name}}.");
    m.teamPrompts.save("thread", "Edited thread brief, lead {{lead}}.");
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    await m.send(lead.id, "hello");
    const reply = await waitFor(async () => lastAssistant((await m.open(lead.id)).items)?.text);
    expect(reply).toContain("Edited lead brief for Launch.");
    expect(reply).not.toContain("You never do the work yourself");
    const out = JSON.parse(await m.mcpHost.call(lead.id, "start_session", { prompt: "do it", title: "Thread", agent: "alpha" }));
    const child = await waitFor(async () => {
      const o = await m.open(out.session_id);
      return o.summary.status === "idle" && lastAssistant(o.items) ? o : undefined;
    });
    expect(lastAssistant(child.items)!.text).toContain(`Edited thread brief, lead ${lead.id}.`);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "team-prompts.json"), "utf8")).prompts.lead.text).toBe("Edited lead brief for {{name}}.");
  });
});
