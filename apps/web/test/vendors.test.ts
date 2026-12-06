import { describe, expect, it } from "vitest";

import { agentLogo, groupByVendor, modelVendor, prettyModel, vendorOf, VENDORS } from "../src/vendors";

describe("model vendors", () => {
  it("finds the maker through router prefixes and from bare names", () => {
    expect(modelVendor("openrouter/anthropic/claude-sonnet-5")).toBe("anthropic");
    expect(modelVendor("openrouter/x-ai/grok-4.3")).toBe("xai");
    expect(modelVendor("moonshotai/kimi-k2.6")).toBe("moonshot");
    expect(modelVendor("openrouter/openrouter/auto")).toBe("openrouter");
    expect(modelVendor("gpt-6.2-sol")).toBe("openai");
    expect(modelVendor("o3-mini")).toBe("openai");
    expect(modelVendor("gemini-3-pro")).toBe("google");
    expect(modelVendor("qwen3-coder-plus")).toBe("alibaba");
    expect(modelVendor("opus")).toBe("anthropic");
    expect(modelVendor("big-pickle")).toBe("other");
  });

  it("falls back to the agent's own maker for ids that say nothing", () => {
    expect(vendorOf({ id: "default", label: "Default (recommended)" }, "claude")).toBe("anthropic");
    expect(vendorOf({ id: "auto", label: "Auto" }, "cursor")).toBe("cursor");
    expect(vendorOf({ id: "mystery", label: "Mystery" })).toBe("other");
  });

  it("groups rows in the fixed vendor order and keeps each group's order", () => {
    const row = (id: string) => ({ agentId: "a", model: { id, label: id }, vendor: modelVendor(id) });
    const groups = groupByVendor([row("gemini-3"), row("claude-b"), row("gpt-x"), row("claude-a")]);
    expect(groups.map((g) => g.vendor.id)).toEqual(["anthropic", "openai", "google"]);
    expect(groups[0]!.rows.map((r) => r.model.id)).toEqual(["claude-b", "claude-a"]);
  });

  it("ships a logo for every named vendor and for the built-in agents", () => {
    for (const v of Object.values(VENDORS)) if (v.id !== "other") expect(v.logo, v.id).toBeTruthy();
    for (const id of ["claude", "codex", "gemini", "opencode", "openrouter", "grok", "copilot", "qwen", "cursor", "kimi", "kiro", "goose"]) expect(agentLogo(undefined, id), id).toBeTruthy();
    expect(agentLogo({ id: "mine", command: "C:\\bin\\claude.exe" })).toBeTruthy();
    expect(agentLogo({ id: "mine", command: "npx" })).toBeUndefined();
  });

  it("reads bare ids as names", () => {
    expect(prettyModel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(prettyModel("sonnet[1m]")).toBe("Sonnet[1m]");
    expect(prettyModel("gpt-6.2-sol")).toBe("GPT-6.2 Sol");
    expect(prettyModel("openrouter/x-ai/grok-4.3")).toBe("Grok 4.3");
  });
});
