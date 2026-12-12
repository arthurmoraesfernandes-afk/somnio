import os from "node:os";
import path from "node:path";

import type { AgentProfile, AppSettings, HistoryFormat } from "@somnio/protocol";

/** Antigravity's remote-agent screen: a new conversation in a project, or (with {id}) the same conversation again. */
export const ANTIGRAVITY_CLOUD = ["--remote-agent", "--project", "{env}", "--conversation", "{id}", "-i", "{prompt}"];
/** What builtin Antigravity profiles saved before {id} existed hold; they move to ANTIGRAVITY_CLOUD. */
export const ANTIGRAVITY_CLOUD_V1 = ["--remote-agent", "--project", "{env}", "-i", "{prompt}"];

const GEMINI_MODELS = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000";

/**
 * Agents Somnio knows out of the box. Every one of them is a plain profile the user can edit:
 * command, args, env, default model and mode. Nothing here is a permission gate.
 * Commands for ACP agents follow the official ACP registry (agentclientprotocol.com/registry).
 */
export const BUILTIN_AGENTS: AgentProfile[] = [
  { id: "claude", name: "Claude Code", driver: "claude", command: "claude", args: [], env: {}, enabled: true, color: "#d97757", historyFormat: "claude", builtin: true },
  { id: "codex", name: "Codex", driver: "codex", command: "codex", args: [], env: {}, enabled: true, color: "#10a37f", historyFormat: "codex", builtin: true },
  // The Gemini API lists every model the key can use; the CLI itself offers only a handful.
  { id: "gemini", glyph: "Ge", name: "Gemini CLI", driver: "acp", command: "gemini", args: ["--acp"], env: {}, enabled: true, color: "#4285f4", historyFormat: "gemini", modelsUrl: GEMINI_MODELS, modelsHeaders: { "x-goog-api-key": "${GEMINI_API_KEY}" }, builtin: true },
  // Google's Antigravity CLI (Gemini CLI's successor) speaks ACP; its remote agents (Google's cloud) run only in its own screen
  // (`--remote-agent` refuses --print, and `agy acp` has no remote mode), reopened by conversation id for later messages.
  { id: "antigravity", glyph: "Ag", name: "Antigravity", driver: "acp", command: "agy", args: ["acp"], env: {}, enabled: true, color: "#3186ff", cloud: ANTIGRAVITY_CLOUD, builtin: true },
  { id: "opencode", glyph: "Oc", name: "OpenCode", driver: "acp", command: "opencode", args: ["acp"], env: {}, enabled: true, color: "#f5a623", historyFormat: "opencode", builtin: true },
  // OpenRouter runs through OpenCode (any OpenRouter model, with OpenCode's own tools and permissions),
  // limited to its OpenRouter provider; OpenCode reads OPENROUTER_API_KEY. The picker adds the live catalog.
  { id: "openrouter", glyph: "Or", name: "OpenRouter", driver: "acp", command: "opencode", args: ["acp"], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: ["openrouter"] }) }, enabled: true, color: "#6467f2", defaultModel: "openrouter/openrouter/auto", modelsUrl: "https://openrouter.ai/api/v1/models", modelPrefix: "openrouter/", builtin: true },
  { id: "grok", glyph: "Gk", name: "Grok Build", driver: "acp", command: "grok", args: ["agent", "stdio"], env: {}, enabled: true, color: "#8b5cf6", historyFormat: "grok", builtin: true },
  { id: "copilot", glyph: "Co", name: "GitHub Copilot", driver: "acp", command: "copilot", args: ["--acp"], env: {}, enabled: true, color: "#6e7681", historyFormat: "copilot", builtin: true },
  { id: "qwen", glyph: "Qw", name: "Qwen Code", driver: "acp", command: "qwen", args: ["--acp"], env: {}, enabled: true, color: "#615ced", historyFormat: "qwen", builtin: true },
  { id: "cursor", glyph: "Cu", name: "Cursor Agent", driver: "acp", command: "cursor-agent", args: ["acp"], env: {}, enabled: true, color: "#9ca3af", historyFormat: "cursor", builtin: true },
  { id: "kimi", glyph: "Km", name: "Kimi Code", driver: "acp", command: "kimi", args: ["acp"], env: {}, enabled: true, color: "#1783ff", historyFormat: "kimi", builtin: true },
  { id: "kiro", glyph: "Ki", name: "Kiro CLI", driver: "acp", command: "kiro-cli", args: ["acp"], env: {}, enabled: true, color: "#7c3aed", historyFormat: "kiro", builtin: true },
  { id: "goose", glyph: "Go", name: "goose", driver: "acp", command: "goose", args: ["acp"], env: {}, enabled: true, color: "#111827", historyFormat: "goose", builtin: true },
];

