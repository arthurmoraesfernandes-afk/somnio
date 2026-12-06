/**
 * Every setting and environment variable Somnio offers for each vendor CLI, in plain English.
 *
 * Sources: each CLI's published settings schema or reference (Claude Code settings JSON schema
 * and env-vars page, Codex config.schema.json, Gemini CLI and Qwen Code settings schemas,
 * OpenCode config schema, Grok Build settings reference, Kimi Code config docs, `copilot help
 * config` / `copilot help environment`, the Cursor agent's own config schema, Kiro's settings
 * reference, goose's environment-variable guide), checked against the installed binaries.
 *
 * Left out on purpose: enterprise / managed-policy keys, third-party inference gateways (Bedrock,
 * Vertex, Foundry, custom base URLs, proxies, mTLS), credentials, telemetry exporters, and the
 * terminal UI's own cosmetics, which do nothing inside Somnio.
 *
 * `settings` is what the vendor's own CLI or desktop app shows in its settings screen; the rest
 * is `advanced`. Every value comes from a fixed list.
 */

export type VendorSettingValue = string | number | boolean;

export interface VendorSettingOption {
  value: VendorSettingValue;
  label: string;
}

export interface VendorSetting {
  /** Dotted key in the vendor's settings file, or the variable's name when `env`. */
  key: string;
  /** An environment variable, saved in the agent's environment. */
  env?: boolean;
  label: string;
  /** What it does, in plain English. */
  help: string;
  group: string;
  /** Not in the vendor's own settings screen. */
  advanced?: boolean;
  options: VendorSettingOption[];
  /** Also offer the agent's live model list (or the efforts of its models). */
  source?: "models";
  /** What the CLI does when it is not set, as shown to the user. */
  default?: string;
}

export interface VendorSettingsSpec {
  vendor: string;
  /** The settings file, relative to the CLI's config folder. */
  file: string;
  format: "json" | "toml" | "yaml";
  /** Keys are stored flat ("chat.defaultModel": …) rather than nested. */
  flat?: boolean;
  settings: VendorSetting[];
}

// ---------------------------------------------------------------------------------------------
// Option builders.

const ON_OFF: VendorSettingOption[] = [
  { value: true, label: "On" },
  { value: false, label: "Off" },
];
const ENV_ON: VendorSettingOption[] = [{ value: "1", label: "On" }];
const ENV_ON_OFF: VendorSettingOption[] = [
  { value: "1", label: "On" },
  { value: "0", label: "Off" },
];
const ENV_TRUE_FALSE: VendorSettingOption[] = [
  { value: "true", label: "On" },
  { value: "false", label: "Off" },
];

