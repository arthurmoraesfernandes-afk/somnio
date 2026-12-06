import { describe, expect, it } from "vitest";

import type { PromptSection } from "@somnio/protocol";

import { Helpers, type Run } from "../src/helper-models.js";
import { areaOf, buildAgentPrompt, parseAgentReply, runPromptAgent } from "../src/prompt-agent.js";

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
});
