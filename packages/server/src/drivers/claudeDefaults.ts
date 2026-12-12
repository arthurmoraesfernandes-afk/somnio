import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentDefaults, ChoiceOption } from "@somnio/protocol";

type Json = Record<string, any>;
export type Layer = { scope: "user" | "project" | "local" | "managed"; data: Json };

function readJson(file: string): Json | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function managedFile(platform: NodeJS.Platform, env: Record<string, string>): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (platform === "win32") return path.win32.join(env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files", "ClaudeCode", "managed-settings.json");
  return "/etc/claude-code/managed-settings.json";
}

/** Claude Code's settings files, lowest precedence first: user, project, local, managed. */
export function claudeSettingsLayers(env: Record<string, string>, cwd: string, read = readJson, platform = process.platform): Layer[] {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const userDir = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const files: [Layer["scope"], string][] = [
    ["user", path.join(userDir, "settings.json")],
    ["project", path.join(cwd, ".claude", "settings.json")],
    ["local", path.join(cwd, ".claude", "settings.local.json")],
    ["managed", managedFile(platform, env)],
  ];
  const layers: Layer[] = [];
  for (const [scope, file] of files) {
    const data = read(file);
    if (data) layers.push({ scope, data });
  }
  return layers;
}

const LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Major version of a canonical Claude model id: claude-opus-5-5 -> 5, claude-fable-5-2 -> 5. */
function major(model: string): number {
  const m = /-(\d+)-\d+$/.exec(model) ?? /-(\d+)$/.exec(model);
  return m ? Number(m[1]) : 0;
}

/** The documented built-in effort for a model when nothing is configured. */
export function builtinEffort(model: string): string {
  if (major(model) >= 5) return "medium";
  if (/opus-4-7$/.test(model)) return "xhigh";
  return "high";
}

/**
 * What a Claude session runs with when Somnio passes nothing, following Claude Code's documented
 * precedence: env, then settings files (managed > local > project > user), then built-in defaults.
 * pinned: a model chosen in Somnio or by a --model flag.
 * models: the CLI's own list, used to resolve aliases ("default", "opus") to a concrete model.
 */
export function claudeDefaults(layers: Layer[], env: Record<string, string>, models: ChoiceOption[], pinned?: string): AgentDefaults {
  const pick = (get: (d: Json) => unknown): { value: string; scope: Layer["scope"] } | undefined => {
    for (let i = layers.length - 1; i >= 0; i--) {
      const v = get(layers[i]!.data);
      if (typeof v === "string" && v.trim()) return { value: v.trim(), scope: layers[i]!.scope };
    }
    return undefined;
  };
  const model = pinned?.trim() || env.ANTHROPIC_MODEL?.trim() || pick((d) => d.model)?.value || env.ANTHROPIC_DEFAULT_MODEL?.trim() || "default";
  const row = models.find((m) => m.id === model);
  const concrete = row?.resolved || (model === "default" ? undefined : model);
  const mode = pick((d) => d.permissions?.defaultMode)?.value || "default";

  let effort: string | undefined;
  const envEffort = env.CLAUDE_CODE_EFFORT_LEVEL?.trim().toLowerCase();
  if (envEffort && LEVELS.has(envEffort)) effort = envEffort;
  else if (envEffort === "auto" || envEffort === "unset") effort = undefined;
  else if (concrete) {
    const base = concrete.replace(/\[1m\]$/i, "").replace(/-\d{8}$/, "");
    effort =
      pick((d) => {
        const ms = d.modelSettings;
        if (!ms || typeof ms !== "object") return undefined;
        return ms[base]?.effortLevel ?? ms[concrete]?.effortLevel ?? ms[model]?.effortLevel;
      })?.value ??
      (() => {
        const top = pick((d) => d.effortLevel);
        if (top && !(top.scope === "user" && major(base) >= 5)) return top.value;
        return undefined;
      })() ??
      builtinEffort(base);
  }
  return { model: concrete ?? model, mode, ...(effort ? { effort } : {}) };
}