const words = (v: string) => {
  const s = v.replace(/[-_]/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};
/** Values shown as words ("auto-edit" -> "Auto edit"), or with the labels given. */
function pick(...values: (string | [string, string])[]): VendorSettingOption[] {
  return values.map((v) => (Array.isArray(v) ? { value: v[0], label: v[1] } : { value: v, label: words(v) }));
}
/** Numbers with a unit; `asText` stores them as strings (environment variables). */
function nums(values: number[], unit = "", asText = false, scale = 1): VendorSettingOption[] {
  return values.map((n) => ({ value: asText ? String(n * scale) : n * scale, label: `${n.toLocaleString("en-US")}${unit ? ` ${unit}` : ""}` }));
}
const ms = (secs: number[]) => nums(secs, "s", true, 1000).map((o, i) => ({ ...o, label: dur(secs[i]!) }));
function dur(s: number): string {
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} h`;
  if (s >= 60 && s % 60 === 0) return `${s / 60} min`;
  return `${s} s`;
}
const EFFORTS = pick("low", "medium", "high", "xhigh", "max");

type Def = Omit<VendorSetting, "group" | "advanced">;
/** A group of settings; `advanced` marks the whole group. */
function group(name: string, advanced: boolean, defs: Def[]): VendorSetting[] {
  return defs.map((d) => ({ ...d, group: name, ...(advanced ? { advanced: true } : {}) }));
}

// ---------------------------------------------------------------------------------------------
// Claude Code: ~/.claude/settings.json + environment.

const CLAUDE: VendorSettingsSpec = {
  vendor: "claude",
  file: "settings.json",
  format: "json",
  settings: [
    ...group("Model", false, [
      { key: "model", label: "Default model", help: "The model new sessions start on.", options: pick(["default", "Default (recommended)"], "opus", "sonnet", "haiku", "fable", "opusplan"), source: "models", default: "Recommended" },
      { key: "effortLevel", label: "Effort", help: "How much reasoning Claude spends on each answer. Higher is slower and costs more, but handles harder problems.", options: pick("low", "medium", "high", "xhigh"), default: "The model's own default" },
      { key: "alwaysThinkingEnabled", label: "Thinking", help: "Let Claude think before answering in every session.", options: ON_OFF, default: "On for models that support it" },
      { key: "fastMode", label: "Fast mode", help: "Faster output from the same model at a higher price per token.", options: ON_OFF, default: "Off" },
      { key: "advisorModel", label: "Advisor model", help: "The model behind the advisor tool, which Claude can ask for a second opinion.", options: pick("opus", "sonnet", "fable"), source: "models", default: "Chosen by Claude Code" },
      { key: "outputStyle", label: "Output style", help: "How answers are written: the default concise style, Explanatory (adds insights while working), Learning (asks you to write small pieces) or Proactive.", options: pick(["default", "Default"], "Explanatory", "Learning", "Proactive"), default: "Default" },
      { key: "language", label: "Response language", help: "The language Claude answers in by default.", options: pick("english", "portuguese", "spanish", "french", "german", "italian", "japanese", "korean", "chinese", "russian"), default: "The language you write in" },
    ]),
    ...group("Permissions", false, [
      { key: "permissions.defaultMode", label: "Permission mode", help: "What Claude may do without asking. Manual asks before edits and commands; Accept edits lets it edit files; Plan only reads; Auto lets a classifier approve safe actions; Don't ask refuses anything not pre-approved; Bypass allows everything.", options: pick(["default", "Manual"], ["acceptEdits", "Accept edits"], ["plan", "Plan"], ["auto", "Auto"], ["dontAsk", "Don't ask"], ["bypassPermissions", "Bypass permissions"]), default: "Manual" },
      { key: "useAutoModeDuringPlan", label: "Auto-approve reads while planning", help: "In plan mode, let the auto-mode classifier approve safe read-only actions.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Memory and context", false, [
      { key: "autoMemoryEnabled", label: "Auto memory", help: "Let Claude save useful facts about each project to its memory folder and recall them later.", options: ON_OFF, default: "On" },
      { key: "autoCompactEnabled", label: "Auto compact", help: "Summarise the conversation automatically when the context window is nearly full.", options: ON_OFF, default: "On" },
      { key: "includeGitInstructions", label: "Git workflow instructions", help: "Include Claude Code's built-in commit and pull request instructions in the system prompt.", options: ON_OFF, default: "On" },
      { key: "respectGitignore", label: "Respect .gitignore", help: "Leave gitignored files out of @ file suggestions.", options: ON_OFF, default: "On" },
      { key: "fileCheckpointingEnabled", label: "File checkpoints", help: "Snapshot edited files so a rewind can restore them.", options: ON_OFF, default: "On" },
    ]),
    ...group("Updates and storage", false, [
      { key: "autoUpdatesChannel", label: "Update channel", help: "Latest gets every release; Stable gets a version about a week old that skips releases with major regressions.", options: pick("latest", "stable"), default: "Latest" },
      { key: "cleanupPeriodDays", label: "Keep sessions for", help: "How long old transcripts, worktrees and backups are kept before cleanup.", options: nums([7, 14, 30, 60, 90, 180, 365], "days"), default: "30 days" },
    ]),
    ...group("Tools and features", true, [
      { key: "askUserQuestionTimeout", label: "Question timeout", help: "How long an unanswered multiple-choice question waits before Claude carries on with what was selected.", options: pick(["60s", "1 min"], ["5m", "5 min"], ["10m", "10 min"], ["never", "Never"]), default: "Never" },
      { key: "showThinkingSummaries", label: "Thinking summaries", help: "Generate summaries of Claude's thinking so they can be shown in the transcript.", options: ON_OFF, default: "Off" },
      { key: "disableAllHooks", label: "Turn off hooks", help: "Stop every hook and status line command from running.", options: ON_OFF, default: "Off" },
      { key: "disableBundledSkills", label: "Turn off bundled skills", help: "Remove the skills and workflows that ship with Claude Code.", options: ON_OFF, default: "Off" },
      { key: "disableWorkflows", label: "Turn off workflows", help: "Turn off dynamic multi-agent workflows.", options: ON_OFF, default: "Off" },
      { key: "workflowSizeGuideline", label: "Workflow size", help: "How many agents Claude aims for when it writes a workflow. Advice, not a hard cap.", options: pick("unrestricted", "small", "medium", "large"), default: "Unrestricted" },
      { key: "workflowKeywordTriggerEnabled", label: "\"ultracode\" keyword", help: "Start a dynamic workflow when a prompt contains the word ultracode.", options: ON_OFF, default: "On" },
      { key: "disableSkillShellExecution", label: "Block shell in skills", help: "Stop skills and custom commands from running inline shell snippets.", options: ON_OFF, default: "Off" },
      { key: "enableAllProjectMcpServers", label: "Trust project MCP servers", help: "Approve every MCP server listed in a project's .mcp.json without asking.", options: ON_OFF, default: "Off (asks per server)" },
      { key: "disableClaudeAiConnectors", label: "Turn off claude.ai connectors", help: "Don't load the MCP connectors from your claude.ai account.", options: ON_OFF, default: "Off" },
      { key: "enableArtifact", label: "Artifact tool", help: "Let Claude publish session output as a private web page on claude.ai.", options: ON_OFF, default: "Follows your account" },
      { key: "skillListingBudgetFraction", label: "Skill list budget", help: "Share of the context window kept for the list of skills Claude sees each turn.", options: [0.005, 0.01, 0.02, 0.05].map((v) => ({ value: v, label: `${v * 100}%` })), default: "1%" },
      { key: "skillListingMaxDescChars", label: "Skill description length", help: "Longest description shown per skill in that list; longer ones are cut.", options: nums([512, 1024, 1536, 3072], "characters"), default: "1,536 characters" },
      { key: "disableRemoteControl", label: "Turn off Remote Control", help: "Block Remote Control, which lets the Claude app on your phone drive this session.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Models and thinking", true, [
      { key: "CLAUDE_CODE_SUBAGENT_MODEL", env: true, label: "Subagent model", help: "Default model for subagents, agent teammates and workflow agents.", options: pick("opus", "sonnet", "haiku", "fable"), source: "models", default: "Chosen per subagent" },
      { key: "CLAUDE_CODE_SUBAGENT_EFFORT", env: true, label: "Subagent effort", help: "Default effort for subagents and workflow agents.", options: EFFORTS, default: "Same as the session" },
      { key: "CLAUDE_CODE_EFFORT_LEVEL", env: true, label: "Force effort", help: "Effort for every session; wins over the effort picker and settings.", options: EFFORTS, default: "Not forced" },
      { key: "MAX_THINKING_TOKENS", env: true, label: "Thinking budget", help: "Fixed token budget for thinking on models that use one (adaptive models ignore it unless adaptive thinking is off).", options: nums([1024, 4000, 8000, 16000, 32000, 63999], "tokens", true), default: "Chosen by the model" },
      { key: "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING", env: true, label: "Turn off adaptive thinking", help: "Use the fixed thinking budget above instead of letting the model decide how long to think.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_FAST_MODE", env: true, label: "Turn off fast mode", help: "Remove fast mode entirely.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_ULTRATHINK", env: true, label: "Turn off \"ultrathink\"", help: "Stop the word ultrathink in a prompt from raising effort for that turn.", options: ENV_ON, default: "Off" },
      { key: "ANTHROPIC_DEFAULT_OPUS_MODEL", env: true, label: "\"opus\" means", help: "The exact model the opus alias picks.", options: [], source: "models", default: "Latest Opus" },
      { key: "ANTHROPIC_DEFAULT_SONNET_MODEL", env: true, label: "\"sonnet\" means", help: "The exact model the sonnet alias picks.", options: [], source: "models", default: "Latest Sonnet" },
      { key: "ANTHROPIC_DEFAULT_HAIKU_MODEL", env: true, label: "\"haiku\" means", help: "The exact model the haiku alias picks; also used for background tasks such as titles.", options: [], source: "models", default: "Latest Haiku" },
    ]),
    ...group("Context and prompt", true, [
      { key: "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", env: true, label: "Compact at", help: "How full the context gets before automatic compaction starts.", options: nums([50, 60, 70, 80, 90, 95], "%", true), default: "Near the limit" },
      { key: "DISABLE_AUTO_COMPACT", env: true, label: "Turn off auto compact", help: "Never compact on its own; /compact still works.", options: ENV_ON, default: "Off" },
      { key: "DISABLE_COMPACT", env: true, label: "Turn off all compaction", help: "No compaction at all, including /compact.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_CLAUDE_MDS", env: true, label: "Skip CLAUDE.md files", help: "Don't load any CLAUDE.md or memory files into the conversation.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT", env: true, label: "Short system prompt", help: "Use a shorter system prompt with brief tool descriptions (On) or the full one (Off).", options: ENV_ON_OFF, default: "Depends on the model" },
      { key: "CLAUDE_CODE_PROMPT_CACHE_TTL", env: true, label: "Prompt cache lifetime", help: "How long cached prompt prefixes live. One hour helps across breaks but costs more to write.", options: pick(["5m", "5 min"], ["1h", "1 h"]), default: "5 min" },
      { key: "DISABLE_PROMPT_CACHING", env: true, label: "Turn off prompt caching", help: "Send the full prompt every turn instead of reusing a cached prefix (slower and costlier).", options: ENV_ON, default: "Off" },
    ]),
    ...group("Shell and files", true, [
      { key: "BASH_DEFAULT_TIMEOUT_MS", env: true, label: "Command timeout", help: "How long a shell command may run before it is stopped, unless Claude asks for longer.", options: ms([60, 120, 300, 600, 1800]), default: "2 min" },
      { key: "BASH_MAX_TIMEOUT_MS", env: true, label: "Longest command timeout", help: "The most time Claude may ask for when it runs a long command.", options: ms([300, 600, 1800, 3600, 7200]), default: "10 min" },
      { key: "BASH_MAX_OUTPUT_LENGTH", env: true, label: "Command output kept", help: "How many characters of a command's output Claude reads back.", options: nums([30000, 60000, 100000, 150000], "characters", true), default: "30,000 characters" },
      { key: "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR", env: true, label: "Stay in the project folder", help: "Go back to the project folder after every shell command.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS", env: true, label: "File read limit", help: "Largest file read, in tokens, before Claude has to read in pieces.", options: nums([25000, 50000, 100000], "tokens", true), default: "25,000 tokens" },
      { key: "CLAUDE_CODE_GLOB_HIDDEN", env: true, label: "Find hidden files", help: "Include dotfiles when Claude searches for files by name.", options: ENV_TRUE_FALSE, default: "On" },
      { key: "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", env: true, label: "Turn off background tasks", help: "Commands and subagents always run in the foreground.", options: ENV_ON, default: "Off" },
      { key: "USE_BUILTIN_RIPGREP", env: true, label: "Bundled ripgrep", help: "Search with the ripgrep shipped with Claude Code (On) or the one on your PATH (Off).", options: ENV_ON_OFF, default: "On" },
    ]),
    ...group("Web and MCP", true, [
      { key: "CLAUDE_CODE_DISABLE_WEB_FETCH", env: true, label: "Turn off web fetch", help: "Remove the tool that opens web pages. Web search stays.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION", env: true, label: "Web searches per session", help: "Most web searches in one session.", options: nums([20, 50, 100, 200, 500], "", true), default: "200" },
      { key: "MCP_TIMEOUT", env: true, label: "MCP startup timeout", help: "How long an MCP server may take to start.", options: ms([10, 30, 60, 120]), default: "30 s" },
      { key: "MCP_TOOL_TIMEOUT", env: true, label: "MCP tool timeout", help: "How long one MCP tool call may run.", options: ms([60, 300, 600, 1800, 3600]), default: "About 28 h" },
      { key: "MAX_MCP_OUTPUT_TOKENS", env: true, label: "MCP output limit", help: "Largest MCP tool result Claude accepts, in tokens.", options: nums([10000, 25000, 50000, 100000], "tokens", true), default: "25,000 tokens" },
      { key: "ENABLE_CLAUDEAI_MCP_SERVERS", env: true, label: "claude.ai MCP servers", help: "Load the MCP servers from your claude.ai account.", options: ENV_TRUE_FALSE, default: "On" },
    ]),
    ...group("Subagents", true, [
      { key: "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", env: true, label: "Subagents at once", help: "How many subagents may run at the same time.", options: nums([2, 5, 10, 20, 50], "", true), default: "20 or more" },
      { key: "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", env: true, label: "Subagent depth", help: "How many layers deep subagents may start their own subagents.", options: nums([1, 2, 3, 5], "", true), default: "3" },
      { key: "CLAUDE_CODE_FORK_SUBAGENT", env: true, label: "Forks", help: "Let Claude fork the conversation into a parallel copy on its own.", options: ENV_ON_OFF, default: "On" },
      { key: "CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS", env: true, label: "Turn off Explore and Plan agents", help: "Remove the built-in Explore and Plan subagents.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS", env: true, label: "Agent teams", help: "Experimental: let Claude lead a team of agents that talk to each other.", options: ENV_ON, default: "Off" },
    ]),
    ...group("Network, updates and privacy", true, [
      { key: "API_TIMEOUT_MS", env: true, label: "Request timeout", help: "How long one request waits for the API to start answering.", options: ms([60, 300, 600, 1200]), default: "10 min" },
      { key: "CLAUDE_CODE_MAX_RETRIES", env: true, label: "Retries", help: "How many times a failed request is retried.", options: nums([0, 3, 5, 10, 20], "", true), default: "10" },
      { key: "DISABLE_AUTOUPDATER", env: true, label: "Turn off auto-update", help: "Don't update Claude Code in the background.", options: ENV_ON, default: "Off" },
      { key: "DISABLE_ERROR_REPORTING", env: true, label: "Turn off error reports", help: "Don't send crash and error reports.", options: ENV_ON, default: "Off" },
      { key: "DO_NOT_TRACK", env: true, label: "Turn off telemetry", help: "Don't send usage telemetry.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", env: true, label: "Essential traffic only", help: "Turn off updates, telemetry, error reports and feedback in one go.", options: ENV_ON, default: "Off" },
      { key: "DISABLE_COST_WARNINGS", env: true, label: "Hide cost warnings", help: "Don't show cost warning messages.", options: ENV_ON, default: "Off" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Codex: ~/.codex/config.toml + environment.

const CODEX: VendorSettingsSpec = {
  vendor: "codex",
  file: "config.toml",
  format: "toml",
  settings: [
    ...group("Model", false, [
      { key: "model", label: "Default model", help: "The model new threads start on.", options: [], source: "models", default: "Chosen by Codex" },
      { key: "model_reasoning_effort", label: "Reasoning effort", help: "How hard the model thinks before answering. Higher is slower and uses more of your plan.", options: pick("none", "minimal", "low", "medium", "high", "xhigh"), default: "Medium" },
      { key: "plan_mode_reasoning_effort", label: "Plan mode effort", help: "Reasoning effort used while planning.", options: pick("none", "minimal", "low", "medium", "high", "xhigh"), default: "Same as above" },
      { key: "model_reasoning_summary", label: "Reasoning summaries", help: "How much of the model's reasoning is summarised for you to read.", options: pick("auto", "concise", "detailed", "none"), default: "Auto" },
      { key: "model_verbosity", label: "Answer length", help: "How long and detailed answers are.", options: pick("low", "medium", "high"), default: "Medium" },
      { key: "service_tier", label: "Speed tier", help: "Priority answers faster at a higher cost; Flex is cheaper and slower.", options: pick("default", "priority", "flex"), default: "Default" },
      { key: "review_model", label: "Review model", help: "Model used by /review.", options: [], source: "models", default: "Same as the session" },
    ]),
    ...group("Permissions and sandbox", false, [
      { key: "approval_policy", label: "Approvals", help: "When Codex asks before acting. On request: the model asks when it needs to; Never: never asks, and failures go straight back to the model.", options: pick("on-request", "never"), default: "On request" },
      { key: "sandbox_mode", label: "Sandbox", help: "What commands may touch. Read only; Workspace write (edit inside the project); Full access (no sandbox).", options: pick(["read-only", "Read only"], ["workspace-write", "Workspace write"], ["danger-full-access", "Full access"]), default: "Read only outside a trusted project" },
      { key: "sandbox_workspace_write.network_access", label: "Network in workspace sandbox", help: "Let sandboxed commands reach the network.", options: ON_OFF, default: "Off" },
      { key: "approvals_reviewer", label: "Who reviews escalations", help: "You, or an automatic reviewer agent that weighs the risk before approving.", options: pick(["user", "You"], ["auto_review", "Auto reviewer"]), default: "Auto reviewer when eligible" },
    ]),
    ...group("Tools", false, [
      { key: "web_search", label: "Web search", help: "Live searches the web; Cached uses OpenAI's index; Disabled turns it off.", options: pick("live", "cached", "indexed", "disabled"), default: "Cached" },
      { key: "features.memories", label: "Memories", help: "Let Codex remember facts across threads.", options: ON_OFF, default: "Follows Codex" },
      { key: "agents.enabled", label: "Subagents", help: "Let Codex spawn helper agents.", options: ON_OFF, default: "On" },
    ]),
    ...group("Context", true, [
      { key: "model_auto_compact_token_limit", label: "Compact after", help: "Compact the conversation once it reaches this many tokens.", options: nums([100000, 150000, 200000, 300000, 500000], "tokens"), default: "Chosen by the model" },
      { key: "tool_output_token_limit", label: "Tool output kept", help: "Most tokens of one tool result kept in the conversation.", options: nums([5000, 10000, 20000, 50000], "tokens"), default: "Chosen by Codex" },
      { key: "project_doc_max_bytes", label: "AGENTS.md size limit", help: "Most bytes of AGENTS.md instructions read into each thread.", options: nums([16, 32, 64, 128], "KB", false, 1024), default: "32 KB" },
      { key: "include_environment_context", label: "Environment context", help: "Tell the model about the working folder, shell and sandbox each turn.", options: ON_OFF, default: "On" },
      { key: "include_environment_context_time", label: "Date and time", help: "Include the current date and time zone in that context.", options: ON_OFF, default: "On" },
      { key: "include_permissions_instructions", label: "Permission instructions", help: "Explain the sandbox and approval rules to the model.", options: ON_OFF, default: "On" },
      { key: "history.persistence", label: "Prompt history", help: "Save your prompts to history.jsonl, or keep nothing.", options: pick(["save-all", "Save all"], ["none", "None"]), default: "Save all" },
    ]),
    ...group("Subagents", true, [
      { key: "agents.default_subagent_model", label: "Subagent model", help: "Model for helper agents when the spawn call doesn't pick one.", options: [], source: "models", default: "Same as the session" },
      { key: "agents.default_subagent_reasoning_effort", label: "Subagent effort", help: "Reasoning effort for helper agents.", options: pick("low", "medium", "high", "xhigh"), default: "Same as the session" },
    ]),
    ...group("Shell and MCP", true, [
      { key: "allow_login_shell", label: "Login shell", help: "Let commands run in a login shell, which loads your shell profile.", options: ON_OFF, default: "On" },
      { key: "shell_environment_policy.inherit", label: "Command environment", help: "Which environment variables commands get: all of yours, a core set, or none.", options: pick("all", "core", "none"), default: "All" },
      { key: "background_terminal_max_timeout", label: "Background output wait", help: "Longest wait for output from a background terminal.", options: nums([60, 300, 600, 1800], "s", false, 1000).map((o, i) => ({ ...o, label: dur([60, 300, 600, 1800][i]!) })), default: "5 min" },
      { key: "mcp_optional_startup_grace_ms", label: "Optional MCP wait", help: "How long to wait for optional MCP servers before the first turn.", options: [0, 1000, 3000, 10000].map((v) => ({ value: v, label: v ? `${v / 1000} s` : "Don't wait" })), default: "1 s" },
    ]),
    ...group("Privacy and updates", true, [
      { key: "check_for_update_on_startup", label: "Check for updates", help: "Look for a new Codex version at start.", options: ON_OFF, default: "On" },
      { key: "analytics.enabled", label: "Analytics", help: "Send product analytics to OpenAI.", options: ON_OFF, default: "On" },
      { key: "feedback.enabled", label: "Feedback uploads", help: "Allow feedback uploads.", options: ON_OFF, default: "On" },
      { key: "hide_agent_reasoning", label: "Hide reasoning", help: "Don't send reasoning events to the app.", options: ON_OFF, default: "Off" },
      { key: "show_raw_agent_reasoning", label: "Raw reasoning", help: "Show the model's raw reasoning where it is available.", options: ON_OFF, default: "Off" },
      { key: "RUST_LOG", env: true, label: "Log level", help: "How much Codex writes to its log.", options: pick("error", "warn", "info", "debug", "trace"), default: "Info" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Gemini CLI: ~/.gemini/settings.json + environment.

const GEMINI_LIKE_CONTEXT: Def[] = [
  { key: "context.fileFiltering.respectGitIgnore", label: "Respect .gitignore", help: "Skip gitignored files when searching.", options: ON_OFF, default: "On" },
  { key: "context.includeDirectoryTree", label: "Folder tree", help: "Send the project's folder tree with the first request.", options: ON_OFF, default: "On" },
  { key: "context.discoveryMaxDirs", label: "Folders scanned for context files", help: "Most folders searched for GEMINI.md files.", options: nums([50, 200, 500, 1000], "folders"), default: "200 folders" },
];

const GEMINI: VendorSettingsSpec = {
  vendor: "gemini",
  file: "settings.json",
  format: "json",
  settings: [
    ...group("Model", false, [
      { key: "model.name", label: "Default model", help: "The Gemini model new sessions use.", options: [], source: "models", default: "Auto (Pro and Flash)" },
      { key: "general.plan.modelRouting", label: "Plan model routing", help: "Use Pro while planning and Flash while carrying out the plan.", options: ON_OFF, default: "On" },
      { key: "model.compressionThreshold", label: "Compress at", help: "How full the context gets before older turns are compressed.", options: [0.3, 0.5, 0.7, 0.9].map((v) => ({ value: v, label: `${v * 100}%` })), default: "50%" },
      { key: "model.maxSessionTurns", label: "Turn limit", help: "Most turns in one session.", options: [{ value: -1, label: "Unlimited" }, ...nums([50, 100, 200, 500], "turns")], default: "Unlimited" },
    ]),
    ...group("Permissions", false, [
      { key: "general.defaultApprovalMode", label: "Approval mode", help: "Default asks before each action; Auto edit approves file edits; Plan only reads.", options: pick(["default", "Default"], ["auto_edit", "Auto edit"], ["plan", "Plan"]), default: "Default" },
      { key: "security.folderTrust.enabled", label: "Folder trust", help: "Ask before trusting a new folder's settings and tools.", options: ON_OFF, default: "On" },
      { key: "security.disableYoloMode", label: "Block YOLO mode", help: "Refuse the approve-everything mode even when asked for.", options: ON_OFF, default: "Off" },
      { key: "tools.sandbox", label: "Sandbox", help: "Run tools in an isolated container or profile.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Features", false, [
      { key: "general.checkpointing.enabled", label: "Checkpoints", help: "Save a restore point before each file change.", options: ON_OFF, default: "Off" },
      { key: "experimental.enableAgents", label: "Subagents", help: "Let Gemini delegate to local and remote subagents.", options: ON_OFF, default: "On" },
      { key: "skills.enabled", label: "Skills", help: "Load Agent Skills.", options: ON_OFF, default: "On" },
      { key: "useWriteTodos", label: "To-do tool", help: "Let Gemini keep a to-do list while it works.", options: ON_OFF, default: "On" },
      { key: "experimental.autoMemory", label: "Auto memory", help: "Extract memories and skills from past sessions in the background.", options: ON_OFF, default: "Off" },
      { key: "experimental.worktrees", label: "Worktrees", help: "Manage git worktrees automatically for parallel work.", options: ON_OFF, default: "Off" },
      { key: "general.sessionRetention.maxAge", label: "Keep sessions for", help: "Delete chats older than this.", options: pick(["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"], ["365d", "1 year"]), default: "30 days" },
      { key: "privacy.usageStatisticsEnabled", label: "Usage statistics", help: "Send anonymous usage statistics to Google.", options: ON_OFF, default: "On" },
      { key: "general.enableAutoUpdate", label: "Auto-update", help: "Update Gemini CLI automatically.", options: ON_OFF, default: "On" },
    ]),
    ...group("Context", true, GEMINI_LIKE_CONTEXT),
    ...group("Tools", true, [
      { key: "tools.shell.inactivityTimeout", label: "Silent command timeout", help: "Stop a command that prints nothing for this long.", options: nums([60, 300, 900, 1800], "s").map((o) => ({ ...o, label: dur(o.value as number) })), default: "5 min" },
      { key: "tools.truncateToolOutputThreshold", label: "Tool output kept", help: "Most characters of tool output shown to the model.", options: nums([10000, 40000, 100000], "characters"), default: "40,000 characters" },
      { key: "tools.useRipgrep", label: "Use ripgrep", help: "Search file contents with ripgrep (faster).", options: ON_OFF, default: "On" },
      { key: "tools.disableLLMCorrection", label: "No edit auto-correction", help: "Fail an edit that doesn't match exactly instead of asking the model to fix it.", options: ON_OFF, default: "On" },
      { key: "experimental.directWebFetch", label: "Raw web fetch", help: "Fetch pages without summarising them first.", options: ON_OFF, default: "Off" },
      { key: "experimental.taskTracker", label: "Task tracker", help: "Experimental task tracking tools.", options: ON_OFF, default: "Off" },
      { key: "model.disableLoopDetection", label: "Turn off loop detection", help: "Let the model repeat itself without being stopped.", options: ON_OFF, default: "Off" },
      { key: "general.maxAttempts", label: "Request attempts", help: "Most attempts for one request to the model.", options: nums([1, 3, 5, 10], ""), default: "10" },
      { key: "security.environmentVariableRedaction.enabled", label: "Hide secret variables", help: "Redact environment variables that look like secrets from tool output.", options: ON_OFF, default: "Off" },
      { key: "hooksConfig.enabled", label: "Hooks", help: "Run configured hooks.", options: ON_OFF, default: "On" },
    ]),
    ...group("Environment", true, [
      { key: "GEMINI_SANDBOX", env: true, label: "Sandbox engine", help: "Which sandbox runs tools: Docker, Podman, or macOS Seatbelt.", options: pick("docker", "podman", ["sandbox-exec", "Seatbelt (macOS)"]), default: "None" },
      { key: "GEMINI_SYSTEM_MD", env: true, label: "Own system prompt", help: "Replace the built-in system prompt with .gemini/system.md.", options: pick(["true", "Use system.md"]), default: "Built-in prompt" },
      { key: "GEMINI_CLI_TRUST_WORKSPACE", env: true, label: "Trust every folder", help: "Treat every working folder as trusted.", options: ENV_TRUE_FALSE, default: "Off" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Qwen Code: ~/.qwen/settings.json (a Gemini CLI fork with its own keys).

const QWEN: VendorSettingsSpec = {
  vendor: "qwen",
  file: "settings.json",
  format: "json",
  settings: [
    ...group("Model", false, [
      { key: "model.name", label: "Default model", help: "The model new sessions use.", options: [], source: "models", default: "Chosen at sign-in" },
      { key: "model.reasoningEffort", label: "Thinking effort", help: "How hard models think when they don't have their own saved effort.", options: pick("none", "low", "medium", "high", "xhigh", "max"), default: "The model's default" },
      { key: "general.outputLanguage", label: "Answer language", help: "The language answers are written in.", options: pick(["auto", "Same as you"], "English", "Chinese", "Portuguese", "Spanish", "French", "German", "Japanese"), default: "Same as you" },
    ]),
    ...group("Permissions", false, [
      { key: "tools.approvalMode", label: "Approval mode", help: "Plan only reads; Default asks; Auto edit approves edits; Auto lets a classifier approve safe actions; YOLO approves everything.", options: pick("plan", "default", ["auto-edit", "Auto edit"], "auto", ["yolo", "YOLO"]), default: "Auto" },
      { key: "security.folderTrust.enabled", label: "Folder trust", help: "Ask before trusting a new folder.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Memory", false, [
      { key: "memory.enableManagedAutoMemory", label: "Auto memory", help: "Pick up memories from conversations in the background.", options: ON_OFF, default: "On" },
      { key: "memory.enableManagedAutoDream", label: "Memory consolidation", help: "Tidy collected memories automatically.", options: ON_OFF, default: "On" },
      { key: "memory.enableAutoSkill", label: "Auto skills", help: "Suggest reusable skills after tool-heavy work.", options: ON_OFF, default: "Off" },
      { key: "general.chatRecording", label: "Save chats", help: "Save chat history to disk (needed to resume).", options: ON_OFF, default: "On" },
      { key: "general.enableAutoUpdate", label: "Auto-update", help: "Update Qwen Code automatically.", options: ON_OFF, default: "On" },
      { key: "privacy.usageStatisticsEnabled", label: "Usage statistics", help: "Send anonymous usage statistics.", options: ON_OFF, default: "On" },
    ]),
    ...group("Tools", true, [
      { key: "tools.webSearch.enabled", label: "Web search", help: "The built-in web search tool.", options: ON_OFF, default: "On" },
      { key: "tools.toolSearch.enabled", label: "Tool search", help: "Load rarely used tools only when needed, to save context.", options: ON_OFF, default: "On" },
      { key: "tools.todoWrite.enabled", label: "To-do tool", help: "Let the model keep a to-do list.", options: ON_OFF, default: "Off" },
      { key: "tools.workflowsEnabled", label: "Workflows", help: "Let the model write and run multi-agent workflows.", options: ON_OFF, default: "Off" },
      { key: "tools.lspEnabled", label: "Code intelligence", help: "Experimental language-server tools.", options: ON_OFF, default: "Off" },
      { key: "tools.truncateToolOutputThreshold", label: "Tool output kept", help: "Most characters of tool output kept.", options: nums([10000, 25000, 50000, 100000], "characters"), default: "25,000 characters" },
      { key: "model.maxSubagentDepth", label: "Subagent depth", help: "How deep subagents may nest.", options: nums([1, 2, 3, 5], ""), default: "5" },
      { key: "context.autoCompactThreshold", label: "Compact at", help: "How full the context gets before compaction.", options: [0.5, 0.7, 0.8, 0.9].map((v) => ({ value: v, label: `${v * 100}%` })), default: "Chosen by Qwen Code" },
      { key: "context.fileFiltering.respectGitIgnore", label: "Respect .gitignore", help: "Skip gitignored files when searching.", options: ON_OFF, default: "On" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// OpenCode (and the OpenRouter profile, which runs it): opencode.json.

const OPENCODE: VendorSettingsSpec = {
  vendor: "opencode",
  file: "opencode.json",
  format: "json",
  settings: [
    ...group("Model", false, [
      { key: "model", label: "Default model", help: "The model used when a session or agent doesn't pick one (provider/model).", options: [], source: "models", default: "Chosen by OpenCode" },
      { key: "small_model", label: "Small model", help: "Cheap model for side jobs such as titles.", options: [], source: "models", default: "Chosen by OpenCode" },
      { key: "default_agent", label: "Default agent", help: "The primary agent sessions start with.", options: pick("build", "plan"), default: "Build" },
    ]),
    ...group("Sessions", false, [
      { key: "share", label: "Sharing", help: "Whether sessions may be shared by link: when you ask, automatically, or never.", options: pick("manual", "auto", "disabled"), default: "Manual" },
      { key: "autoupdate", label: "Updates", help: "Check for new versions and show a notice.", options: ON_OFF, default: "On" },
      { key: "snapshot", label: "Snapshots", help: "Record file snapshots so changes can be undone.", options: ON_OFF, default: "On" },
    ]),
    ...group("Context", true, [
      { key: "compaction.auto", label: "Auto compact", help: "Compact when the context is full.", options: ON_OFF, default: "On" },
      { key: "compaction.prune", label: "Prune old tool output", help: "Drop old tool outputs to save context.", options: ON_OFF, default: "Off" },
      { key: "experimental.batch_tool", label: "Batch tool", help: "Let the model run several tools in one call.", options: ON_OFF, default: "Off" },
      { key: "experimental.mcp_timeout", label: "MCP timeout", help: "How long an MCP request may take.", options: nums([5, 30, 60, 300], "s", false, 1000).map((o, i) => ({ ...o, label: dur([5, 30, 60, 300][i]!) })), default: "Chosen by OpenCode" },
      { key: "logLevel", label: "Log level", help: "How much OpenCode writes to its log.", options: pick("DEBUG", "INFO", "WARN", "ERROR"), default: "INFO" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Grok Build: ~/.grok/config.toml + environment.

const GROK: VendorSettingsSpec = {
  vendor: "grok",
  file: "config.toml",
  format: "toml",
  settings: [
    ...group("Model", false, [
      { key: "models.default", label: "Default model", help: "The model new sessions use.", options: [], source: "models", default: "grok-build" },
      { key: "models.default_reasoning_effort", label: "Reasoning effort", help: "How hard the default model thinks.", options: pick("low", "medium", "high"), default: "The model's default" },
      { key: "models.web_search", label: "Web search model", help: "Model behind the web search tool.", options: [], source: "models", default: "Built in" },
    ]),
    ...group("Sandbox and approvals", false, [
      { key: "sandbox.profile", label: "Sandbox", help: "What commands may touch: off, the workspace only, read only, or strict.", options: pick("off", "workspace", ["read-only", "Read only"], "strict"), default: "Off" },
      { key: "sandbox.auto_allow_bash", label: "Auto-allow shell in sandbox", help: "Skip shell prompts while a sandbox is on.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Session", false, [
      { key: "session.auto_compact_threshold_percent", label: "Compact at", help: "How full the context gets before automatic compaction.", options: nums([60, 70, 80, 85, 90, 95], "%"), default: "85%" },
      { key: "session.load_envrc", label: "Load .envrc", help: "Add the project's .envrc variables to shell commands.", options: ON_OFF, default: "On" },
      { key: "tools.respect_gitignore", label: "Respect .gitignore", help: "Search and read tools skip gitignored files.", options: ON_OFF, default: "Off" },
      { key: "cli.auto_update", label: "Auto-update", help: "Check for updates at launch.", options: ON_OFF, default: "On" },
      { key: "cli.channel", label: "Release channel", help: "Stable or early alpha builds.", options: pick("stable", "alpha"), default: "Stable" },
    ]),
    ...group("Tools", true, [
      { key: "toolset.file_toolset", label: "File edit style", help: "How the model edits files: standard search-and-replace, or hash-anchored lines.", options: pick("standard", "hashline"), default: "Standard" },
      { key: "toolset.bash.timeout_secs", label: "Command timeout", help: "How long a foreground command may run.", options: nums([60, 120, 300, 600, 1800], "s").map((o) => ({ ...o, label: dur(o.value as number) })), default: "2 min" },
      { key: "toolset.bash.output_byte_limit", label: "Command output kept", help: "Most bytes of command output captured.", options: nums([20000, 50000, 100000], "bytes"), default: "20,000 bytes" },
      { key: "GROK_WEB_FETCH", env: true, label: "Web fetch", help: "The tool that opens web pages (off by default for safety).", options: ENV_ON_OFF, default: "Off" },
      { key: "GROK_MEMORY", env: true, label: "Memory", help: "Cross-session memory on or off.", options: ENV_ON_OFF, default: "Follows config" },
      { key: "GROK_SUBAGENTS", env: true, label: "Subagents", help: "The task tool that starts subagents.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_GOAL", env: true, label: "/goal", help: "Long, open-ended goal runs.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_LSP_TOOLS", env: true, label: "Code intelligence", help: "The language-server code tool.", options: ENV_ON_OFF, default: "Off" },
      { key: "GROK_WRITE_FILE", env: true, label: "Write tool", help: "Turn off to keep sessions read-only.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_MCP_STARTUP_TIMEOUT_SECS", env: true, label: "MCP startup timeout", help: "How long an MCP server may take to start.", options: nums([10, 30, 60, 120], "s", true), default: "30 s" },
      { key: "GROK_DISABLE_AUTOUPDATER", env: true, label: "Turn off auto-update", help: "Never update in the background.", options: ENV_ON, default: "Off" },
    ]),
    ...group("Compatibility", true, [
      { key: "GROK_CLAUDE_SKILLS_ENABLED", env: true, label: "Read Claude skills", help: "Also load skills from Claude Code's folders.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CLAUDE_AGENTS_ENABLED", env: true, label: "Read CLAUDE.md", help: "Also read CLAUDE.md files as instructions.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CLAUDE_MCPS_ENABLED", env: true, label: "Read Claude MCP servers", help: "Also load Claude Code's MCP servers.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CLAUDE_HOOKS_ENABLED", env: true, label: "Read Claude hooks", help: "Also run Claude Code's hooks.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CURSOR_RULES_ENABLED", env: true, label: "Read Cursor rules", help: "Also read .cursor/rules.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CURSOR_MCPS_ENABLED", env: true, label: "Read Cursor MCP servers", help: "Also load Cursor's mcp.json.", options: ENV_ON_OFF, default: "On" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Kimi Code: ~/.kimi-code/config.toml + environment.

const KIMI: VendorSettingsSpec = {
  vendor: "kimi",
  file: "config.toml",
  format: "toml",
  settings: [
    ...group("Model", false, [
      { key: "default_model", label: "Default model", help: "The model alias new sessions use (it must exist in your models list).", options: [], source: "models", default: "Set at sign-in" },
      { key: "thinking.enabled", label: "Thinking", help: "Think before answering in new sessions.", options: ON_OFF, default: "On" },
      { key: "thinking.effort", label: "Thinking effort", help: "How hard the model thinks.", options: EFFORTS, default: "The model's default" },
    ]),
    ...group("Permissions", false, [
      { key: "default_permission_mode", label: "Permission mode", help: "Manual asks before actions; Auto approves safe ones; YOLO approves everything.", options: pick("manual", "auto", ["yolo", "YOLO"]), default: "Manual" },
      { key: "default_plan_mode", label: "Start in plan mode", help: "New sessions only plan until you approve.", options: ON_OFF, default: "Off" },
      { key: "workspace.require_trust", label: "Folder trust", help: "Ask before trusting a new folder.", options: ON_OFF, default: "On" },
    ]),
    ...group("Sessions", false, [
      { key: "merge_all_available_skills", label: "Skills from every folder", help: "Load skills from all known skill folders.", options: ON_OFF, default: "On" },
      { key: "telemetry", label: "Telemetry", help: "Send anonymous usage data.", options: ON_OFF, default: "On" },
    ]),
    ...group("Agent loop", true, [
      { key: "loop_control.max_steps_per_turn", label: "Steps per turn", help: "Most tool steps in one turn.", options: [{ value: 0, label: "Unlimited" }, ...nums([50, 100, 200, 500], "steps")], default: "Unlimited" },
      { key: "loop_control.max_attempts_per_step", label: "Attempts per step", help: "Most tries for a failing step.", options: nums([1, 3, 5, 10], ""), default: "10" },
      { key: "loop_control.reserved_context_size", label: "Reserved for output", help: "Tokens kept free for the answer; compaction starts when less is left.", options: nums([20000, 50000, 100000], "tokens"), default: "Chosen by Kimi" },
      { key: "task.bash_task_timeout_s", label: "Background command timeout", help: "Default limit for background shell tasks.", options: [{ value: 0, label: "None" }, ...nums([300, 600, 1800, 3600], "s").map((o) => ({ ...o, label: dur(o.value as number) }))], default: "10 min" },
      { key: "task.bash_auto_background_on_timeout", label: "Background on timeout", help: "Move a slow foreground command to the background instead of stopping it.", options: ON_OFF, default: "On" },
      { key: "task.keep_alive_on_exit", label: "Keep tasks after closing", help: "Leave background tasks running when the session closes.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Environment", true, [
      { key: "KIMI_CODE_NO_AUTO_UPDATE", env: true, label: "Turn off auto-update", help: "Never update in the background.", options: ENV_ON, default: "Off" },
      { key: "KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY", env: true, label: "Swarm size", help: "Most agents an agent swarm runs at once.", options: nums([2, 4, 8, 16], "", true), default: "Chosen by Kimi" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// GitHub Copilot CLI: ~/.copilot/settings.json + environment.

const COPILOT: VendorSettingsSpec = {
  vendor: "copilot",
  file: "settings.json",
  format: "json",
  settings: [
    ...group("Model", false, [
      { key: "model", label: "Default model", help: "The model Copilot uses.", options: [], source: "models", default: "Chosen by Copilot" },
      { key: "effortLevel", label: "Reasoning effort", help: "How hard models that reason think.", options: pick("none", "minimal", "low", "medium", "high", "xhigh", "max"), default: "Medium" },
      { key: "planModel", label: "Plan model", help: "Model used in plan mode.", options: [], source: "models", default: "Same as the session" },
      { key: "contextTier", label: "Context size", help: "Long context costs more on models with tiered pricing.", options: pick("default", ["long_context", "Long context"]), default: "Default" },
    ]),
    ...group("Permissions", false, [
      { key: "defaultPermissionMode", label: "Permission mode", help: "Manual asks before writes and commands; Assisted lets an AI reviewer approve what looks safe; Allow all approves everything.", options: pick("manual", "assisted", ["allow-all", "Allow all"]), default: "Manual" },
      { key: "askUser", label: "Clarifying questions", help: "Let the agent ask you questions with a form.", options: ON_OFF, default: "On" },
    ]),
    ...group("Features", false, [
      { key: "memory", label: "Memory", help: "Remember facts across sessions.", options: ON_OFF, default: "On" },
      { key: "experimental", label: "Experimental features", help: "Turn on features still in testing.", options: ON_OFF, default: "Off" },
      { key: "includeCoAuthoredBy", label: "Co-authored-by trailer", help: "Add a Co-authored-by line to commits the agent makes.", options: ON_OFF, default: "On" },
      { key: "toolSearch", label: "Tool search", help: "Load tools only when needed, to save context.", options: ON_OFF, default: "Chosen by Copilot" },
      { key: "continueOnAutoMode", label: "Switch to Auto when rate-limited", help: "Retry with the Auto model when you hit a rate limit.", options: ON_OFF, default: "Off" },
      { key: "autoUpdate", label: "Auto-update", help: "Download new versions automatically.", options: ON_OFF, default: "On" },
      { key: "logLevel", label: "Log level", help: "How much is written to the log.", options: pick("default", "none", "error", "warning", "info", "debug", "all"), default: "Default" },
    ]),
    ...group("Subagents", true, [
      { key: "subagents.maxConcurrency", label: "Subagents at once", help: "Most subagents running together.", options: nums([1, 2, 4, 8], ""), default: "Chosen by Copilot" },
      { key: "subagents.maxDepth", label: "Subagent depth", help: "How deep subagents may nest.", options: nums([1, 2, 3], ""), default: "Chosen by Copilot" },
    ]),
    ...group("Environment", true, [
      { key: "COPILOT_AUTO_TIER", env: true, label: "Auto model profile", help: "What the Auto model favours: cost, balance or quality.", options: pick("efficiency", "balance", "intelligence"), default: "Balance" },
      { key: "COPILOT_BACKGROUND_COMPACTION_THRESHOLD", env: true, label: "Compact at", help: "How full the context gets before compaction starts.", options: ["0.5", "0.7", "0.8", "0.9"].map((v) => ({ value: v, label: `${Number(v) * 100}%` })), default: "Chosen by Copilot" },
      { key: "COPILOT_AUTO_UPDATE", env: true, label: "Allow updates", help: "Set to Off to stop downloads of new versions.", options: ENV_TRUE_FALSE, default: "On" },
      { key: "COPILOT_TELEMETRY_DISABLED", env: true, label: "Turn off sign-in telemetry", help: "Don't send authentication telemetry.", options: pick(["true", "On"]), default: "Off" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Cursor Agent: ~/.cursor/cli-config.json.

const CURSOR: VendorSettingsSpec = {
  vendor: "cursor",
  file: "cli-config.json",
  format: "json",
  settings: [
    ...group("Permissions", false, [
      { key: "approvalMode", label: "Approvals", help: "Allowlist asks for anything not allowed; Auto review lets a reviewer approve safe actions; Unrestricted runs everything.", options: pick("allowlist", ["auto-review", "Auto review"], "unrestricted"), default: "Allowlist" },
      { key: "sandbox.mode", label: "Sandbox", help: "Run commands in a sandbox.", options: pick("disabled", "enabled"), default: "Disabled" },
      { key: "sandbox.networkAccess", label: "Sandbox network", help: "Which network the sandbox may reach: your allowlist only, your allowlist plus defaults, or everything.", options: pick(["user_config_only", "Your allowlist"], ["user_config_with_defaults", "Allowlist and defaults"], ["allow_all", "Everything"]), default: "Allowlist and defaults" },
      { key: "autoAcceptWebSearch", label: "Auto-accept web search", help: "Search the web without asking.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Model", false, [
      { key: "maxMode", label: "Max mode", help: "Use the largest context and most capable settings (costs more).", options: ON_OFF, default: "Off" },
      { key: "exploreSubagentModel", label: "Explore agent model", help: "The explore helper uses its default model or the session's model.", options: pick("default", "inherit"), default: "Default" },
    ]),
    ...group("Git", true, [
      { key: "attribution.attributeCommitsToAgent", label: "Credit commits", help: "Mark commits the agent makes.", options: ON_OFF, default: "On" },
      { key: "attribution.attributePRsToAgent", label: "Credit pull requests", help: "Mark pull requests the agent opens.", options: ON_OFF, default: "On" },
      { key: "network.useHttp1ForAgent", label: "Use HTTP/1", help: "Fall back to HTTP/1 for networks that break HTTP/2.", options: ON_OFF, default: "Off" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Kiro CLI: ~/.kiro/settings/cli.json (flat keys).

const KIRO: VendorSettingsSpec = {
  vendor: "kiro",
  file: "cli.json",
  format: "json",
  flat: true,
  settings: [
    ...group("Chat", false, [
      { key: "chat.defaultModel", label: "Default model", help: "The model new chats use.", options: [], source: "models", default: "Auto" },
      { key: "chat.defaultAgent", label: "Default agent", help: "The agent configuration new chats use.", options: pick(["kiro_default", "Kiro default"]), default: "Kiro default" },
      { key: "chat.enableThinking", label: "Thinking tool", help: "A tool the model can use to reason through hard problems.", options: ON_OFF, default: "Off" },
      { key: "chat.disableAutoCompaction", label: "Turn off auto compact", help: "Never summarise the conversation on its own.", options: ON_OFF, default: "Off" },
      { key: "compaction.autoCompactionThreshold", label: "Compact at", help: "How full the context gets before compaction.", options: nums([60, 70, 80, 90], "%"), default: "Chosen by Kiro" },
      { key: "chat.enableKnowledge", label: "Knowledge base", help: "Index files so the agent can search them.", options: ON_OFF, default: "Off" },
      { key: "chat.enableCodeIntelligence", label: "Code intelligence", help: "Language-aware code tools.", options: ON_OFF, default: "Off" },
      { key: "chat.enableWorkflows", label: "Workflows", help: "Declarative multi-step workflows.", options: ON_OFF, default: "Off" },
      { key: "telemetry.enabled", label: "Telemetry", help: "Send usage telemetry.", options: ON_OFF, default: "On" },
      { key: "app.disableAutoupdates", label: "Turn off auto-update", help: "Never update in the background.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Advanced", true, [
      { key: "acp.agentEngine", label: "Agent engine", help: "The agent harness Somnio's connection uses.", options: pick("v3", "v2", "v1"), default: "v3" },
      { key: "chat.workflowLaunch", label: "When to start workflows", help: "Only when asked, for large tasks, or for everything.", options: pick(["when-asked", "When asked"], ["large-tasks", "Large tasks"], ["delegate-all", "Everything"]), default: "When asked" },
      { key: "toolSearch.enabled", label: "Tool search", help: "Load MCP tools only when needed.", options: ON_OFF, default: "On in v3" },
      { key: "api.timeout", label: "Response timeout", help: "Longest a streamed answer may take.", options: nums([600, 1800, 3600, 7200], "s").map((o) => ({ ...o, label: dur(o.value as number) })), default: "1 h" },
      { key: "api.subagentTimeout", label: "Idle subagent timeout", help: "How long a silent subagent may wait before it is stopped.", options: nums([600, 1800, 3600], "s").map((o) => ({ ...o, label: dur(o.value as number) })), default: "1 h" },
      { key: "mcp.noInteractiveTimeout", label: "MCP startup timeout", help: "How long MCP servers may take to start.", options: nums([10000, 30000, 60000], "ms"), default: "30,000 ms" },
      { key: "codeWhisperer.shareCodeWhispererContentWithAWS", label: "Share content with AWS", help: "Allow your content to be used to improve the service.", options: ON_OFF, default: "Depends on your plan" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// goose: config.yaml (top-level keys; the same names work as environment variables).

const GOOSE: VendorSettingsSpec = {
  vendor: "goose",
  file: "config.yaml",
  format: "yaml",
  settings: [
    ...group("Model", false, [
      { key: "GOOSE_MODEL", label: "Default model", help: "The model goose uses with its provider.", options: [], source: "models", default: "Set during configure" },
      { key: "GOOSE_TEMPERATURE", label: "Temperature", help: "Lower is more focused, higher more creative.", options: [0, 0.2, 0.5, 0.7, 1].map((v) => ({ value: v, label: String(v) })), default: "The model's default" },
      { key: "GOOSE_MODE", label: "Tool approvals", help: "Auto runs tools freely; Approve asks every time; Smart approve asks only for risky tools; Chat turns tools off.", options: pick("auto", "approve", ["smart_approve", "Smart approve"], "chat"), default: "Auto" },
    ]),
    ...group("Session", false, [
      { key: "GOOSE_MAX_TURNS", label: "Turns without you", help: "Most turns goose takes before checking in.", options: nums([10, 50, 100, 1000], "turns"), default: "1,000 turns" },
      { key: "GOOSE_AUTO_COMPACT_THRESHOLD", label: "Compact at", help: "How full the context gets before compaction.", options: [0.5, 0.6, 0.8, 0.9].map((v) => ({ value: v, label: `${v * 100}%` })), default: "80%" },
      { key: "GOOSE_DISABLE_SESSION_NAMING", label: "Turn off session names", help: "Skip the extra model call that names sessions.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Advanced", true, [
      { key: "GOOSE_MAX_CONCURRENT_SUBAGENTS", label: "Subagents at once", help: "Most subagents per session.", options: nums([1, 2, 5, 10], ""), default: "Chosen by goose" },
      { key: "GOOSE_SUBAGENT_MAX_TURNS", label: "Subagent turns", help: "Turn budget for subagents.", options: nums([10, 25, 50, 100], "turns"), default: "Chosen by goose" },
      { key: "GOOSE_TOOL_CALL_CUTOFF", label: "Full tool calls kept", help: "Tool calls kept in full before older ones are summarised.", options: nums([5, 10, 20, 50], ""), default: "Chosen by goose" },
      { key: "GOOSE_TOOLSHIM", label: "Tool shim", help: "Help models without native tool calling use tools.", options: ON_OFF, default: "Off" },
    ]),
  ],
};

export const VENDOR_SETTINGS: Record<string, VendorSettingsSpec> = {
  claude: CLAUDE,
  codex: CODEX,
  gemini: GEMINI,
  qwen: QWEN,
  opencode: OPENCODE,
  grok: GROK,
  kimi: KIMI,
  copilot: COPILOT,
  cursor: CURSOR,
  kiro: KIRO,
  goose: GOOSE,
};

const CLI_ALIASES: Record<string, string> = { "cursor-agent": "cursor", "kiro-cli": "kiro" };

/** Which vendor's settings apply to a profile: by driver, then by the command's name. */
export function vendorSettingsKey(p: { driver: string; command: string }): string | undefined {
  if (p.driver === "claude") return "claude";
  if (p.driver === "codex") return "codex";
  const cli = (p.command || "")
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(exe|cmd|bat|ps1)$/i, "")
    .toLowerCase();
  const v = CLI_ALIASES[cli] ?? cli;
  return Object.hasOwn(VENDOR_SETTINGS, v) ? v : undefined;
}

/** The vendor settings for a profile, if Somnio knows its CLI. */
export function vendorSettingsFor(p: { driver: string; command: string }): VendorSettingsSpec | undefined {
  const k = vendorSettingsKey(p);
  return k ? VENDOR_SETTINGS[k] : undefined;
}

/** True when `value` is one of the setting's fixed values (live model lists accept any text). */
export function validVendorValue(s: VendorSetting, value: unknown): value is VendorSettingValue {
  if (s.source === "models") return typeof value === "string" && value.length > 0 && value.length < 300;
  return s.options.some((o) => o.value === value);
}