export function defaultSettings(): AppSettings {
  return {
    env: {},
    defaultCwd: os.homedir(),
    defaultAgentId: "claude",
    theme: "system",
    recentCwds: [],
    scanHistory: true,
    showSubagents: true,
    showAll: false,
    notifications: true,
  };
}

export function defaultDataDir(): string {
  if (process.env.SOMNIO_HOME) return path.resolve(process.env.SOMNIO_HOME);
  return path.join(os.homedir(), ".somnio");
}

/** Default on-disk history roots, honouring each CLI's own override variable. */
export function historyRoot(format: Exclude<HistoryFormat, "none">, env: Record<string, string | undefined>): string {
  const home = os.homedir();
  switch (format) {
    case "claude":
      return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects");
    case "codex":
      return path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions");
    case "gemini":
      return path.join(env.GEMINI_CLI_HOME ? path.join(env.GEMINI_CLI_HOME, ".gemini") : path.join(home, ".gemini"), "tmp");
    case "qwen": {
      // Qwen Code's runtime folder: QWEN_RUNTIME_DIR, else QWEN_HOME, else ~/.qwen.
      const base = env.QWEN_RUNTIME_DIR || env.QWEN_HOME || path.join(home, ".qwen");
      return path.join(base.replace(/^~(?=$|[\\/])/, home), "projects");
    }
    case "grok":
      // GROK_HOME names Grok's config folder itself (default ~/.grok).
      return path.join(env.GROK_HOME || path.join(home, ".grok"), "sessions");
    case "kimi":
      // Kimi Code's home: KIMI_CODE_HOME, else ~/.kimi-code.
      return path.join(env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "sessions");
    case "copilot":
      // COPILOT_HOME names Copilot's config and state folder itself (default ~/.copilot).
      return path.join(env.COPILOT_HOME || path.join(home, ".copilot"), "session-state");
    case "cursor":
      // Cursor's transcripts live under its data folder: CURSOR_DATA_DIR, else ~/.cursor.
      return path.join(env.CURSOR_DATA_DIR?.trim() || path.join(home, ".cursor"), "projects");
    case "kiro":
      // KIRO_HOME names Kiro's folder itself (default ~/.kiro); the reader also finds its older database.
      return path.join(env.KIRO_HOME || path.join(home, ".kiro"), "sessions");
    case "goose": {
      // GOOSE_PATH_ROOT (absolute) holds data/; otherwise goose's app folders: %APPDATA%\Block\goose\data
      // on Windows, $XDG_DATA_HOME/goose (~/.local/share/goose) elsewhere, macOS included.
      const rootDir = env.GOOSE_PATH_ROOT && path.isAbsolute(env.GOOSE_PATH_ROOT) ? path.join(env.GOOSE_PATH_ROOT, "data") : undefined;
      const data =
        rootDir ??
        (process.platform === "win32" ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Block", "goose", "data") : path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "goose"));
      return path.join(data, "sessions");
    }
    case "opencode":
      // OpenCode follows XDG on every OS (Windows included): ~/.local/share/opencode.
    {
      const data = path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode");
      // OPENCODE_DB names the database itself: absolute, or relative to OpenCode's data folder.
      return env.OPENCODE_DB ? path.resolve(data, env.OPENCODE_DB) : data;
    }
  }
}
