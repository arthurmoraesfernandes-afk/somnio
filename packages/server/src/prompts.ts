import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import { harnessFamily, type AgentProfile } from "@somnio/protocol";

/** Written whole or not at all: a CLI starting meanwhile never reads half a file. */
async function writeAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

/**
 * Prompt files no session has started with for 30 days go. Gemini CLI rereads its file while it runs
 * (memory or approval mode changes), so a file must outlive any session that may still use it.
 */
async function prune(dir: string, keep: string): Promise<void> {
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    if (name === keep || !/^system-[0-9a-f]{16}\.md$/.test(name)) continue;
    const file = path.join(dir, name);
    const st = await fsp.stat(file).catch(() => undefined);
    if (st && st.mtimeMs < cutoff) await fsp.rm(file, { force: true }).catch(() => undefined);
  }
}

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
    // Named by content: sessions of one agent can start with different prompts at the same time.
    const file = path.join(dir, `system-${createHash("sha256").update(sys).digest("hex").slice(0, 16)}.md`);
    await writeAtomic(file, `${sys}\n`);
    out.env.GEMINI_SYSTEM_MD = file;
    await prune(dir, path.basename(file));
  }
  const rules: string[] = [];
  const allow = (h.allowTools ?? []).map((t) => t.trim()).filter(Boolean);
  const deny = (h.denyTools ?? []).map((t) => t.trim()).filter(Boolean);
  if (deny.length) rules.push(`[[rule]]\ntoolName = [${deny.map(tomlString).join(", ")}]\ndecision = "deny"\npriority = 900\n`);
  if (allow.length) rules.push(`[[rule]]\ntoolName = [${allow.map(tomlString).join(", ")}]\ndecision = "allow"\npriority = 800\n`);
  if (rules.length) {
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, "policy.toml");
    await writeAtomic(file, `# Written by Somnio from this agent's harness tools.\n\n${rules.join("\n")}`);
    out.args.push("--policy", file);
  }
  return out;
}
