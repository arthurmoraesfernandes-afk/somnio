import path from "node:path";

import { describe, expect, it } from "vitest";

import { acpDefaults } from "../src/drivers/acp.js";
import { builtinEffort, claudeDefaults, claudeSettingsLayers } from "../src/drivers/claudeDefaults.js";
import { codexDefaults } from "../src/drivers/codex.js";

const MODELS = [
  { id: "default", label: "Default (recommended)", resolved: "claude-opus-5-5" },
  { id: "sonnet", label: "Sonnet", resolved: "claude-sonnet-5-5" },
  { id: "haiku", label: "Haiku", resolved: "claude-haiku-4-5" },
];

describe("claude defaults", () => {
  it("falls back to the CLI's default model, Ask mode and the model's built-in effort", () => {
    expect(claudeDefaults([], {}, MODELS)).toEqual({ model: "claude-opus-5-5", mode: "default", effort: "medium" });
  });

  it("follows settings precedence: managed > local > project > user", () => {
    const layers = [
      { scope: "user" as const, data: { model: "haiku", permissions: { defaultMode: "acceptEdits" } } },
      { scope: "project" as const, data: { model: "sonnet" } },
      { scope: "local" as const, data: { permissions: { defaultMode: "bypassPermissions" } } },
    ];
    expect(claudeDefaults(layers, {}, MODELS)).toEqual({ model: "claude-sonnet-5-5", mode: "bypassPermissions", effort: "medium" });
    const managed = [...layers, { scope: "managed" as const, data: { permissions: { defaultMode: "plan" } } }];
    expect(claudeDefaults(managed, {}, MODELS).mode).toBe("plan");
  });

  it("lets ANTHROPIC_MODEL and a pinned model beat settings", () => {
    const layers = [{ scope: "user" as const, data: { model: "sonnet" } }];
    expect(claudeDefaults(layers, { ANTHROPIC_MODEL: "haiku" }, MODELS).model).toBe("claude-haiku-4-5");
    expect(claudeDefaults(layers, { ANTHROPIC_MODEL: "haiku" }, MODELS, "claude-fable-5-2").model).toBe("claude-fable-5-2");
  });

  it("resolves effort: env, then per-model settings, then effortLevel, then the built-in level", () => {
    const user = { scope: "user" as const, data: { effortLevel: "high", modelSettings: { "claude-sonnet-5-5": { effortLevel: "low" } } } };
    expect(claudeDefaults([user], { CLAUDE_CODE_EFFORT_LEVEL: "xhigh" }, MODELS).effort).toBe("xhigh");
    expect(claudeDefaults([user], { CLAUDE_CODE_EFFORT_LEVEL: "auto" }, MODELS).effort).toBeUndefined();
    expect(claudeDefaults([user], {}, MODELS, "sonnet").effort).toBe("low");
    // A top-level effortLevel in user settings is ignored for Claude 5 models, honoured for older ones.
    expect(claudeDefaults([user], {}, MODELS).effort).toBe("medium");
    expect(claudeDefaults([user], {}, MODELS, "haiku").effort).toBe("high");
    expect(claudeDefaults([{ scope: "project", data: { effortLevel: "xhigh" } }], {}, MODELS).effort).toBe("xhigh");
  });

  it("knows the documented built-in levels", () => {
    expect(builtinEffort("claude-opus-5-5")).toBe("medium");
    expect(builtinEffort("claude-fable-5-2")).toBe("medium");
    expect(builtinEffort("claude-opus-4-7")).toBe("xhigh");
    expect(builtinEffort("claude-opus-4-5")).toBe("high");
  });

  it("reads user settings from CLAUDE_CONFIG_DIR and project files from cwd", () => {
    const seen: string[] = [];
    const read = (f: string) => (seen.push(f), f.endsWith(path.join("cfg", "settings.json")) ? { model: "opus" } : undefined);
    const layers = claudeSettingsLayers({ CLAUDE_CONFIG_DIR: "/x/cfg", HOME: "/h" }, "/repo", read, "linux");
    expect(layers).toEqual([{ scope: "user", data: { model: "opus" } }]);
    expect(seen).toContain(path.join("/repo", ".claude", "settings.local.json"));
    expect(seen).toContain("/etc/claude-code/managed-settings.json");
  });
});

describe("codex defaults", () => {
  const rows = [
    { model: "gpt-6.2-sol", isDefault: true, defaultReasoningEffort: "medium" },
    { model: "gpt-6.2-luna", isDefault: false, defaultReasoningEffort: "low" },
  ];
  it("uses config/read first, then the catalog's default model and its effort", () => {
    expect(codexDefaults({}, rows)).toEqual({ model: "gpt-6.2-sol", effort: "medium", mode: "auto" });
    expect(codexDefaults({ model: "gpt-6.2-luna", approval_policy: "never", sandbox_mode: "danger-full-access" }, rows)).toEqual({ model: "gpt-6.2-luna", effort: "low", mode: "full-access" });
    expect(codexDefaults({ model_reasoning_effort: "xhigh" }, rows).effort).toBe("xhigh");
  });
});

describe("acp defaults", () => {
  it("reads the current model, mode and effort from session/new", () => {
    expect(acpDefaults({ models: { currentModelId: "m1" }, modes: { currentModeId: "ask" } })).toEqual({ model: "m1", mode: "ask" });
    expect(acpDefaults({ configOptions: [{ id: "model", currentValue: "m2" }, { id: "x", category: "thought_level", currentValue: "high" }] })).toEqual({ model: "m2", effort: "high" });
  });
});
