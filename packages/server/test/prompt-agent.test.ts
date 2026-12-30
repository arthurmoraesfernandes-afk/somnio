import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import type { PromptAgentTeamPrompt, PromptSection } from "@somnio/protocol";

import { Helpers, type Run } from "../src/helper-models.js";
import { areaOf, buildAgentPrompt, parseAgentReply, runPromptAgent } from "../src/prompt-agent.js";
import { TEAM_PROMPT_DEFAULTS, TeamPromptStore } from "../src/team-prompts.js";
import { cleanConfig, teamBrief } from "../src/teams.js";

const sections: PromptSection[] = [
  { id: "honesty", title: "Honesty", body: "Say what you checked.", order: 30 },
  { id: "tools.codex", title: "Codex tools", body: "Use rg.", order: 50, when: { family: ["codex"] } },
  { id: "role.side", title: "Side chats", body: "x".repeat(1000), order: 90, when: { kind: ["side"] } },
];

describe("system prompt agent", () => {
  it("sorts sections into the editor's areas", () => {
    expect(["purpose", "role.nested", "custom-1", "tools.claude", "somnio", "somnio.browser", "role.side", "role.judge", "misc.notes"].map(areaOf)).toEqual(["base", "base", "base", "native", "somnio", "somnio", "misc", "misc", "misc"]);
  });

  it("sends the scope, the focus and full bodies only for the area on screen", () => {
    const p = buildAgentPrompt({ request: "shorter please", sections, scope: { family: ["codex"] }, scopeLabel: "Codex", focus: "honesty" });
    expect(p).toContain('The person is looking at: Codex (when: {"family":["codex"]})');
    expect(p).toContain('The section open in the editor is "honesty"');
    expect(p).toContain("Say what you checked.");
    expect(p).not.toContain("x".repeat(500));
    expect(p).toContain("{{model}}");
    expect(p.trimEnd().endsWith("Person: shorter please")).toBe(true);
  });

  it("merges edits, gives new sections the scope and drops no-ops and junk", () => {
    const req = { request: "r", sections, scope: { kind: ["nested" as const] } };
    const reply = 'Sure:\n```json\n{"reply":"Shortened honesty and added a rule.","changes":[{"id":"honesty","body":"Say what you ran."},{"id":"tools.codex","title":"Codex tools","body":"Use rg.","order":50,"when":{"family":["codex"]}},{"id":"custom-1","title":"No pushes","body":"Never push."},{"id":"role.side","remove":true},{"id":"ghost","remove":true},{"id":"bad id!","body":"x"},{"id":"honesty","body":"dup"}]}\n```';
    const r = parseAgentReply(reply, req);
    expect(r.reply).toBe("Shortened honesty and added a rule.");
    expect(r.changes).toEqual([
      { id: "honesty", section: { id: "honesty", title: "Honesty", body: "Say what you ran.", order: 30 } },
      { id: "custom-1", section: { id: "custom-1", title: "No pushes", body: "Never push.", order: 300, when: { kind: ["nested"] } } },
      { id: "role.side", remove: true },
    ]);
  });

  it("passes a plain question through and refuses broken JSON", () => {
    expect(parseAgentReply("Which section do you mean?", { request: "r", sections })).toEqual({ reply: "Which section do you mean?", changes: [] });
    expect(() => parseAgentReply('{"reply": "x", changes: [}', { request: "r", sections })).toThrow(/broken/);
  });

  it("runs on the local small model and needs a request", async () => {
    const runs: string[][] = [];
    const run: Run = async (cmd, args) => (runs.push([cmd, ...args]), '{"reply":"Done","changes":[]}');
    // Nothing local on PATH: the agent says what to install.
    const h = new Helpers(() => undefined, () => ({ PATH: "" }), undefined, run);
    await expect(h.local("x")).rejects.toThrow(/Install Claude Code or Codex/);
    await expect(runPromptAgent({ request: "  ", sections }, async () => "")).rejects.toThrow(/Say what to change/);
    expect(await runPromptAgent({ request: "hi", sections }, async (p) => (p.includes("Person: hi") ? '{"reply":"Hello","changes":[]}' : ""))).toEqual({ reply: "Hello", changes: [] });
    expect(runs).toEqual([]);
  });

  const team: PromptAgentTeamPrompt[] = [
    { id: "lead", text: "Lead {{name}}; link {{sessionLink}}." },
    { id: "thread", text: "Thread [[{{if:cloud}} cloud]].", newDefault: "New thread default" },
  ];

  it("offers the Team prompts in full, with their syntax, the one on screen and a changed default", () => {
    const p = buildAgentPrompt({ request: "shorter", sections, teamPrompts: team, teamFocus: "thread" });
    expect(p).toContain("Lead {{name}}; link {{sessionLink}}.");
    expect(p).toContain('"newDefault":"New thread default"');
    expect(p).toContain("{{memoryIndex}}, {{sessionLink}}, {{models}} are filled in");
    expect(p).toContain('the "thread" prompt open');
    expect(p).toContain('"team": [<objects>]');
    // Without Team prompts the prompt stays as it was.
    expect(buildAgentPrompt({ request: "x", sections })).not.toContain("Team prompts");
  });

  it("returns Team prompt edits as whole texts, dropping unknown ids, no-ops, duplicates and blanks", () => {
    const reply = JSON.stringify({
      reply: "Shortened the lead.",
      changes: [],
      team: [{ id: "lead", text: "Lead {{name}}, {{sessionLink}}.\r\n" }, { id: "lead", text: "dup" }, { id: "thread", text: team[1]!.text }, { id: "shared", text: "not offered" }, { id: "relay", text: "  " }, { id: "nope", text: "x" }, { id: "thread" }],
    });
    expect(parseAgentReply(reply, { request: "r", sections, teamPrompts: team })).toEqual({ reply: "Shortened the lead.", changes: [], teamChanges: [{ id: "lead", text: "Lead {{name}}, {{sessionLink}}.\n" }] });
    expect(parseAgentReply('{"changes":[],"team":[{"id":"lead","text":"x"}]}', { request: "r", sections, teamPrompts: team }).reply).toBe("Done.");
  });

  it("cleans what the editor sends and keeps the brief filled after the agent's edit is saved", async () => {
    let seen = "";
    const r = await runPromptAgent(
      { request: "make it shorter", sections, teamPrompts: [...team, { id: "bogus" as never, text: "x" }, { id: "lead", text: "again" }], teamFocus: "shared" },
      async (p) => ((seen = p), JSON.stringify({ reply: "ok", changes: [], team: [{ id: "lead", text: "Lead of {{name}}. Name sessions as {{sessionLink}}." }] })),
    );
    expect(seen).not.toContain("bogus");
    expect(seen).not.toContain('"again"');
    // "shared" was not sent, so it is not the prompt on screen.
    expect(seen).not.toContain("open; ");
    expect(r.teamChanges).toEqual([{ id: "lead", text: "Lead of {{name}}. Name sessions as {{sessionLink}}." }]);

    // The editor saves it like the person's own edit; the brief still fills its variables.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-prompt-agent-"));
    const store = new TeamPromptStore(dir);
    expect(store.save("lead", r.teamChanges![0]!.text).find((p) => p.id === "lead")).toMatchObject({ edited: true, stale: false, default: TEAM_PROMPT_DEFAULTS.lead });
    const config = cleanConfig({ name: "Crew" }, "s_lead");
    const brief = teamBrief({ config, session: { id: "s_lead" } as never, dirs: { memory: "/m", outputs: "/o" }, index: "", tool: (n) => n, prompts: store.texts() });
    expect(brief).toContain("Lead of Crew. Name sessions as [");
    expect(brief).not.toContain("{{");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
