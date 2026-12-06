import fsp from "node:fs/promises";
import path from "node:path";

import { harnessFamily, type AgentProfile } from "@somnio/protocol";

/** A TOML basic string. */
const tomlString = (s: string) => JSON.stringify(s);

/**
 * Extra launch arguments and environment that carry an agent's harness (see AgentHarness) to CLIs
 * that read it at startup: Gemini takes a replacement system prompt from GEMINI_SYSTEM_MD and tool
 * rules from a policy file. Files live under <dataDir>/harness/<agent id>/.
 */
export async function harnessLaunch(profile: AgentProfile, dataDir: string): Promise<{ args: string[]; env: Record<string, string> }> {
  const h = profile.harness;
  const out = { args: [] as string[], env: {} as Record<string, string> };
  if (!h || harnessFamily(profile) !== "gemini") return out;
  const dir = path.join(dataDir, "harness", profile.id.replace(/[^A-Za-z0-9._-]/g, "_"));
  const sys = h.systemPrompt?.trim();
  if (sys && h.systemPromptMode === "replace") {
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, "system.md");
    await fsp.writeFile(file, `${sys}\n`);
    out.env.GEMINI_SYSTEM_MD = file;
  }
  const rules: string[] = [];
  const allow = (h.allowTools ?? []).map((t) => t.trim()).filter(Boolean);
  const deny = (h.denyTools ?? []).map((t) => t.trim()).filter(Boolean);
  if (deny.length) rules.push(`[[rule]]\ntoolName = [${deny.map(tomlString).join(", ")}]\ndecision = "deny"\npriority = 900\n`);
  if (allow.length) rules.push(`[[rule]]\ntoolName = [${allow.map(tomlString).join(", ")}]\ndecision = "allow"\npriority = 800\n`);
  if (rules.length) {
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, "policy.toml");
    await fsp.writeFile(file, `# Written by Somnio from this agent's harness tools.\n\n${rules.join("\n")}`);
    out.args.push("--policy", file);
  }
  return out;
}
