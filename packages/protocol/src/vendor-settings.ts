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
      { key: "autoContinueAtUsageLimit", label: "Continue after usage limit", help: "When a plan usage limit stops a session, wait and carry on with the task by itself once the limit resets.", options: ON_OFF, default: "On" },
      { key: "switchModelsOnFlag", label: "Switch models when flagged", help: "If a safety check flags a message, move to the fallback model and continue (On) or stop and let you choose (Off).", options: ON_OFF, default: "On" },
    ]),
    ...group("Memory and context", false, [
      { key: "autoMemoryEnabled", label: "Auto memory", help: "Let Claude save useful facts about each project to its memory folder and recall them later.", options: ON_OFF, default: "On" },
      { key: "autoCompactEnabled", label: "Auto compact", help: "Summarise the conversation automatically when the context window is nearly full.", options: ON_OFF, default: "On" },
      { key: "includeGitInstructions", label: "Git workflow instructions", help: "Include Claude Code's built-in commit and pull request instructions in the system prompt.", options: ON_OFF, default: "On" },
      { key: "respectGitignore", label: "Respect .gitignore", help: "Leave gitignored files out of @ file suggestions.", options: ON_OFF, default: "On" },
      { key: "fileCheckpointingEnabled", label: "File checkpoints", help: "Snapshot edited files so a rewind can restore them.", options: ON_OFF, default: "On" },
      { key: "awaySummaryEnabled", label: "Session recap", help: "Show a one-line recap of where things stand when you come back after a few minutes away.", options: ON_OFF, default: "On" },
      { key: "promptSuggestionEnabled", label: "Prompt suggestions", help: "Suggest what you might type next, greyed out in the input box.", options: ON_OFF, default: "On" },
      { key: "idleCompaction", label: "Compact while idle", help: "When you step away from a long conversation for about an hour, summarise it before the prompt cache runs out, so your next message is cheaper.", options: ON_OFF, default: "On" },
      { key: "enableWorkflows", label: "Dynamic workflows", help: "Let Claude plan and run multi-agent workflows for big tasks. Unset follows your plan's default.", options: ON_OFF, default: "Follows your plan" },
      { key: "ultracode", label: "Ultracode", help: "Start sessions with ultracode on: Claude plans a workflow for every substantial task instead of waiting for you to ask.", options: ON_OFF, default: "Off" },
      { key: "remoteControlAtStartup", label: "Remote Control for all sessions", help: "Connect Remote Control as soon as each session starts, so you can follow and steer it from the Claude app.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Sandbox", false, [
      { key: "sandbox.enabled", label: "Sandbox shell commands", help: "Run Claude's shell commands in an operating-system sandbox that limits which files and network hosts they can reach.", options: ON_OFF, default: "Off" },
      { key: "sandbox.autoAllowBashIfSandboxed", label: "Run sandboxed commands without asking", help: "Skip the permission prompt for commands that run inside the sandbox. Deny rules still apply.", options: ON_OFF, default: "On" },
      { key: "sandbox.allowUnsandboxedCommands", label: "Allow retry outside the sandbox", help: "When the sandbox blocks a command, let Claude ask to run it again outside the sandbox.", options: ON_OFF, default: "On" },
      { key: "sandbox.failIfUnavailable", label: "Require the sandbox", help: "Refuse to start when the sandbox is on but can't run on this computer, instead of running commands unsandboxed.", options: ON_OFF, default: "Off" },
      { key: "sandbox.network.allowLocalBinding", label: "Allow local servers (macOS)", help: "Let sandboxed commands listen on ports and reach localhost, for example to start a dev server.", options: ON_OFF, default: "Off" },
      { key: "sandbox.enableWeakerNestedSandbox", label: "Weaker sandbox inside Docker (Linux)", help: "Make the sandbox work inside an unprivileged container by reusing its /proc. Less isolated; use only when the container is already isolated.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Updates and storage", false, [
      { key: "autoUpdatesChannel", label: "Update channel", help: "Latest gets every release; Stable gets a version about a week old that skips releases with major regressions.", options: pick("latest", "stable"), default: "Latest" },
      { key: "cleanupPeriodDays", label: "Keep sessions for", help: "How long old transcripts, worktrees and backups are kept before cleanup.", options: nums([7, 14, 30, 60, 90, 180, 365], "days"), default: "30 days" },
    ]),
    ...group("Notifications", false, [
      { key: "preferredNotifChannel", label: "Local notifications", help: "How Claude Code alerts you when a task completes or a permission prompt waits: a terminal bell, a terminal's desktop notification, or nothing. Notification hooks run either way.", options: pick(["auto", "Auto"], ["terminal_bell", "Terminal bell"], ["iterm2", "iTerm2"], ["iterm2_with_bell", "iTerm2 with bell"], ["kitty", "Kitty"], ["ghostty", "Ghostty"], ["notifications_disabled", "Off"]), default: "Auto" },
      { key: "CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS", env: true, label: "Permission prompt hooks", help: "Turn off the Notification hooks that run when a permission prompt has waited a few seconds.", options: [{ value: "1", label: "Off" }], default: "On" },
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
      { key: "permissions.denyInsteadOfPrompting", label: "Refuse instead of asking", help: "When no one is around to answer a permission prompt, refuse that action and keep going instead of waiting.", options: ON_OFF, default: "Off" },
      { key: "permissions.blockReadsOutsideWorkingDirectories", label: "Block reads outside the project", help: "Claude's file tools refuse to read anything outside the working folders, in every permission mode.", options: ON_OFF, default: "Off" },
      { key: "permissions.blockWritesOutsideWorkingDirectories", label: "Block edits outside the project", help: "Claude's edit tools refuse to change files outside the working folders, in every permission mode.", options: ON_OFF, default: "Off" },
      { key: "autoMode.classifyAllShell", label: "Check every command in auto mode", help: "In auto mode, send every shell command through the safety classifier, even ones an allow rule already covers.", options: ON_OFF, default: "Off" },
      { key: "disableAutoMode", label: "Remove auto mode", help: "Take auto mode out of the permission modes; sessions that would start in it start in Manual.", options: pick(["disable", "Removed"]), default: "Available" },
      { key: "maxEffortLevel", label: "Effort cap", help: "The highest effort any session may use; anything higher runs at this level.", options: pick("low", "medium", "high", "xhigh", ["max", "No cap"]), default: "No cap" },
      { key: "autoCompactWindow", label: "Compact window", help: "How many tokens the conversation may reach before automatic compaction. Capped at the model's context window.", options: nums([100000, 150000, 200000, 400000, 600000, 800000], "tokens"), default: "Near the model's window" },
      { key: "promptCacheTtl", label: "Main cache lifetime", help: "How long the prompt cache holds the main conversation. One hour stays warm across breaks but costs more to write.", options: pick(["5m", "5 minutes"], ["1h", "1 hour"]), default: "Chosen per request" },
      { key: "subagentPromptCacheTtl", label: "Subagent cache lifetime", help: "The same, for subagents, workflows and background work.", options: pick(["5m", "5 minutes"], ["1h", "1 hour"]), default: "Chosen per request" },
      { key: "bashOutputMaxChars", label: "Inline command output", help: "How many characters of a command's output Claude sees directly; longer output is saved to a file with a preview.", options: nums([4000, 16000, 30000, 64000, 128000], "chars"), default: "30,000 chars" },
      { key: "bashEditDiffEnabled", label: "Track files changed by commands", help: "Record which files a shell command changed in a git repository, show their diff and pass the list to hooks.", options: ON_OFF, default: "Depends on permission mode" },
      { key: "defaultShell", label: "Shell for ! commands", help: "Which shell runs the commands you type with the ! prefix.", options: pick(["bash", "Bash"], ["powershell", "PowerShell"]), default: "Bash (PowerShell on Windows without Bash)" },
      { key: "respondToBashCommands", label: "Reply to ! commands", help: "After you run a ! command, let Claude respond to its output (On) or just add the output to the conversation (Off).", options: ON_OFF, default: "On" },
      { key: "skipWebFetchPreflight", label: "Skip web page safety check", help: "Don't send each hostname to Anthropic for a safety check before opening a page.", options: ON_OFF, default: "Off" },
      { key: "syncClaudeAiPlugins", label: "Download claude.ai plugins", help: "Load the plugins turned on in your claude.ai account.", options: ON_OFF, default: "On" },
      { key: "syncClaudeAiSkills", label: "Download claude.ai skills", help: "Load the skills turned on in your claude.ai account.", options: ON_OFF, default: "On" },
      { key: "teammateMode", label: "Teammate display", help: "Where agent-team teammates appear: inside the main session, or in split terminal panes.", options: pick(["in-process", "In the main session"], ["auto", "Auto"], ["tmux", "tmux panes"], ["iterm2", "iTerm2 panes"]), default: "In the main session" },
      { key: "worktree.bgIsolation", label: "Background session isolation", help: "Make background sessions work in their own git worktree (Worktree) or edit your checkout directly (None).", options: pick(["worktree", "Worktree"], ["none", "None"]), default: "Worktree" },
      { key: "crossSessionInbound", label: "Messages from other sessions", help: "What happens to messages your other Claude Code sessions send to this one.", options: pick(["accept", "Deliver"], ["hold", "Hold for me"], ["refuse", "Drop"]), default: "Decided per message" },
      { key: "disableAgentView", label: "Turn off background agents", help: "Remove background agents and agent view (claude agents, --bg, /background).", options: ON_OFF, default: "Off" },
      { key: "attribution.sessionUrl", label: "Session link in commits", help: "Add the claude.ai session link to commits and pull requests from cloud and Remote Control sessions.", options: ON_OFF, default: "On" },
      { key: "feedbackSurveyRate", label: "Feedback survey", help: "How often the session quality survey may appear.", options: [{ value: 0, label: "Never" }, { value: 0.05, label: "Rarely" }, { value: 0.25, label: "Sometimes" }, { value: 1, label: "Whenever eligible" }], default: "Occasionally" },
    ]),
    ...group("Models and thinking", true, [
      { key: "CLAUDE_CODE_SUBAGENT_MODEL", env: true, label: "Subagent model", help: "Default model for subagents, agent teammates and workflow agents.", options: pick("opus", "sonnet", "haiku", "fable"), source: "models", default: "Chosen per subagent" },
      { key: "CLAUDE_CODE_SUBAGENT_EFFORT", env: true, label: "Subagent effort", help: "Default effort for subagents and workflow agents.", options: EFFORTS, default: "Same as the session" },
      { key: "CLAUDE_CODE_EFFORT_LEVEL", env: true, label: "Force effort", help: "Effort for every session; wins over the effort picker and settings.", options: EFFORTS, default: "Not forced" },
      { key: "MAX_THINKING_TOKENS", env: true, label: "Thinking budget", help: "Fixed token budget for thinking on models that use one (adaptive models ignore it unless adaptive thinking is off).", options: nums([1024, 4000, 8000, 16000, 32000, 63999], "tokens", true), default: "Chosen by the model" },
      { key: "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING", env: true, label: "Turn off adaptive thinking", help: "Use the fixed thinking budget above instead of letting the model decide how long to think.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_FAST_MODE", env: true, label: "Turn off fast mode", help: "Remove fast mode entirely.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_ULTRATHINK", env: true, label: "Turn off \"ultrathink\"", help: "Stop the word ultrathink in a prompt from raising effort for that turn.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_MAX_OUTPUT_TOKENS", env: true, label: "Answer length limit", help: "Most tokens Claude may write in one reply. Values above the model's cap are lowered to the cap.", options: nums([8000, 16000, 32000, 64000, 128000], "tokens", true), default: "Model default" },
      { key: "CLAUDE_CODE_DISABLE_1M_CONTEXT", env: true, label: "Turn off 1M context", help: "Hide the 1M-token model variants and hold models to a 200K window.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_ADVISOR_TOOL", env: true, label: "Turn off the advisor", help: "Remove the advisor tool and the /advisor command.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_AUTO_MODE_MODEL", env: true, label: "Auto mode checker model", help: "The model that judges actions in auto mode.", options: [], source: "models", default: "Chosen by Claude Code" },
      { key: "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", env: true, label: "Force the subagent model", help: "Put every subagent, teammate and workflow agent on the subagent model, even ones that name their own.", options: ENV_ON, default: "Off" },
      { key: "ANTHROPIC_DEFAULT_FABLE_MODEL", env: true, label: "\"fable\" means", help: "The exact model the fable alias picks.", options: [], source: "models", default: "Latest Fable" },
      { key: "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE", env: true, label: "Code Mode", help: "Experimental: start sessions in Code Mode.", options: ENV_ON_OFF, default: "Off" },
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
      { key: "ENABLE_PROMPT_CACHING_1H", env: true, label: "One-hour cache", help: "Ask for the one-hour prompt cache instead of five minutes.", options: ENV_ON, default: "Off" },
      { key: "FORCE_PROMPT_CACHING_5M", env: true, label: "Force five-minute cache", help: "Always use the five-minute cache, whatever else is set.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL", env: true, label: "Subagent cache lifetime (forced)", help: "Cache lifetime for subagents and background work; wins over the setting.", options: pick(["5m", "5 minutes"], ["1h", "1 hour"]), default: "Not forced" },
      { key: "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", env: true, label: "Drop git instructions", help: "Remove the built-in commit and pull request instructions and the git status snapshot.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD", env: true, label: "CLAUDE.md from added folders", help: "Also load CLAUDE.md and rules from folders added with --add-dir.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_AUTO_MEMORY", env: true, label: "Auto memory (forced)", help: "Force auto memory off (Off) or on (On), whatever the setting says.", options: [{ value: "1", label: "Off" }, { value: "0", label: "On" }], default: "Follows the setting" },
      { key: "CLAUDE_CODE_DISABLE_FILE_MENTIONS", env: true, label: "Don't expand @ mentions", help: "Give Claude the mentioned paths to read itself instead of pasting the files in.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_ATTACHMENTS", env: true, label: "Turn off attachments", help: "Send @ mentions as plain text, without file content.", options: ENV_ON, default: "Off" },
      { key: "SLASH_COMMAND_TOOL_CHAR_BUDGET", env: true, label: "Skill list size", help: "Characters kept for the list of skills Claude can call.", options: nums([4000, 8000, 16000, 32000], "chars", true), default: "1% of the context window" },
      { key: "CLAUDE_CODE_SKIP_PROMPT_HISTORY", env: true, label: "Don't save transcripts", help: "Write no prompt history or transcript; such sessions can't be resumed or shown in history.", options: ENV_ON, default: "Off" },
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
      { key: "CLAUDE_CODE_GLOB_NO_IGNORE", env: true, label: "File search includes ignored files", help: "Let file-name search return gitignored files (On) or skip them (Off).", options: ENV_TRUE_FALSE, default: "On" },
      { key: "CLAUDE_CODE_GLOB_TIMEOUT_SECONDS", env: true, label: "Search timeout", help: "How long a file or text search may run.", options: nums([10, 20, 60, 120, 300], "s", true), default: "20 s (60 s on WSL)" },
      { key: "CLAUDE_CODE_USE_POWERSHELL_TOOL", env: true, label: "PowerShell tool", help: "Give Claude a PowerShell tool next to Bash.", options: ENV_ON_OFF, default: "On for Windows without Git Bash" },
      { key: "CLAUDE_CODE_TOOL_MEMORY_LIMIT", env: true, label: "Command memory cap (Linux)", help: "Most memory one shell command may use.", options: pick(["1G", "1 GB"], ["2G", "2 GB"], ["4G", "4 GB"], ["8G", "8 GB"], ["16G", "16 GB"], ["off", "No cap"]), default: "Chosen by Claude Code" },
      { key: "CLAUDE_AUTO_BACKGROUND_TASKS", env: true, label: "Auto-background long subagents", help: "Move a subagent to the background after about two minutes.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_CRON", env: true, label: "Turn off scheduled tasks", help: "Remove /loop and in-session scheduled tasks.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_ENABLE_TASKS", env: true, label: "Task list tools", help: "Use the newer task tools (On) or the older to-do list (Off).", options: ENV_ON_OFF, default: "On" },
      { key: "CLAUDE_CODE_ENABLE_TODO_TOOLS", env: true, label: "Task tools on every model", help: "Give the task list tools to every model, not only the ones that get them by default.", options: ENV_ON, default: "Off" },
    ]),
    ...group("Web and MCP", true, [
      { key: "CLAUDE_CODE_DISABLE_WEB_FETCH", env: true, label: "Turn off web fetch", help: "Remove the tool that opens web pages. Web search stays.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION", env: true, label: "Web searches per session", help: "Most web searches in one session.", options: nums([20, 50, 100, 200, 500], "", true), default: "200" },
      { key: "MCP_TIMEOUT", env: true, label: "MCP startup timeout", help: "How long an MCP server may take to start.", options: ms([10, 30, 60, 120]), default: "30 s" },
      { key: "MCP_TOOL_TIMEOUT", env: true, label: "MCP tool timeout", help: "How long one MCP tool call may run.", options: ms([60, 300, 600, 1800, 3600]), default: "About 28 h" },
      { key: "MAX_MCP_OUTPUT_TOKENS", env: true, label: "MCP output limit", help: "Largest MCP tool result Claude accepts, in tokens.", options: nums([10000, 25000, 50000, 100000], "tokens", true), default: "25,000 tokens" },
      { key: "ENABLE_CLAUDEAI_MCP_SERVERS", env: true, label: "claude.ai MCP servers", help: "Load the MCP servers from your claude.ai account.", options: ENV_TRUE_FALSE, default: "On" },
      { key: "ENABLE_TOOL_SEARCH", env: true, label: "MCP tool search", help: "Load MCP tools on demand instead of listing all of them up front. Auto turns it on once tools take 10% of the context.", options: pick(["true", "On"], ["auto", "Auto"], ["auto:5", "Auto at 5%"], ["auto:20", "Auto at 20%"], ["false", "Off"]), default: "On" },
      { key: "MCP_CONNECTION_NONBLOCKING", env: true, label: "Start before MCP is ready", help: "Start right away and add MCP tools as servers connect (On), or wait for them first (Off).", options: ENV_ON_OFF, default: "On" },
      { key: "MCP_CONNECT_TIMEOUT_MS", env: true, label: "MCP wait at startup", help: "How long startup waits for MCP servers when it waits for them.", options: ms([2, 5, 10, 30]), default: "5 s" },
      { key: "MCP_SERVER_CONNECTION_BATCH_SIZE", env: true, label: "MCP servers started together", help: "How many local MCP servers connect in parallel.", options: nums([1, 3, 5, 10], "", true), default: "3" },
      { key: "CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT", env: true, label: "MCP silence timeout", help: "Stop an MCP tool call when the server says nothing for this long.", options: ms([30, 60, 300, 900]), default: "Per transport" },
      { key: "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH", env: true, label: "MCP description length", help: "Longest MCP tool description sent to Claude.", options: nums([2048, 4096, 8192, 16384], "chars", true), default: "4,096 chars" },
      { key: "CLAUDE_CODE_WEBFETCH_CACHE_TTL_MS", env: true, label: "Web page cache", help: "How long a fetched web page is kept and reused.", options: ms([60, 300, 900, 3600]), default: "15 min" },
      { key: "CLAUDE_CODE_WEBFETCH_DEADLINE_MS", env: true, label: "Web page download limit", help: "Longest time a web page download may take.", options: [...ms([30, 60, 300, 600]), { value: "0", label: "No limit" }], default: "5 min" },
      { key: "CLAUDE_CODE_WEB_SEARCH_REFILLS_PER_HOUR", env: true, label: "Web search refills", help: "How many web searches come back per hour after the session limit is reached.", options: nums([0, 50, 100, 200], "per hour", true), default: "100 per hour" },
    ]),
    ...group("Subagents", true, [
      { key: "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", env: true, label: "Subagents at once", help: "How many subagents may run at the same time.", options: nums([2, 5, 10, 20, 50], "", true), default: "20 or more" },
      { key: "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", env: true, label: "Subagent depth", help: "How many layers deep subagents may start their own subagents.", options: nums([1, 2, 3, 5], "", true), default: "3" },
      { key: "CLAUDE_CODE_FORK_SUBAGENT", env: true, label: "Forks", help: "Let Claude fork the conversation into a parallel copy on its own.", options: ENV_ON_OFF, default: "On" },
      { key: "CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS", env: true, label: "Turn off Explore and Plan agents", help: "Remove the built-in Explore and Plan subagents.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS", env: true, label: "Agent teams", help: "Experimental: let Claude lead a team of agents that talk to each other.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS", env: true, label: "Workflow agents at once", help: "How many agents one workflow runs at the same time. More uses more memory.", options: nums([2, 4, 8, 16, 32, 64], "", true), default: "16" },
      { key: "CLAUDE_CODE_GOAL_CHECKIN_MINUTES", env: true, label: "Goal check-in", help: "How long background work may hold up a goal before Claude checks on it.", options: [...nums([10, 30, 60, 240], "min", true), { value: "0", label: "Never" }], default: "30 min" },
      { key: "CLAUDE_CODE_MAX_TURNS", env: true, label: "Turn limit", help: "Most agent steps in one run when none is given.", options: nums([10, 25, 50, 100, 250, 500], "", true), default: "No limit" },
    ]),
    ...group("Network, updates and privacy", true, [
      { key: "API_TIMEOUT_MS", env: true, label: "Request timeout", help: "How long one request waits for the API to start answering.", options: ms([60, 300, 600, 1200]), default: "10 min" },
      { key: "CLAUDE_CODE_MAX_RETRIES", env: true, label: "Retries", help: "How many times a failed request is retried.", options: nums([0, 3, 5, 10, 20], "", true), default: "10" },
      { key: "CLAUDE_CODE_RETRY_WATCHDOG", env: true, label: "Keep retrying when busy", help: "For unattended sessions: keep retrying rate-limit and overload errors past the retry count.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_STREAM_IDLE_TIMEOUT_MS", env: true, label: "Stalled stream timeout", help: "Close a reply stream that has gone silent for this long.", options: ms([300, 600, 1200, 1800]), default: "Chosen by Claude Code" },
      { key: "CLAUDE_CODE_RESUME_INTERRUPTED_TURN", env: true, label: "Resume interrupted turns", help: "If the last session stopped mid-answer, continue it automatically.", options: ENV_ON_OFF, default: "Off" },
      { key: "DISABLE_UPDATES", env: true, label: "Block all updates", help: "Block every update, including manual claude update.", options: ENV_ON, default: "Off" },
      { key: "FORCE_AUTOUPDATE_PLUGINS", env: true, label: "Update plugins anyway", help: "Keep updating plugins even when auto-update is off.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL", env: true, label: "Skip official marketplace", help: "Don't add Anthropic's plugin marketplace on first run.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_SYNC_SKILLS", env: true, label: "Download claude.ai skills here", help: "Download your claude.ai account's skills in headless sessions too.", options: ENV_ON, default: "Off" },
      { key: "CLAUDE_CODE_DEBUG_LOG_LEVEL", env: true, label: "Debug log detail", help: "Least important message written to the debug log.", options: pick("verbose", "debug", "info", "warn", "error"), default: "Debug" },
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
      { key: "model_context_window", label: "Context window", help: "How many tokens of context Codex assumes the model has. Set it only when Codex guesses wrong.", options: nums([128000, 200000, 272000, 400000, 1000000], "tokens"), default: "Known per model" },
      { key: "oss_provider", label: "Local model app", help: "Which local model app --oss uses.", options: pick(["lmstudio", "LM Studio"], ["ollama", "Ollama"]), default: "Asks each time" },
    ]),
    ...group("Permissions and sandbox", false, [
      { key: "approval_policy", label: "Approvals", help: "When Codex asks before acting. On request: the model asks when it needs to; Never: never asks, and failures go straight back to the model.", options: pick("on-request", "never"), default: "On request" },
      { key: "sandbox_mode", label: "Sandbox", help: "What commands may touch. Read only; Workspace write (edit inside the project); Full access (no sandbox).", options: pick(["read-only", "Read only"], ["workspace-write", "Workspace write"], ["danger-full-access", "Full access"]), default: "Read only outside a trusted project" },
      { key: "sandbox_workspace_write.network_access", label: "Network in workspace sandbox", help: "Let sandboxed commands reach the network.", options: ON_OFF, default: "Off" },
      { key: "approvals_reviewer", label: "Who reviews escalations", help: "You, or an automatic reviewer agent that weighs the risk before approving.", options: pick(["user", "You"], ["auto_review", "Auto reviewer"]), default: "Auto reviewer when eligible" },
      { key: "default_permissions", label: "Permission profile", help: "A built-in permission profile, used instead of the sandbox setting above: read only, edit the workspace, or full access.", options: pick([":read-only", "Read only"], [":workspace", "Workspace"], [":danger-full-access", "Full access"]), default: "Uses the sandbox setting" },
      { key: "sandbox_workspace_write.exclude_slash_tmp", label: "Protect /tmp", help: "In workspace-write mode, don't let commands write to /tmp.", options: ON_OFF, default: "Off" },
      { key: "sandbox_workspace_write.exclude_tmpdir_env_var", label: "Protect $TMPDIR", help: "In workspace-write mode, don't let commands write to the temp folder named by $TMPDIR.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Tools", false, [
      { key: "web_search", label: "Web search", help: "Live searches the web; Cached uses OpenAI's index; Disabled turns it off.", options: pick("live", "cached", "indexed", "disabled"), default: "Cached" },
      { key: "features.memories", label: "Memories", help: "Let Codex remember facts across threads.", options: ON_OFF, default: "Follows Codex" },
      { key: "agents.enabled", label: "Subagents", help: "Let Codex spawn helper agents.", options: ON_OFF, default: "On" },
      { key: "features.goals", label: "Goals", help: "Let Codex keep a goal and continue working toward it on its own.", options: ON_OFF, default: "On" },
      { key: "features.fast_mode", label: "Fast mode", help: "Offer Fast mode on models that support it.", options: ON_OFF, default: "On" },
      { key: "features.ultrafast_mode", label: "Ultrafast mode", help: "Offer Ultrafast mode on models and plans that support it.", options: ON_OFF, default: "On" },
      { key: "features.image_generation", label: "Image generation", help: "Let Codex create images.", options: ON_OFF, default: "On" },
      { key: "features.view_image", label: "View images", help: "Let Codex open local image files to look at them.", options: ON_OFF, default: "On" },
      { key: "features.apps", label: "Apps (connectors)", help: "Let Codex use the apps connected to your ChatGPT account.", options: ON_OFF, default: "On" },
      { key: "features.plugins", label: "Plugins", help: "Load Codex plugins.", options: ON_OFF, default: "On" },
      { key: "features.hooks", label: "Hooks", help: "Run the lifecycle hooks set in hooks.json or the [hooks] table.", options: ON_OFF, default: "On" },
      { key: "features.browser_use", label: "Browser use", help: "Let Codex drive a web browser.", options: ON_OFF, default: "On" },
      { key: "features.computer_use", label: "Computer use", help: "Let Codex see and control apps on your computer.", options: ON_OFF, default: "On" },
    ]),
    ...group("Context", true, [
      { key: "model_auto_compact_token_limit", label: "Compact after", help: "Compact the conversation once it reaches this many tokens.", options: nums([100000, 150000, 200000, 300000, 500000], "tokens"), default: "Chosen by the model" },
      { key: "tool_output_token_limit", label: "Tool output kept", help: "Most tokens of one tool result kept in the conversation.", options: nums([5000, 10000, 20000, 50000], "tokens"), default: "Chosen by Codex" },
      { key: "project_doc_max_bytes", label: "AGENTS.md size limit", help: "Most bytes of AGENTS.md instructions read into each thread.", options: nums([16, 32, 64, 128], "KB", false, 1024), default: "32 KB" },
      { key: "include_environment_context", label: "Environment context", help: "Tell the model about the working folder, shell and sandbox each turn.", options: ON_OFF, default: "On" },
      { key: "include_environment_context_time", label: "Date and time", help: "Include the current date and time zone in that context.", options: ON_OFF, default: "On" },
      { key: "include_permissions_instructions", label: "Permission instructions", help: "Explain the sandbox and approval rules to the model.", options: ON_OFF, default: "On" },
      { key: "history.persistence", label: "Prompt history", help: "Save your prompts to history.jsonl, or keep nothing.", options: pick(["save-all", "Save all"], ["none", "None"]), default: "Save all" },
      { key: "history.max_bytes", label: "Prompt history size", help: "Largest the prompt history file may grow; the oldest prompts are dropped first.", options: nums([1, 5, 20, 100], "MB").map((o, i) => ({ ...o, value: [1, 5, 20, 100][i]! * 1048576 })), default: "No limit" },
      { key: "model_post_turn_compact_threshold_percent", label: "Compact after an answer at", help: "After each final answer, compact once the context is this full.", options: nums([50, 60, 70, 80, 90], "%"), default: "Off" },
      { key: "skills.bundled.enabled", label: "Bundled skills", help: "Load the skills that ship with Codex.", options: ON_OFF, default: "On" },
      { key: "skills.include_instructions", label: "Skill instructions", help: "Tell the model how to find and use skills.", options: ON_OFF, default: "On" },
      { key: "skills.max_context_tokens", label: "Skill list size", help: "Tokens kept for the list of available skills (at most 10,000).", options: nums([1000, 2500, 5000, 10000], "tokens"), default: "2% of the context window" },
      { key: "include_apps_instructions", label: "Apps instructions", help: "Explain the connected apps to the model.", options: ON_OFF, default: "On" },
      { key: "include_collaboration_mode_instructions", label: "Collaboration mode instructions", help: "Explain the current collaboration mode (such as plan mode) to the model.", options: ON_OFF, default: "On" },
    ]),
    ...group("Subagents", true, [
      { key: "agents.default_subagent_model", label: "Subagent model", help: "Model for helper agents when the spawn call doesn't pick one.", options: [], source: "models", default: "Same as the session" },
      { key: "agents.default_subagent_reasoning_effort", label: "Subagent effort", help: "Reasoning effort for helper agents.", options: pick("low", "medium", "high", "xhigh"), default: "Same as the session" },
      { key: "agents.max_concurrent_threads_per_session", label: "Subagents at once", help: "How many helper agents may be open at the same time.", options: nums([2, 4, 6, 8, 16]), default: "Chosen by Codex" },
      { key: "agents.max_depth", label: "Subagent depth", help: "How many layers deep helper agents may start their own.", options: nums([1, 2, 3, 5]), default: "Chosen by Codex" },
      { key: "agents.interrupt_message", label: "Tell the model about interrupts", help: "Note in the conversation when you interrupt an agent's turn.", options: ON_OFF, default: "On" },
      { key: "features.multi_agent_v2", label: "New multi-agent system", help: "Use the newer multi-agent tools.", options: ON_OFF, default: "Off" },
      { key: "auto_review.timeout_ms", label: "Auto-reviewer time limit", help: "How long the automatic reviewer may take on one approval.", options: [...nums([30, 90, 300], "s", false, 1000).map((o) => ({ ...o, label: dur(Number(o.value) / 1000) })), { value: 0, label: "No limit" }], default: "90 s" },
      { key: "goals.max_goal_token_budget", label: "Goal token budget", help: "Default token budget for a new goal, and the most a goal may ask for.", options: nums([100000, 500000, 1000000, 5000000, 20000000], "tokens"), default: "No limit" },
    ]),
    ...group("Shell and MCP", true, [
      { key: "allow_login_shell", label: "Login shell", help: "Let commands run in a login shell, which loads your shell profile.", options: ON_OFF, default: "On" },
      { key: "shell_environment_policy.inherit", label: "Command environment", help: "Which environment variables commands get: all of yours, a core set, or none.", options: pick("all", "core", "none"), default: "All" },
      { key: "background_terminal_max_timeout", label: "Background output wait", help: "Longest wait for output from a background terminal.", options: nums([60, 300, 600, 1800], "s", false, 1000).map((o, i) => ({ ...o, label: dur([60, 300, 600, 1800][i]!) })), default: "5 min" },
      { key: "mcp_optional_startup_grace_ms", label: "Optional MCP wait", help: "How long to wait for optional MCP servers before the first turn.", options: [0, 1000, 3000, 10000].map((v) => ({ value: v, label: v ? `${v / 1000} s` : "Don't wait" })), default: "1 s" },
      { key: "shell_environment_policy.ignore_default_excludes", label: "Pass secret-looking variables", help: "Give commands variables whose names contain KEY, SECRET or TOKEN (On) or strip them (Off).", options: ON_OFF, default: "On" },
      { key: "features.shell_snapshot", label: "Shell snapshot", help: "Capture your shell environment once to make later commands start faster.", options: ON_OFF, default: "On" },
      { key: "features.mcp_lazy_stdio_startup", label: "Start MCP servers on first use", help: "Start local MCP servers when one of their tools is first called, if their tool list is known.", options: ON_OFF, default: "On" },
      { key: "features.skill_mcp_dependency_install", label: "Install MCP servers skills need", help: "Offer to install MCP servers a skill depends on.", options: ON_OFF, default: "On" },
      { key: "features.prevent_idle_sleep", label: "Keep the computer awake", help: "Experimental: stop the computer from sleeping while Codex is working.", options: ON_OFF, default: "Off" },
      { key: "computer_use.default_app_access", label: "Computer use app access", help: "Whether computer use may control an app that has no rule of its own.", options: pick("allow", "deny"), default: "Not set" },
      { key: "browser_use.default_origin_policy.access", label: "Browser site access", help: "Whether browser use may open a site that has no rule of its own.", options: pick("allow", "deny"), default: "Not set" },
      { key: "browser_use.default_origin_policy.uploads", label: "Browser uploads", help: "Whether browser use may upload files to sites.", options: pick("allow", "deny"), default: "Not set" },
      { key: "browser_use.default_origin_policy.downloads", label: "Browser downloads", help: "Whether browser use may download files.", options: pick("allow", "deny"), default: "Not set" },
      { key: "thread_unload_delay_secs", label: "Unload idle threads after", help: "How long the app server keeps an idle thread loaded once nothing is watching it.", options: [{ value: 0, label: "Right away" }, ...nums([60, 300, 900, 3600], "s").map((o) => ({ ...o, label: dur(Number(o.value)) }))], default: "1 min" },
    ]),
    ...group("Privacy and updates", true, [
      { key: "check_for_update_on_startup", label: "Check for updates", help: "Look for a new Codex version at start.", options: ON_OFF, default: "On" },
      { key: "analytics.enabled", label: "Analytics", help: "Send product analytics to OpenAI.", options: ON_OFF, default: "On" },
      { key: "feedback.enabled", label: "Feedback uploads", help: "Allow feedback uploads.", options: ON_OFF, default: "On" },
      { key: "hide_agent_reasoning", label: "Hide reasoning", help: "Don't send reasoning events to the app.", options: ON_OFF, default: "Off" },
      { key: "show_raw_agent_reasoning", label: "Raw reasoning", help: "Show the model's raw reasoning where it is available.", options: ON_OFF, default: "Off" },
      { key: "suppress_unstable_features_warning", label: "Hide unstable feature warning", help: "Don't warn when a feature still in development is turned on.", options: ON_OFF, default: "Off" },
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
      { key: "experimental.gemma", label: "Gemma models", help: "Offer Google's open Gemma models through the Gemini API.", options: ON_OFF, default: "On" },
    ]),
    ...group("Permissions", false, [
      { key: "general.defaultApprovalMode", label: "Approval mode", help: "Default asks before each action; Auto edit approves file edits; Plan only reads.", options: pick(["default", "Default"], ["auto_edit", "Auto edit"], ["plan", "Plan"]), default: "Default" },
      { key: "security.folderTrust.enabled", label: "Folder trust", help: "Ask before trusting a new folder's settings and tools.", options: ON_OFF, default: "On" },
      { key: "security.disableYoloMode", label: "Block YOLO mode", help: "Refuse the approve-everything mode even when asked for.", options: ON_OFF, default: "Off" },
      { key: "tools.sandbox", label: "Sandbox", help: "Run tools in an isolated container or profile.", options: ON_OFF, default: "Off" },
      { key: "general.plan.enabled", label: "Plan mode", help: "Offer plan mode, where Gemini only reads and plans before changing anything.", options: ON_OFF, default: "On" },
      { key: "tools.sandboxNetworkAccess", label: "Network in the sandbox", help: "Let sandboxed tools reach the network.", options: ON_OFF, default: "Off" },
      { key: "security.toolSandboxing", label: "Sandbox each tool", help: "Isolate each tool call on its own instead of sandboxing the whole CLI.", options: ON_OFF, default: "Off" },
      { key: "security.enablePermanentToolApproval", label: "\"Allow in all future sessions\"", help: "Add an option to approve a tool for good, not just for this session.", options: ON_OFF, default: "Off" },
      { key: "security.autoAddToPolicyByDefault", label: "Remember approvals by default", help: "In trusted folders, pre-select \"allow in all future sessions\" for low-risk tools.", options: ON_OFF, default: "Off" },
      { key: "security.disableAlwaysAllow", label: "No \"always allow\"", help: "Remove the always-allow choices from approval prompts, so every action is approved one at a time.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Features", false, [
      { key: "general.enableNotifications", label: "Notifications", help: "Desktop notifications when Gemini needs you or finishes.", options: ON_OFF, default: "Off" },
      { key: "general.checkpointing.enabled", label: "Checkpoints", help: "Save a restore point before each file change.", options: ON_OFF, default: "Off" },
      { key: "experimental.enableAgents", label: "Subagents", help: "Let Gemini delegate to local and remote subagents.", options: ON_OFF, default: "On" },
      { key: "skills.enabled", label: "Skills", help: "Load Agent Skills.", options: ON_OFF, default: "On" },
      { key: "useWriteTodos", label: "To-do tool", help: "Let Gemini keep a to-do list while it works.", options: ON_OFF, default: "On" },
      { key: "experimental.autoMemory", label: "Auto memory", help: "Extract memories and skills from past sessions in the background.", options: ON_OFF, default: "Off" },
      { key: "experimental.worktrees", label: "Worktrees", help: "Manage git worktrees automatically for parallel work.", options: ON_OFF, default: "Off" },
      { key: "general.sessionRetention.maxAge", label: "Keep sessions for", help: "Delete chats older than this.", options: pick(["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"], ["365d", "1 year"]), default: "30 days" },
      { key: "general.sessionRetention.enabled", label: "Clean up old sessions", help: "Delete old chats automatically.", options: ON_OFF, default: "On" },
      { key: "general.sessionRetention.maxCount", label: "Sessions kept", help: "Keep only this many recent chats.", options: nums([50, 100, 250, 500, 1000], "sessions"), default: "No limit" },
      { key: "general.topicUpdateNarration", label: "Short progress updates", help: "Report progress as brief topic updates instead of chatty narration.", options: ON_OFF, default: "On" },
      { key: "experimental.modelSteering", label: "Steer while working", help: "Let you send hints that Gemini reads while it is still running tools.", options: ON_OFF, default: "Off" },
      { key: "tools.shell.backgroundCompletionBehavior", label: "When a background command ends", help: "Do nothing (Silent), hand its output to Gemini (Inject), or just tell you (Notify).", options: pick("silent", "inject", "notify"), default: "Silent" },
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
      { key: "model.requestTimeoutMs", label: "Request timeout", help: "How long to wait for the API to start answering before retrying.", options: ms([30, 60, 120, 300]).map((o) => ({ ...o, value: Number(o.value) })), default: "1 min" },
      { key: "general.retryFetchErrors", label: "Retry network errors", help: "Retry requests that fail with a network error.", options: ON_OFF, default: "On" },
      { key: "model.skipNextSpeakerCheck", label: "Skip next-speaker check", help: "Don't ask the model whether it should keep talking after each reply.", options: ON_OFF, default: "On" },
      { key: "tools.shell.enableInteractiveShell", label: "Interactive shell", help: "Run commands in a real terminal so interactive programs work.", options: ON_OFF, default: "On" },
      { key: "tools.shell.enableShellOutputEfficiency", label: "Compact command output", help: "Trim command output before it reaches the model.", options: ON_OFF, default: "On" },
      { key: "security.enableConseca", label: "AI security checker", help: "Use a model to write and enforce security rules for each task's tool use.", options: ON_OFF, default: "Off" },
      { key: "security.blockGitExtensions", label: "Block extensions from git", help: "Refuse to install or load extensions straight from a git repository.", options: ON_OFF, default: "Off" },
      { key: "experimental.extensionReloading", label: "Reload extensions live", help: "Load and unload extensions without restarting.", options: ON_OFF, default: "Off" },
      { key: "advanced.autoConfigureMemory", label: "Raise Node memory limit", help: "Give Gemini CLI more memory automatically at start.", options: ON_OFF, default: "On" },
      { key: "advanced.ignoreLocalEnv", label: "Ignore project .env", help: "Don't read a generic .env file in the project folder.", options: ON_OFF, default: "Off" },
      { key: "advanced.dnsResolutionOrder", label: "DNS order", help: "Prefer IPv4 addresses, or use what the system returns.", options: pick(["ipv4first", "IPv4 first"], ["verbatim", "System order"]), default: "System order" },
    ]),
    ...group("Browser agent", true, [
      { key: "agents.browser.sessionMode", label: "Browser profile", help: "Keep a browser profile between runs (Persistent), start clean each time (Isolated), or attach to a browser already open (Existing).", options: pick("persistent", "isolated", "existing"), default: "Persistent" },
      { key: "agents.browser.headless", label: "Hidden browser", help: "Run the browser without a window.", options: ON_OFF, default: "Off" },
      { key: "agents.browser.maxActionsPerTask", label: "Actions per task", help: "Most browser actions in one task before the agent is stopped.", options: nums([25, 50, 100, 250, 500]), default: "100" },
      { key: "agents.browser.confirmSensitiveActions", label: "Confirm sensitive actions", help: "Ask before filling forms or running scripts in a page.", options: ON_OFF, default: "Off" },
      { key: "agents.browser.blockFileUploads", label: "Block uploads", help: "Never upload files from the browser.", options: ON_OFF, default: "Off" },
      { key: "agents.browser.disableUserInput", label: "Lock the window while working", help: "Block your mouse and keyboard in the browser window while the agent drives it.", options: ON_OFF, default: "On" },
    ]),
    ...group("Context management", true, [
      { key: "context.fileFiltering.respectGeminiIgnore", label: "Respect .geminiignore", help: "Skip files listed in .geminiignore.", options: ON_OFF, default: "On" },
      { key: "context.loadMemoryFromIncludeDirectories", label: "GEMINI.md from added folders", help: "Also load GEMINI.md files from extra included folders.", options: ON_OFF, default: "Off" },
      { key: "experimental.contextManagement", label: "New context management", help: "Experimental: trim and summarise old turns and tool output with the limits below.", options: ON_OFF, default: "Off" },
      { key: "contextManagement.historyWindow.maxTokens", label: "Compress history after", help: "Tokens of history before compression starts.", options: nums([50000, 100000, 150000, 300000, 600000], "tokens"), default: "150,000 tokens" },
      { key: "contextManagement.historyWindow.retainedTokens", label: "History always kept", help: "Most recent tokens never compressed.", options: nums([10000, 20000, 40000, 80000], "tokens"), default: "40,000 tokens" },
      { key: "contextManagement.tools.distillation.maxOutputTokens", label: "Tool output shown", help: "Most tokens of a long tool result shown to the model.", options: nums([2500, 5000, 10000, 20000], "tokens"), default: "10,000 tokens" },
      { key: "experimental.generalistProfile", label: "Generalist profile", help: "Tuning for general coding tasks.", options: ON_OFF, default: "Off" },
      { key: "experimental.powerUserProfile", label: "Power user profile", help: "Like the generalist profile, keeping more context at the cost of the prompt cache.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Environment", true, [
      { key: "GEMINI_SANDBOX", env: true, label: "Sandbox engine", help: "Which sandbox runs tools: Docker, Podman, or macOS Seatbelt.", options: pick("docker", "podman", ["sandbox-exec", "Seatbelt (macOS)"]), default: "None" },
      { key: "GEMINI_SYSTEM_MD", env: true, label: "Own system prompt", help: "Replace the built-in system prompt with .gemini/system.md.", options: pick(["true", "Use system.md"]), default: "Built-in prompt" },
      { key: "GEMINI_CLI_TRUST_WORKSPACE", env: true, label: "Trust every folder", help: "Treat every working folder as trusted.", options: ENV_TRUE_FALSE, default: "Off" },
      { key: "SEATBELT_PROFILE", env: true, label: "macOS sandbox profile", help: "How strict the macOS sandbox is: writes only in the project (Permissive), reads limited too (Restrictive), or reads and writes only in the project (Strict).", options: pick(["permissive-open", "Permissive"], ["restrictive-open", "Restrictive"], ["strict-open", "Strict"]), default: "Permissive" },
      { key: "GEMINI_WRITE_SYSTEM_MD", env: true, label: "Save the system prompt", help: "Write the built-in system prompt to .gemini/system.md so you can read or edit it.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "DEBUG", env: true, label: "Debug logging", help: "Write detailed debug logs.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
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
      { key: "fastModel", label: "Fast model", help: "A smaller model for prompt suggestions and quick side jobs.", options: [], source: "models", default: "The main model" },
      { key: "compactionModel", label: "Compaction model", help: "The model that summarises the conversation when it gets long.", options: [], source: "models", default: "The main model" },
      { key: "visionModel", label: "Vision model", help: "An image-capable model that describes images for a text-only main model.", options: [], source: "models", default: "None" },
      { key: "advisorModel", label: "Advisor model", help: "A model the agent can ask for a second opinion. It sees the conversation.", options: [], source: "models", default: "Off" },
    ]),
    ...group("Permissions", false, [
      { key: "tools.approvalMode", label: "Approval mode", help: "Plan only reads; Default asks; Auto edit approves edits; Auto lets a classifier approve safe actions; YOLO approves everything.", options: pick("plan", "default", ["auto-edit", "Auto edit"], "auto", ["yolo", "YOLO"]), default: "Auto" },
      { key: "security.folderTrust.enabled", label: "Folder trust", help: "Ask before trusting a new folder.", options: ON_OFF, default: "Off" },
      { key: "tools.autoAccept", label: "Auto-approve safe tools", help: "Run read-only and other safe tools without asking.", options: ON_OFF, default: "Off" },
      { key: "permissions.autoMode.classifyAllShell", label: "Check every command in auto mode", help: "In auto mode, send every shell command through the safety classifier, even read-only ones.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Memory", false, [
      { key: "memory.enableManagedAutoMemory", label: "Auto memory", help: "Pick up memories from conversations in the background.", options: ON_OFF, default: "On" },
      { key: "memory.enableManagedAutoDream", label: "Memory consolidation", help: "Tidy collected memories automatically.", options: ON_OFF, default: "On" },
      { key: "memory.enableAutoSkill", label: "Auto skills", help: "Suggest reusable skills after tool-heavy work.", options: ON_OFF, default: "Off" },
      { key: "memory.autoSkillConfirm", label: "Confirm auto skills", help: "Ask before saving a skill written automatically.", options: ON_OFF, default: "On" },
      { key: "memory.enableTeamMemory", label: "Team memory", help: "Keep a project memory in .qwen/team-memory that collaborators share through git.", options: ON_OFF, default: "Off" },
      { key: "memory.enableStructuredRecall", label: "Structured recall", help: "Recall memories from a searchable tree instead of one flat list.", options: ON_OFF, default: "Off" },
      { key: "general.showSessionRecap", label: "Session recap", help: "Show a one-line recap of where you left off when you come back.", options: ON_OFF, default: "Off" },
      { key: "general.cleanupPeriodDays", label: "Keep backups for", help: "How long rewind backups and background agent transcripts are kept.", options: nums([7, 14, 30, 90, 180], "days"), default: "30 days" },
      { key: "general.preventSystemSleep", label: "Keep the computer awake", help: "Stop the computer from sleeping while Qwen is working.", options: ON_OFF, default: "On" },
      { key: "experimental.cron", label: "Scheduled prompts", help: "Let the model schedule recurring prompts in a session.", options: ON_OFF, default: "On" },
      { key: "experimental.agentTeam", label: "Agent teams", help: "Experimental: let the model create a team of agents that coordinate.", options: ON_OFF, default: "Off" },
      { key: "experimental.artifact", label: "Artifacts", help: "Let the model publish an HTML page you can open.", options: ON_OFF, default: "On" },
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
      { key: "context.fileFiltering.respectQwenIgnore", label: "Respect .qwenignore", help: "Skip files listed in .qwenignore.", options: ON_OFF, default: "On" },
      { key: "context.loadFromIncludeDirectories", label: "Memory from added folders", help: "Also load QWEN.md files from extra included folders.", options: ON_OFF, default: "Off" },
      { key: "context.clearContextOnIdle.toolResultsThresholdMinutes", label: "Clear old tool output when idle", help: "After this long idle, drop the content of old tool results to save context.", options: [...nums([15, 30, 60, 120], "min"), { value: -1, label: "Never" }], default: "60 min" },
      { key: "tools.truncateToolOutputLines", label: "Tool output lines kept", help: "Lines kept when long tool output is cut.", options: nums([200, 500, 1000, 2000, 5000], "lines"), default: "1,000 lines" },
      { key: "tools.toolOutputBatchBudget", label: "Batch output budget", help: "Characters of combined output allowed from one batch of tool calls.", options: nums([50000, 100000, 200000, 400000], "chars"), default: "200,000 chars" },
      { key: "tools.shell.defaultTimeoutMs", label: "Command timeout", help: "How long a command may run when the model doesn't ask for longer.", options: ms([60, 120, 300, 600, 1800]).map((o) => ({ ...o, value: Number(o.value) })), default: "Chosen by Qwen Code" },
      { key: "tools.useBuiltinRipgrep", label: "Bundled ripgrep", help: "Fall back to the bundled ripgrep when none is installed.", options: ON_OFF, default: "On" },
      { key: "tools.listDirectory.enabled", label: "List folder tool", help: "Give the model a tool that lists a folder.", options: ON_OFF, default: "Off" },
      { key: "tools.webSearch.maxPerSession", label: "Web searches per session", help: "Most web searches in one session, shared with subagents.", options: nums([20, 50, 200, 1000]), default: "200" },
      { key: "experimental.emitToolUseSummaries", label: "Tool batch labels", help: "Write a short label for each batch of tool calls.", options: ON_OFF, default: "On" },
      { key: "disableAllHooks", label: "Turn off hooks", help: "Stop every hook from running.", options: ON_OFF, default: "Off" },
      { key: "advanced.autoConfigureMemory", label: "Raise Node memory limit", help: "Give Qwen Code more memory automatically at start.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Limits and requests", true, [
      { key: "model.maxSessionTurns", label: "Turn limit", help: "Most turns kept in one session.", options: [...nums([50, 100, 250, 500]), { value: -1, label: "No limit" }], default: "No limit" },
      { key: "model.maxToolCalls", label: "Tool calls per run", help: "Most tool calls in one run.", options: [...nums([50, 100, 500, 1000]), { value: -1, label: "No limit" }], default: "No limit" },
      { key: "model.maxToolCallsPerTurn", label: "Tool calls per turn", help: "Most tool calls in one model turn.", options: nums([10, 25, 50, 100]), default: "No limit" },
      { key: "model.goalTokenBudget", label: "Goal token budget", help: "Tokens a new goal may spend on its own.", options: nums([100000, 500000, 1000000, 5000000], "tokens"), default: "Chosen by Qwen Code" },
      { key: "model.goalMaxTurns", label: "Goal turn limit", help: "Turns a new goal may take.", options: nums([10, 25, 50, 100, 250]), default: "Chosen by Qwen Code" },
      { key: "model.generationConfig.contextWindowSize", label: "Context window", help: "Context size to assume for the model, when the provider's limit differs.", options: nums([32000, 128000, 200000, 256000, 1000000], "tokens"), default: "Known per model" },
      { key: "model.generationConfig.timeout", label: "Request timeout", help: "How long one request may take.", options: ms([60, 120, 300, 600]).map((o) => ({ ...o, value: Number(o.value) })), default: "Provider default" },
      { key: "model.generationConfig.streamIdleTimeoutMs", label: "Stalled stream timeout", help: "Stop a reply stream that has gone silent for this long.", options: [...ms([30, 60, 120, 300]).map((o) => ({ ...o, value: Number(o.value) })), { value: 0, label: "Never" }], default: "Chosen by Qwen Code" },
      { key: "model.generationConfig.maxRetries", label: "Retries", help: "How many times a failed request is retried.", options: nums([0, 1, 3, 5, 10]), default: "Provider default" },
      { key: "model.generationConfig.enableCacheControl", label: "Prompt caching", help: "Use the provider's prompt cache.", options: ON_OFF, default: "On" },
      { key: "model.skipNextSpeakerCheck", label: "Skip next-speaker check", help: "Don't ask the model whether it should keep talking after each reply.", options: ON_OFF, default: "On" },
      { key: "model.skipStartupContext", label: "Skip startup context", help: "Don't send the workspace overview at the start of each session.", options: ON_OFF, default: "Off" },
      { key: "model.catalogRefresh", label: "Refresh model catalog", help: "Download the public model catalog in the background once a day.", options: ON_OFF, default: "On" },
      { key: "experimental.modelAvailabilityTracking", label: "Track model health", help: "Remember which models are failing during a session and skip them.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Subagents", true, [
      { key: "agents.defaultBackground", label: "Subagents in the background", help: "Run subagents in the background (On) or wait for their results (Off).", options: ON_OFF, default: "On" },
      { key: "agents.maxParallelAgents", label: "Background subagents at once", help: "Most background subagents running together; the rest wait.", options: nums([2, 4, 8, 16]), default: "No limit" },
      { key: "agents.crossSessionMessaging", label: "Messages between sessions", help: "Let Qwen Code sessions on this computer message each other.", options: ON_OFF, default: "On" },
      { key: "agents.builtin.exploreModel", label: "Explore agent model", help: "Model for the built-in Explore subagent: the session's model, the fast model, or one you pick.", options: pick(["inherit", "Same as the session"], ["fast", "Fast model"]), source: "models", default: "Same as the session" },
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
      { key: "subagent_depth", label: "Subagent depth", help: "How many layers deep subagents may start their own subagents. 1 means subagents can't start any.", options: nums([1, 2, 3, 5]), default: "1" },
    ]),
    ...group("Sessions", false, [
      { key: "share", label: "Sharing", help: "Whether sessions may be shared by link: when you ask, automatically, or never.", options: pick("manual", "auto", "disabled"), default: "Manual" },
      { key: "autoupdate", label: "Updates", help: "Check for new versions and show a notice.", options: ON_OFF, default: "On" },
      { key: "snapshot", label: "Snapshots", help: "Record file snapshots so changes can be undone.", options: ON_OFF, default: "On" },
      { key: "OPENCODE_AUTO_SHARE", env: true, label: "Share every session", help: "Share each new session by link automatically.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_AUTOUPDATE", env: true, label: "Turn off update checks", help: "Never check for new versions.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
    ]),
    ...group("Context", true, [
      { key: "compaction.auto", label: "Auto compact", help: "Compact when the context is full.", options: ON_OFF, default: "On" },
      { key: "compaction.prune", label: "Prune old tool output", help: "Drop old tool outputs to save context.", options: ON_OFF, default: "Off" },
      { key: "compaction.tail_turns", label: "Recent turns kept word for word", help: "How many of your latest turns survive compaction unchanged.", options: nums([1, 2, 4, 8]), default: "Chosen by OpenCode" },
      { key: "compaction.preserve_recent_tokens", label: "Recent tokens kept", help: "Most tokens of recent turns kept unchanged after compaction.", options: nums([4000, 10000, 20000, 40000], "tokens"), default: "Chosen by OpenCode" },
      { key: "compaction.reserved", label: "Room kept for compaction", help: "Tokens left free so compaction itself never overflows the context.", options: nums([10000, 20000, 40000], "tokens"), default: "Chosen by OpenCode" },
      { key: "tool_output.max_lines", label: "Tool output lines", help: "Lines of tool output before it is cut and saved to a file.", options: nums([500, 1000, 2000, 5000], "lines"), default: "2,000 lines" },
      { key: "tool_output.max_bytes", label: "Tool output size", help: "Bytes of tool output before it is cut and saved to a file.", options: nums([25, 50, 100, 250], "KB").map((o, i) => ({ ...o, value: [25, 50, 100, 250][i]! * 1024 })), default: "50 KB" },
      { key: "attachment.image.auto_resize", label: "Shrink large images", help: "Resize images that are too large before sending them.", options: ON_OFF, default: "On" },
      { key: "experimental.continue_loop_on_deny", label: "Keep going after a denial", help: "When you deny a tool call, let the agent carry on instead of stopping.", options: ON_OFF, default: "Off" },
      { key: "OPENCODE_DISABLE_AUTOCOMPACT", env: true, label: "Turn off auto compact (forced)", help: "Never compact automatically, whatever the config says.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_PRUNE", env: true, label: "Turn off pruning (forced)", help: "Never prune old tool output, whatever the config says.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
    ]),
    ...group("Tools and models", true, [
      { key: "OPENCODE_ENABLE_EXA", env: true, label: "Web search", help: "Turn on the web search tool.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_ENABLE_QUESTION_TOOL", env: true, label: "Question tool", help: "Let the agent ask you multiple-choice questions.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_EXPERIMENTAL_PLAN_MODE", env: true, label: "Plan mode", help: "Experimental plan mode.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS", env: true, label: "Background subagents", help: "Let subagents run in the background.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_EXPERIMENTAL_LSP_TOOL", env: true, label: "Code intelligence tool", help: "Give the agent a language-server tool for definitions and references.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_EXPERIMENTAL", env: true, label: "All experimental features", help: "Turn on every experimental feature at once.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_ENABLE_EXPERIMENTAL_MODELS", env: true, label: "Experimental models", help: "List models marked experimental.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX", env: true, label: "Answer length limit", help: "Most tokens the model may write in one reply.", options: nums([8000, 16000, 32000, 64000], "tokens", true), default: "Chosen by OpenCode" },
      { key: "OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS", env: true, label: "Command timeout", help: "How long a shell command may run by default.", options: ms([60, 120, 300, 600, 1800]), default: "2 min" },
      { key: "OPENCODE_DISABLE_CLAUDE_CODE", env: true, label: "Ignore Claude Code files", help: "Don't read Claude Code's CLAUDE.md or skills.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT", env: true, label: "Ignore ~/.claude/CLAUDE.md", help: "Don't read your global Claude Code instructions.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS", env: true, label: "Ignore Claude Code skills", help: "Don't load skills from Claude Code's folders.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_EXTERNAL_SKILLS", env: true, label: "Ignore other tools' skills", help: "Load only OpenCode's own skills.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_DEFAULT_PLUGINS", env: true, label: "Turn off built-in plugins", help: "Don't load the plugins that ship with OpenCode.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_LSP_DOWNLOAD", env: true, label: "Don't download language servers", help: "Use only language servers already installed.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_MODELS_FETCH", env: true, label: "Don't refresh the model list", help: "Skip downloading the latest model catalog.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "OPENCODE_DISABLE_PROJECT_CONFIG", env: true, label: "Ignore project config", help: "Don't read opencode.json files inside projects.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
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
      { key: "models.session_summary", label: "Summary model", help: "Model that writes session summaries.", options: [], source: "models", default: "Chosen by Grok" },
      { key: "models.image_description", label: "Image model", help: "Model that describes images for models that can't see them.", options: [], source: "models", default: "Chosen by Grok" },
      { key: "ui.fork_secondary_model", label: "Fork model", help: "Model for the second agent when you fork a session.", options: [], source: "models", default: "Same as the default" },
    ]),
    ...group("Sandbox and approvals", false, [
      { key: "sandbox.profile", label: "Sandbox", help: "What commands may touch: off, the workspace only, read only, or strict.", options: pick("off", "workspace", ["read-only", "Read only"], "strict"), default: "Off" },
      { key: "sandbox.auto_allow_bash", label: "Auto-allow shell in sandbox", help: "Skip shell prompts while a sandbox is on.", options: ON_OFF, default: "Off" },
      { key: "ui.permission_mode", label: "Permission mode", help: "Default asks per tool type; Ask asks for everything; Auto approves what looks safe; Always approve allows everything.", options: pick(["default", "Default"], ["ask", "Ask"], ["auto", "Auto"], ["always-approve", "Always approve"]), default: "Default" },
      { key: "ui.remember_tool_approvals", label: "\"Always allow\" options", help: "Offer to always allow a tool when it asks for permission.", options: ON_OFF, default: "On" },
    ]),
    ...group("Session", false, [
      { key: "session.auto_compact_threshold_percent", label: "Compact at", help: "How full the context gets before automatic compaction.", options: nums([60, 70, 80, 85, 90, 95], "%"), default: "85%" },
      { key: "session.load_envrc", label: "Load .envrc", help: "Add the project's .envrc variables to shell commands.", options: ON_OFF, default: "On" },
      { key: "tools.respect_gitignore", label: "Respect .gitignore", help: "Search and read tools skip gitignored files.", options: ON_OFF, default: "Off" },
      { key: "cli.auto_update", label: "Auto-update", help: "Check for updates at launch.", options: ON_OFF, default: "On" },
      { key: "cli.channel", label: "Release channel", help: "Stable or early alpha builds.", options: pick("stable", "alpha"), default: "Stable" },
      { key: "features.web_fetch", label: "Web fetch", help: "The tool that opens web pages.", options: ON_OFF, default: "Off" },
      { key: "features.write_file", label: "Write tool", help: "Let the agent create files. Off keeps sessions read-only.", options: ON_OFF, default: "On" },
      { key: "features.lsp_tools", label: "Code intelligence", help: "The language-server tool for definitions and references.", options: ON_OFF, default: "Off" },
      { key: "subagents.enabled", label: "Subagents", help: "Let the agent start subagents.", options: ON_OFF, default: "On" },
      { key: "memory.enabled", label: "Memory", help: "Remember things across sessions.", options: ON_OFF, default: "On" },
      { key: "goal.enabled", label: "/goal", help: "Allow long, open-ended goal runs.", options: ON_OFF, default: "On" },
      { key: "hints.new_session_worktree_mode", label: "Worktree for new sessions", help: "Whether a new session works in its own git worktree.", options: pick("ask", "always", "never"), default: "Never" },
      { key: "hints.fork_worktree_mode", label: "Worktree for forks", help: "Whether a forked session gets its own git worktree.", options: pick("ask", "always", "never"), default: "Ask" },
      { key: "ui.cancel_subagents_on_turn_cancel", label: "Subagents when you stop a turn", help: "Stop running subagents too, let them finish, or ask each time.", options: pick(["ask", "Ask"], ["always_stop", "Stop them"], ["always_continue", "Let them finish"]), default: "Ask" },
    ]),
    ...group("Tools", true, [
      { key: "toolset.file_toolset", label: "File edit style", help: "How the model edits files: standard search-and-replace, or hash-anchored lines.", options: pick("standard", "hashline"), default: "Standard" },
      { key: "toolset.bash.timeout_secs", label: "Command timeout", help: "How long a foreground command may run.", options: nums([60, 120, 300, 600, 1800], "s").map((o) => ({ ...o, label: dur(o.value as number) })), default: "2 min" },
      { key: "toolset.bash.output_byte_limit", label: "Command output kept", help: "Most bytes of command output captured.", options: nums([20000, 50000, 100000], "bytes"), default: "20,000 bytes" },
      { key: "toolset.bash.max_timeout_secs", label: "Longest command timeout", help: "The most time the agent may ask for when it runs a long command.", options: [600, 1800, 3600, 10800, 36000].map((v) => ({ value: v, label: dur(v) })), default: "10 h" },
      { key: "models.max_retries", label: "Retries", help: "How many times a failed model request is retried.", options: nums([0, 2, 5, 10]), default: "Chosen by Grok" },
      { key: "models.max_completion_tokens", label: "Answer length limit", help: "Most tokens the model may write in one reply.", options: nums([8000, 16000, 32000, 64000], "tokens"), default: "Model default" },
      { key: "models.temperature", label: "Temperature", help: "Lower is more predictable, higher more varied.", options: [0, 0.3, 0.7, 1].map((v) => ({ value: v, label: String(v) })), default: "Model default" },
      { key: "models.stream_tool_calls", label: "Stream tool calls", help: "Stream tool calls as they are written. Some custom endpoints need this off.", options: ON_OFF, default: "On" },
      { key: "tools.disable_zdr_incompatible_tools", label: "Zero data retention tools only", help: "Turn off tools, such as video, that need output stored on xAI's servers.", options: ON_OFF, default: "Off" },
      { key: "ui.hunk_tracker_mode", label: "Change tracking", help: "Track file changes made by the agent, all uncommitted changes, or none.", options: pick(["agent_only", "Agent's changes"], ["all_dirty", "All changes"], ["off", "Off"]), default: "Agent's changes" },
      { key: "ui.combine_queued_prompts", label: "Combine queued prompts", help: "Merge follow-ups you send while it works into one turn.", options: ON_OFF, default: "Off" },
      { key: "GROK_RESPECT_GITIGNORE", env: true, label: "Respect .gitignore (forced)", help: "Force gitignore filtering on or off, whatever the config says.", options: ENV_ON_OFF, default: "Follows config" },
      { key: "GROK_CRASH_HANDLER", env: true, label: "Crash reports", help: "Write a crash report to the Grok folder if it crashes.", options: ENV_ON_OFF, default: "Off" },
      { key: "RUST_LOG", env: true, label: "Log level", help: "How much Grok writes to its log.", options: pick("error", "warn", "info", "debug", "trace"), default: "Chosen by Grok" },
      { key: "GROK_WEB_FETCH", env: true, label: "Web fetch (forced)", help: "The tool that opens web pages (off by default for safety).", options: ENV_ON_OFF, default: "Off" },
      { key: "GROK_MEMORY", env: true, label: "Memory (forced)", help: "Cross-session memory on or off.", options: ENV_ON_OFF, default: "Follows config" },
      { key: "GROK_SUBAGENTS", env: true, label: "Subagents (forced)", help: "The task tool that starts subagents.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_GOAL", env: true, label: "/goal (forced)", help: "Long, open-ended goal runs.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_LSP_TOOLS", env: true, label: "Code intelligence (forced)", help: "The language-server code tool.", options: ENV_ON_OFF, default: "Off" },
      { key: "GROK_WRITE_FILE", env: true, label: "Write tool (forced)", help: "Turn off to keep sessions read-only.", options: ENV_ON_OFF, default: "On" },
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
      { key: "GROK_CLAUDE_RULES_ENABLED", env: true, label: "Read Claude rules", help: "Also read Claude Code's rules folders.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CURSOR_SKILLS_ENABLED", env: true, label: "Read Cursor skills", help: "Also load skills from Cursor's folders.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CURSOR_AGENTS_ENABLED", env: true, label: "Read Cursor agents", help: "Also load Cursor's agent definitions.", options: ENV_ON_OFF, default: "On" },
      { key: "GROK_CURSOR_HOOKS_ENABLED", env: true, label: "Read Cursor hooks", help: "Also run Cursor's hooks.", options: ENV_ON_OFF, default: "On" },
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
      { key: "secondary_model.default_model", label: "Subagent model", help: "The model alias subagents and swarm workers run on.", options: [], source: "models", default: "Same as the session" },
      { key: "secondary_model.default_effort", label: "Subagent effort", help: "How hard subagents think.", options: EFFORTS, default: "Model default" },
    ]),
    ...group("Permissions", false, [
      { key: "default_permission_mode", label: "Permission mode", help: "Manual asks before actions; Auto approves safe ones; YOLO approves everything.", options: pick("manual", "auto", ["yolo", "YOLO"]), default: "Manual" },
      { key: "default_plan_mode", label: "Start in plan mode", help: "New sessions only plan until you approve.", options: ON_OFF, default: "Off" },
      { key: "workspace.require_trust", label: "Folder trust", help: "Ask before trusting a new folder.", options: ON_OFF, default: "On" },
      { key: "permission.dangerous_command_guard", label: "Dangerous command guard", help: "Stop and ask before commands that could destroy data, such as deleting whole folders.", options: ON_OFF, default: "On" },
    ]),
    ...group("Sessions", false, [
      { key: "merge_all_available_skills", label: "Skills from every folder", help: "Load skills from all known skill folders.", options: ON_OFF, default: "On" },
      { key: "telemetry", label: "Telemetry", help: "Send anonymous usage data.", options: ON_OFF, default: "On" },
      { key: "model_catalog.refresh_on_start", label: "Refresh model list at start", help: "Download the latest model list when Kimi starts.", options: ON_OFF, default: "On" },
    ]),
    ...group("Agent loop", true, [
      { key: "loop_control.max_steps_per_turn", label: "Steps per turn", help: "Most tool steps in one turn.", options: [{ value: 0, label: "Unlimited" }, ...nums([50, 100, 200, 500], "steps")], default: "Unlimited" },
      { key: "loop_control.max_attempts_per_step", label: "Attempts per step", help: "Most tries for a failing step.", options: nums([1, 3, 5, 10], ""), default: "10" },
      { key: "loop_control.reserved_context_size", label: "Reserved for output", help: "Tokens kept free for the answer; compaction starts when less is left.", options: nums([20000, 50000, 100000], "tokens"), default: "Chosen by Kimi" },
      { key: "task.bash_task_timeout_s", label: "Background command timeout", help: "Default limit for background shell tasks.", options: [{ value: 0, label: "None" }, ...nums([300, 600, 1800, 3600], "s").map((o) => ({ ...o, label: dur(o.value as number) }))], default: "10 min" },
      { key: "task.bash_auto_background_on_timeout", label: "Background on timeout", help: "Move a slow foreground command to the background instead of stopping it.", options: ON_OFF, default: "On" },
      { key: "task.keep_alive_on_exit", label: "Keep tasks after closing", help: "Leave background tasks running when the session closes.", options: ON_OFF, default: "Off" },
      { key: "loop_control.compaction_trigger_ratio", label: "Compact at", help: "How full the context gets before compaction.", options: [0.6, 0.7, 0.8, 0.85, 0.9, 0.95].map((v) => ({ value: v, label: `${Math.round(v * 100)}%` })), default: "Chosen by Kimi" },
      { key: "loop_control.compaction_max_attempts", label: "Compaction attempts", help: "Most tries when a compaction fails.", options: nums([1, 2, 3, 5]), default: "Chosen by Kimi" },
      { key: "loop_control.max_ralph_iterations", label: "Auto-continue rounds", help: "How many times Kimi may keep going on its own after it thinks it is done.", options: [...nums([0, 1, 3, 5, 10]), { value: -1, label: "No limit" }], default: "Chosen by Kimi" },
      { key: "background.max_running_tasks", label: "Background tasks at once", help: "Most background tasks running together.", options: nums([2, 4, 8, 16]), default: "Chosen by Kimi" },
      { key: "task.kill_grace_period_ms", label: "Stop grace period", help: "How long a stopped task gets to exit before it is killed.", options: ms([1, 5, 10, 30]).map((o) => ({ ...o, value: Number(o.value) })), default: "Chosen by Kimi" },
      { key: "task.print_background_mode", label: "One-shot runs with background work", help: "When a one-shot run ends with background tasks: exit, wait for them (Drain), or feed their results back to the model (Steer).", options: pick("exit", "drain", "steer"), default: "Chosen by Kimi" },
      { key: "subagent.timeout_ms", label: "Subagent time limit", help: "Longest a subagent may run.", options: ms([600, 1800, 3600, 7200, 14400]).map((o) => ({ ...o, value: Number(o.value) })), default: "2 h" },
      { key: "swarm.timeout_ms", label: "Swarm time limit", help: "Longest an agent swarm may run.", options: ms([600, 1800, 3600, 7200, 14400]).map((o) => ({ ...o, value: Number(o.value) })), default: "2 h" },
      { key: "mcp.startup_timeout_ms", label: "MCP startup timeout", help: "How long an MCP server may take to start.", options: ms([10, 30, 60, 120]).map((o) => ({ ...o, value: Number(o.value) })), default: "Chosen by Kimi" },
      { key: "mcp.tool_timeout_ms", label: "MCP tool timeout", help: "How long one MCP tool call may run.", options: ms([60, 300, 600, 1800]).map((o) => ({ ...o, value: Number(o.value) })), default: "Chosen by Kimi" },
      { key: "mcp.default_deferred", label: "Load MCP tools on demand", help: "List MCP tools only when they're needed, to save context.", options: ON_OFF, default: "Chosen by Kimi" },
      { key: "read.max_chars", label: "File read limit", help: "Most characters one file read returns.", options: nums([50000, 100000, 250000, 500000], "chars"), default: "Chosen by Kimi" },
      { key: "image.max_edge_px", label: "Image size limit", help: "Longest side images are scaled down to before sending.", options: nums([1024, 1568, 2048, 4096], "px"), default: "Chosen by Kimi" },
      { key: "token_counting.strategy", label: "Token counting", help: "How context use is counted: measured by the API with estimates in between, measured only, or estimated only.", options: pick(["measured+estimated", "Measured and estimated"], ["measured", "Measured"], ["estimated", "Estimated"]), default: "Measured and estimated" },
    ]),
    ...group("Environment", true, [
      { key: "KIMI_CODE_NO_AUTO_UPDATE", env: true, label: "Turn off auto-update", help: "Never update in the background.", options: ENV_ON, default: "Off" },
      { key: "KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY", env: true, label: "Swarm size", help: "Most agents an agent swarm runs at once.", options: nums([2, 4, 8, 16], "", true), default: "Chosen by Kimi" },
      { key: "KIMI_CODE_TRUST_WORKSPACE", env: true, label: "Trust every folder", help: "Treat every working folder as trusted, so project MCP servers and settings load without asking.", options: ENV_ON, default: "Off" },
      { key: "KIMI_CODE_DANGEROUS_COMMAND_GUARD", env: true, label: "Dangerous command guard (forced)", help: "Force the guard on or off, whatever the config says.", options: ENV_TRUE_FALSE, default: "Follows config" },
      { key: "KIMI_CODE_INFINITE_RETRY", env: true, label: "Retry forever", help: "Keep retrying failed model requests instead of giving up.", options: ENV_ON, default: "Off" },
      { key: "KIMI_MODEL_THINKING_EFFORT", env: true, label: "Force thinking effort", help: "Use this effort for every request, whatever the picker says.", options: EFFORTS, default: "Not forced" },
      { key: "KIMI_DISABLE_CRON", env: true, label: "Turn off scheduled tasks", help: "Remove in-session scheduled and recurring prompts.", options: ENV_ON, default: "Off" },
      { key: "KIMI_CODE_EXPERIMENTAL_PROMPT_PREDICTION", env: true, label: "Prompt prediction", help: "Experimental: suggest what you might ask next.", options: ENV_ON, default: "Off" },
      { key: "KIMI_CODE_LLM_HEADERS_TIMEOUT_MS", env: true, label: "Request timeout", help: "How long to wait for the model API to start answering.", options: ms([60, 300, 600, 1200]), default: "Chosen by Kimi" },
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
      { key: "planEffortLevel", label: "Plan mode effort", help: "Reasoning effort in plan mode. Unset uses the plan model's own default.", options: pick("none", "minimal", "low", "medium", "high", "xhigh", "max"), default: "Plan model's default" },
      { key: "planContextTier", label: "Plan mode context size", help: "Context size in plan mode on models with tiered pricing.", options: pick("default", ["long_context", "Long context"]), default: "Plan model's default" },
      { key: "autoTier", label: "Auto model profile", help: "What the Auto model favours: low cost, a balance, or the best answers.", options: pick("efficiency", "balance", "intelligence"), default: "Chosen by Copilot" },
      { key: "fusionTier", label: "Fusion tier", help: "How much the Auto model may spend on each answer.", options: pick("standard", "high", "max"), default: "Chosen by Copilot" },
    ]),
    ...group("Permissions", false, [
      { key: "defaultPermissionMode", label: "Permission mode", help: "Manual asks before writes and commands; Assisted lets an AI reviewer approve what looks safe; Allow all approves everything.", options: pick("manual", "assisted", ["allow-all", "Allow all"]), default: "Manual" },
      { key: "askUser", label: "Clarifying questions", help: "Let the agent ask you questions with a form.", options: ON_OFF, default: "On" },
      { key: "defaultMode", label: "Start in", help: "The mode new sessions start in: Interactive (you steer), Plan (plan first) or Autopilot (works through the task on its own).", options: pick("interactive", "plan", "autopilot"), default: "Interactive" },
      { key: "stayInAutopilot", label: "Stay in autopilot", help: "Stay in autopilot after a task is done instead of going back to interactive.", options: ON_OFF, default: "On" },
    ]),
    ...group("Features", false, [
      { key: "memory", label: "Memory", help: "Remember facts across sessions.", options: ON_OFF, default: "On" },
      { key: "experimental", label: "Experimental features", help: "Turn on features still in testing.", options: ON_OFF, default: "Off" },
      { key: "includeCoAuthoredBy", label: "Co-authored-by trailer", help: "Add a Co-authored-by line to commits the agent makes.", options: ON_OFF, default: "On" },
      { key: "toolSearch", label: "Tool search", help: "Load tools only when needed, to save context.", options: ON_OFF, default: "Chosen by Copilot" },
      { key: "continueOnAutoMode", label: "Switch to Auto when rate-limited", help: "Retry with the Auto model when you hit a rate limit.", options: ON_OFF, default: "Off" },
      { key: "autoUpdate", label: "Auto-update", help: "Download new versions automatically.", options: ON_OFF, default: "On" },
      { key: "autoUpdatesChannel", label: "Update channel", help: "Stable releases only, or prereleases too.", options: pick("stable", "prerelease"), default: "Stable" },
      { key: "imageGeneration", label: "Image generation", help: "Let the agent create and edit images where available.", options: ON_OFF, default: "On" },
      { key: "imageGenerationWatermark", label: "\"Made with AI\" label", help: "Ask for a visible label on generated images.", options: ON_OFF, default: "Off" },
      { key: "keepAlive", label: "Keep the computer awake", help: "Stop the computer from sleeping during a session (On) or only while the agent is working (Busy).", options: pick("off", "on", "busy"), default: "Off" },
      { key: "respectGitignore", label: "Respect .gitignore", help: "Leave gitignored files out of @ file suggestions.", options: ON_OFF, default: "On" },
      { key: "logLevel", label: "Log level", help: "How much is written to the log.", options: pick("default", "none", "error", "warning", "info", "debug", "all"), default: "Default" },
    ]),
    ...group("Subagents", true, [
      { key: "subagents.maxConcurrency", label: "Subagents at once", help: "Most subagents running together.", options: nums([1, 2, 4, 8], ""), default: "Chosen by Copilot" },
      { key: "subagents.maxDepth", label: "Subagent depth", help: "How deep subagents may nest.", options: nums([1, 2, 3], ""), default: "Chosen by Copilot" },
      { key: "contextManagementTools", label: "Context tools", help: "Let the agent check how much context is left, read session history and start a fresh context.", options: ON_OFF, default: "Off" },
      { key: "subagents.contextManagementTools", label: "Context tools for subagents", help: "The same tools for subagents.", options: ON_OFF, default: "Off" },
      { key: "sessionManagementTools.enabled", label: "Talk to other sessions", help: "Let the agent list, start, message and close other local Copilot sessions.", options: ON_OFF, default: "Off" },
      { key: "sessionDirectoryTool", label: "Change working folder", help: "Let the agent move this session to another folder or worktree.", options: ON_OFF, default: "Off" },
      { key: "customAgents.defaultLocalOnly", label: "Local custom agents only", help: "Use only custom agents defined on this computer, not ones from your organization.", options: ON_OFF, default: "Off" },
      { key: "workflows.maxConcurrentRuns", label: "Workflows at once", help: "Most workflow runs at the same time. Workflows need experimental mode.", options: nums([1, 2, 4, 8, 16]), default: "4" },
      { key: "workflows.defaultLimits.maxConcurrentSubagents", label: "Agents per workflow at once", help: "Most agents one workflow runs at the same time, unless the workflow says otherwise.", options: nums([2, 4, 8, 16, 32]), default: "No limit" },
      { key: "workflows.defaultLimits.maxTotalSubagents", label: "Agents per workflow", help: "Most agents one workflow may create in total.", options: nums([10, 25, 50, 100, 250]), default: "No limit" },
      { key: "workflows.defaultLimits.timeoutSeconds", label: "Workflow time limit", help: "Longest active time for one workflow run.", options: [600, 1800, 3600, 7200, 14400].map((v) => ({ value: v, label: dur(v) })), default: "No limit" },
      { key: "worktreeBaseRef", label: "New worktrees start from", help: "The current checkout (Head) or the remote default branch.", options: pick(["head", "Head"], ["defaultBranch", "Default branch"]), default: "Chosen by Copilot" },
      { key: "bashEnv", label: "BASH_ENV support", help: "Load the file named by BASH_ENV in each bash command.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Environment", true, [
      { key: "COPILOT_AUTO_TIER", env: true, label: "Auto model profile", help: "What the Auto model favours: cost, balance or quality.", options: pick("efficiency", "balance", "intelligence"), default: "Balance" },
      { key: "COPILOT_BACKGROUND_COMPACTION_THRESHOLD", env: true, label: "Compact at", help: "How full the context gets before compaction starts.", options: ["0.5", "0.7", "0.8", "0.9"].map((v) => ({ value: v, label: `${Number(v) * 100}%` })), default: "Chosen by Copilot" },
      { key: "COPILOT_AUTO_UPDATE", env: true, label: "Allow updates", help: "Set to Off to stop downloads of new versions.", options: ENV_TRUE_FALSE, default: "On" },
      { key: "COPILOT_TELEMETRY_DISABLED", env: true, label: "Turn off sign-in telemetry", help: "Don't send authentication telemetry.", options: pick(["true", "On"]), default: "Off" },
      { key: "COPILOT_BUFFER_EXHAUSTION_THRESHOLD", env: true, label: "Pause to compact at", help: "How full the context gets before the conversation waits for compaction to finish.", options: ["0.85", "0.9", "0.95", "0.98"].map((v) => ({ value: v, label: `${Math.round(Number(v) * 100)}%` })), default: "95%" },
      { key: "COPILOT_DISABLE_LOGIN_SHELL_ENV", env: true, label: "Skip login shell environment", help: "Don't read your login shell's environment for the agent's commands.", options: ENV_ON, default: "Off" },
      { key: "COPILOT_OFFLINE", env: true, label: "Offline mode", help: "No network at all: no GitHub sign-in, web tools, telemetry or updates. Needs a local or custom model.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "COPILOT_MCP_TOOL_CACHE", env: true, label: "MCP tool cache", help: "Remember MCP servers' tool lists between runs.", options: ENV_TRUE_FALSE, default: "On" },
      { key: "COPILOT_PLUGIN_DIR_ONLY", env: true, label: "Only plugins passed in", help: "Turn off plugin discovery; load only plugins given with --plugin-dir.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Off" },
      { key: "COPILOT_TASK_WAIT_TIMEOUT_SECONDS", env: true, label: "Wait for background work", help: "In one-shot runs, how long to wait for background agents and commands before exiting.", options: [60, 300, 900, 3600].map((v) => ({ value: String(v), label: dur(v) })), default: "Chosen by Copilot" },
      { key: "USE_BUILTIN_RIPGREP", env: true, label: "Bundled ripgrep", help: "Search with the bundled ripgrep (On) or the one on your PATH (Off).", options: ENV_TRUE_FALSE, default: "On" },
      { key: "USE_TGREP", env: true, label: "Indexed search", help: "Always use indexed search, even in smaller repositories.", options: ENV_TRUE_FALSE.slice(0, 1), default: "Large repositories only" },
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
      { key: "sandbox.readBoundary", label: "Sandbox reads", help: "What sandboxed commands may read: the whole system, or only the workspace.", options: pick("system", "workspace"), default: "System" },
      { key: "autoAcceptWebSearch", label: "Auto-accept web search", help: "Search the web without asking.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Model", false, [
      { key: "maxMode", label: "Max mode", help: "Use the largest context and most capable settings (costs more).", options: ON_OFF, default: "Off" },
      { key: "exploreSubagentModel", label: "Explore agent model", help: "The explore helper uses its default model or the session's model.", options: pick("default", "inherit"), default: "Default" },
      { key: "steering", label: "Steer while working", help: "Let messages you send mid-turn steer the agent instead of waiting for the turn to end.", options: ON_OFF, default: "On" },
      { key: "rewind", label: "Rewind", help: "Track file changes so you can rewind the conversation and the code.", options: ON_OFF, default: "On" },
      { key: "channel", label: "Release channel", help: "Normal releases, or early lab builds.", options: pick(["prod", "Production"], ["lab", "Lab"]), default: "Production" },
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
      { key: "chat.enableSessionRecap", label: "Session recap", help: "Write a short recap when you come back after a few minutes away. Each recap is one billed model call.", options: ON_OFF, default: "Off" },
      { key: "chat.outputStyle", label: "Answer style", help: "How answers are written.", options: pick("concise", "explanatory"), default: "The agent's default" },
      { key: "chat.disableGranularTrust", label: "Simple approvals", help: "Remove the tiered trust choices from tool approvals, leaving yes or no.", options: ON_OFF, default: "Off" },
      { key: "chat.historyMode", label: "Prompt history", help: "Keep prompt history per session or shared across sessions.", options: pick("session", "global"), default: "Session" },
      { key: "telemetry.enabled", label: "Telemetry", help: "Send usage telemetry.", options: ON_OFF, default: "On" },
      { key: "app.disableAutoupdates", label: "Turn off auto-update", help: "Never update in the background.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Advanced", true, [
      { key: "acp.agentEngine", label: "Agent engine", help: "The agent harness Somnio's connection uses.", options: pick("v3", "v2", "v1"), default: "v3" },
      { key: "chat.workflowLaunch", label: "When to start workflows", help: "Only when asked, for large tasks, or for everything.", options: pick(["when-asked", "When asked"], ["large-tasks", "Large tasks"], ["delegate-all", "Everything"]), default: "When asked" },
      { key: "chat.agentEngine", label: "Chat agent engine", help: "The agent harness for kiro-cli chat.", options: pick(["v3", "V3"], ["v2", "V2"]), default: "V3" },
      { key: "chat.enableAutoAgentUpgrade", label: "Upgrade old agents", help: "Convert older agent files to the current format when a session starts.", options: ON_OFF, default: "On" },
      { key: "compaction.excludeMessages", label: "Messages kept when compacting", help: "Fewest recent message pairs kept word for word.", options: nums([1, 2, 4, 8]), default: "Chosen by Kiro" },
      { key: "compaction.excludeContextWindowPercent", label: "Context kept when compacting", help: "Smallest share of the context window kept word for word.", options: nums([2, 5, 10, 20], "%"), default: "Chosen by Kiro" },
      { key: "toolSearch.minPct", label: "Tool search starts at", help: "Turn tool search on once MCP tools take this share of the context.", options: nums([0, 5, 10, 20], "%"), default: "5%" },
      { key: "api.streamIdleSoftTimeout", label: "Stall warning after", help: "Seconds of silence before a stalled answer is flagged.", options: nums([30, 60, 120, 300], "s"), default: "60 s" },
      { key: "api.streamIdleHardTimeout", label: "Cancel stalled answer after", help: "Seconds of silence before a stalled request is cancelled.", options: [120, 300, 600, 1800].map((v) => ({ value: v, label: dur(v) })), default: "5 min" },
      { key: "mcp.initTimeout", label: "MCP startup timeout (interactive)", help: "How long MCP servers may take to start in interactive chats.", options: ms([5, 10, 30, 60]).map((o) => ({ ...o, value: Number(o.value) })), default: "5 s" },
      { key: "knowledge.maxFiles", label: "Knowledge base file limit", help: "Most files the knowledge base indexes.", options: nums([500, 1000, 5000, 10000], "files"), default: "Chosen by Kiro" },
      { key: "knowledge.indexType", label: "Knowledge index", help: "Fast keyword index or a slower, smarter semantic index.", options: pick("fast", "best"), default: "Fast" },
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
      { key: "GOOSE_PROVIDER", label: "Provider", help: "The model provider goose talks to.", options: pick(["anthropic", "Anthropic"], ["openai", "OpenAI"], ["google", "Google Gemini"], ["openrouter", "OpenRouter"], ["xai", "xAI"], ["ollama", "Ollama"], ["groq", "Groq"], ["claude-acp", "Claude Code (ACP)"], ["codex-acp", "Codex (ACP)"]), default: "Set during goose setup" },
      { key: "GOOSE_MAX_TOKENS", label: "Answer length limit", help: "Most tokens in one reply; longer replies are cut.", options: nums([4096, 8192, 16384, 32768, 65536], "tokens"), default: "Model default" },
      { key: "CLAUDE_THINKING_TYPE", label: "Claude thinking", help: "How Claude models reason: adaptively, always, or not at all.", options: pick("adaptive", "enabled", "disabled"), default: "Adaptive on newer Claude models" },
      { key: "GEMINI3_THINKING_LEVEL", label: "Gemini 3 thinking", help: "How much Gemini 3 models think.", options: pick("low", "high"), default: "Low" },
      { key: "GOOSE_CACHE_TTL", label: "Prompt cache lifetime", help: "How long Anthropic keeps the cached prompt. One hour survives breaks but costs more to write.", options: pick(["5m", "5 minutes"], ["1h", "1 hour"]), default: "5 minutes" },
    ]),
    ...group("Session", false, [
      { key: "GOOSE_MAX_TURNS", label: "Turns without you", help: "Most turns goose takes before checking in.", options: nums([10, 50, 100, 1000], "turns"), default: "1,000 turns" },
      { key: "GOOSE_AUTO_COMPACT_THRESHOLD", label: "Compact at", help: "How full the context gets before compaction.", options: [0.5, 0.6, 0.8, 0.9].map((v) => ({ value: v, label: `${v * 100}%` })), default: "80%" },
      { key: "GOOSE_DISABLE_SESSION_NAMING", label: "Turn off session names", help: "Skip the extra model call that names sessions.", options: ON_OFF, default: "Off" },
      { key: "SECURITY_PROMPT_ENABLED", label: "Prompt injection detection", help: "Look for injected instructions that try to make goose run harmful commands.", options: ON_OFF, default: "Off" },
      { key: "GOOSE_TELEMETRY_ENABLED", label: "Usage data", help: "Send anonymous usage data.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Advanced", true, [
      { key: "GOOSE_MAX_CONCURRENT_SUBAGENTS", label: "Subagents at once", help: "Most subagents per session.", options: nums([1, 2, 5, 10], ""), default: "Chosen by goose" },
      { key: "GOOSE_SUBAGENT_MAX_TURNS", label: "Subagent turns", help: "Turn budget for subagents.", options: nums([10, 25, 50, 100], "turns"), default: "Chosen by goose" },
      { key: "GOOSE_TOOL_CALL_CUTOFF", label: "Full tool calls kept", help: "Tool calls kept in full before older ones are summarised.", options: nums([5, 10, 20, 50], ""), default: "Chosen by goose" },
      { key: "GOOSE_TOOLSHIM", label: "Tool shim", help: "Help models without native tool calling use tools.", options: ON_OFF, default: "Off" },
      { key: "GOOSE_TOOLSHIM_BACKEND", label: "Tool shim engine", help: "What interprets text tool calls for the tool shim.", options: pick(["ollama", "Ollama"], ["local", "Local"], ["llama.cpp", "llama.cpp"]), default: "Ollama" },
      { key: "GOOSE_AUTO_COMPACT_TOKEN_LIMIT", label: "Compact after", help: "Also compact once the conversation reaches this many tokens, whichever comes first.", options: nums([100000, 150000, 225000, 400000, 800000], "tokens"), default: "225,000 tokens" },
      { key: "GOOSE_STANDALONE_COMPACTION", label: "Separate compaction request", help: "Summarise in a separate request instead of inside the conversation (can't reuse the prompt cache).", options: ON_OFF, default: "Off" },
      { key: "GOOSE_CONTEXT_LIMIT", label: "Context window", help: "Context size to assume for the main model.", options: nums([32000, 128000, 200000, 400000, 1000000], "tokens"), default: "Known per model" },
      { key: "GOOSE_INPUT_LIMIT", label: "Ollama context size", help: "Context size requested from Ollama models.", options: nums([4096, 8192, 32768, 131072], "tokens"), default: "Ollama's default" },
      { key: "GOOSE_MAX_TOOL_RESPONSE_SIZE", label: "Tool output kept inline", help: "Characters of one tool result kept in the conversation; longer results go to a file.", options: nums([50000, 100000, 200000, 400000], "chars"), default: "200,000 chars" },
      { key: "SECURITY_PROMPT_THRESHOLD", label: "Injection detection sensitivity", help: "Lower is stricter.", options: [0.5, 0.7, 0.8, 0.9].map((v) => ({ value: v, label: String(v) })), default: "0.8" },
    ]),
  ],
};

// ---------------------------------------------------------------------------------------------
// Antigravity CLI: ~/.gemini/antigravity-cli/settings.json (antigravity.google/docs/cli/settings).

const ANTIGRAVITY: VendorSettingsSpec = {
  vendor: "antigravity",
  file: "settings.json",
  format: "json",
  settings: [
    ...group("Model", false, [
      { key: "model", label: "Default model", help: "The model new sessions use.", options: [], source: "models", default: "Chosen by Antigravity" },
    ]),
    ...group("Permissions", false, [
      { key: "agentMode", label: "Agent mode", help: "Auto lets the agent decide when to plan; Plan only plans until you approve; Accept edits applies file edits without asking.", options: pick(["auto", "Auto"], ["", "Default"], ["accept-edits", "Accept edits"], ["plan", "Plan"]), default: "Auto" },
      { key: "toolPermission", label: "Tool permission", help: "When tools run without asking: never, inside the sandbox, only strictly safe ones, or always.", options: pick(["request-review", "Ask"], ["proceed-in-sandbox", "Proceed in sandbox"], ["strict", "Strict"], ["always-proceed", "Always proceed"]), default: "Ask" },
      { key: "artifactReviewPolicy", label: "Plan and artifact review", help: "Whether plans and other artifacts wait for your review.", options: pick(["asks-for-review", "Ask"], ["agent-decides", "Agent decides"], ["always-proceed", "Always proceed"]), default: "Ask" },
      { key: "enableTerminalSandbox", label: "Terminal sandbox", help: "Run terminal commands in a sandbox.", options: ON_OFF, default: "Chosen by Antigravity" },
      { key: "allowNonWorkspaceAccess", label: "Files outside the folder", help: "Let the agent read and write outside the workspace.", options: ON_OFF, default: "Off" },
    ]),
    ...group("Sessions", false, [
      { key: "queuedMessages", label: "Messages sent while busy", help: "Queue them for the next turn, or send them at once.", options: pick(["queue", "Queue"], ["send-immediately", "Send at once"]), default: "Queue" },
      { key: "notifications", label: "Notifications", help: "Notify when a turn needs you or ends.", options: ON_OFF, default: "Off" },
      { key: "verbosity", label: "Verbosity", help: "How much the agent writes as it works.", options: pick("high", "medium", "low"), default: "Medium" },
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
  antigravity: ANTIGRAVITY,
};

const CLI_ALIASES: Record<string, string> = { "cursor-agent": "cursor", "kiro-cli": "kiro", agy: "antigravity" };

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

/**
 * What the mode "auto" means for each vendor whose CLI has no mode of that name: the modes it advertises
 * that auto-approve routine actions under the CLI's own rules and still ask for risky ones, best first.
 * Compared ignoring case and punctuation against a mode's id and name. A vendor missing here (or none of
 * whose modes match) has no equivalent, and "auto" leaves its own configuration alone.
 */
export const AUTO_MODE_EQUIVALENTS: Record<string, string[]> = {
  gemini: ["autoEdit"],
  qwen: ["auto", "auto-edit"],
  grok: ["auto"],
  kimi: ["auto"],
  copilot: ["assisted"],
  cursor: ["auto-review"],
  goose: ["smart_approve"],
  antigravity: ["accept-edits"],
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The advertised mode "auto" stands for in this vendor's CLI, if it has one. */
export function resolveAutoMode(p: { id?: string; driver: string; command: string }, modes: { id: string; label?: string }[]): { id: string; label?: string } | undefined {
  if (modes.some((m) => m.id === "auto")) return modes.find((m) => m.id === "auto");
  const key = vendorSettingsKey(p) ?? p.id;
  for (const want of (key && AUTO_MODE_EQUIVALENTS[key]) || []) {
    const hit = modes.find((m) => norm(m.id) === norm(want) || (m.label && norm(m.label) === norm(want)));
    if (hit) return hit;
  }
  return undefined;
}
