import type { HarnessEntry } from "@somnio/protocol";

/**
 * What a vendor CLI's JSON settings files can hold, as suggestions for the form editor: the keys an
 * object knows, the value a new key starts with, and the values a string usually takes. Nothing here
 * limits what a file may contain; any key or value can still be typed, and unknown keys are kept.
 */
export interface Shape {
  /** Value a newly added key or item starts with. */
  d?: unknown;
  /** Known keys of an object. */
  k?: Record<string, Shape>;
  /** Shape of every value of an object whose keys are names (servers, env vars, hook events). */
  any?: Shape;
  /** Shape of every array item. */
  items?: Shape;
  /** Usual values of a string. */
  e?: string[];
}

const str = (e?: string[]): Shape => ({ d: "", ...(e ? { e } : {}) });
const bool = (d = true): Shape => ({ d });
const num = (d: number): Shape => ({ d });
const list = (items: Shape = str()): Shape => ({ d: [], items });
const obj = (k: Record<string, Shape>, d: unknown = {}): Shape => ({ d, k });
const map = (any: Shape = str()): Shape => ({ d: {}, any });

const envMap = map(str());

/** An MCP server entry as most CLIs write it (stdio command or a remote URL). */
const mcpServer: Shape = {
  d: { command: "", args: [] },
  k: {
    type: str(["stdio", "http", "sse"]),
    command: str(),
    args: list(),
    env: envMap,
    cwd: str(),
    url: str(),
    headers: envMap,
    timeout: num(60000),
    disabled: bool(),
    tools: list(),
  },
};
const mcpFile: Shape = obj({ mcpServers: map(mcpServer) });

// ---------------------------------------------------------------- Claude Code

const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "Setup",
  "UserPromptSubmit",
  "UserPromptExpansion",
  "PreToolUse",
  "PermissionRequest",
  "PermissionDenied",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "TaskCreated",
  "TaskCompleted",
  "Stop",
  "StopFailure",
  "InstructionsLoaded",
  "ConfigChange",
  "CwdChanged",
  "FileChanged",
  "WorktreeCreate",
  "WorktreeRemove",
  "PreCompact",
  "PostCompact",
  "PreModelSwitch",
  "PostModelSwitch",
  "Elicitation",
  "ElicitationResult",
  "SessionEnd",
];
const claudeHandler: Shape = {
  d: { type: "command", command: "" },
  k: {
    type: str(["command", "http", "mcp_tool", "prompt", "agent"]),
    command: str(),
    args: list(),
    if: str(),
    timeout: num(60),
    statusMessage: str(),
    async: bool(),
    shell: str(["bash", "powershell"]),
    onFailure: str(["continue", "block"]),
    url: str(),
    headers: envMap,
    allowedEnvVars: list(),
    server: str(),
    tool: str(),
    input: map(),
    prompt: str(),
    model: str(),
  },
};
const hookGroups = (handler: Shape, extra: Record<string, Shape> = {}): Shape => list({ d: { matcher: "", hooks: [] }, k: { matcher: str(), hooks: list(handler), ...extra } });
const CLAUDE_MODES = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"];

const claudeSettings: Shape = obj({
  $schema: str(["https://json.schemastore.org/claude-code-settings.json"]),
  model: str(["default", "opus", "sonnet", "haiku", "opusplan"]),
  fallbackModel: str(),
  effortLevel: str(["low", "medium", "high", "xhigh", "max"]),
  alwaysThinkingEnabled: bool(),
  fastMode: bool(),
  permissions: obj({
    defaultMode: str(CLAUDE_MODES),
    allow: list(),
    ask: list(),
    deny: list(),
    additionalDirectories: list(),
    disableBypassPermissionsMode: str(["disable"]),
    blockReadsOutsideWorkingDirectories: bool(),
    blockWritesOutsideWorkingDirectories: bool(),
    denyInsteadOfPrompting: bool(),
  }),
  env: envMap,
  hooks: { d: {}, k: Object.fromEntries(CLAUDE_HOOK_EVENTS.map((e) => [e, hookGroups(claudeHandler)])), any: hookGroups(claudeHandler) },
  disableAllHooks: bool(),
  statusLine: obj({ type: str(["command"]), command: str(), padding: num(0) }, { type: "command", command: "" }),
  outputStyle: str(["default", "Explanatory", "Learning"]),
  enableAllProjectMcpServers: bool(),
  enabledMcpjsonServers: list(),
  disabledMcpjsonServers: list(),
  enabledPlugins: map(bool()),
  extraKnownMarketplaces: map({ d: { source: { source: "github", repo: "" } } }),
  apiKeyHelper: str(),
  awsAuthRefresh: str(),
  otelHeadersHelper: str(),
  forceLoginMethod: str(["claudeai", "console"]),
  sandbox: obj({ enabled: bool(), autoAllowBashIfSandboxed: bool(), excludedCommands: list(), network: obj({ allowedDomains: list(), allowLocalBinding: bool() }) }, { enabled: true }),
  attribution: obj({ commit: str(), pr: str() }),
  includeCoAuthoredBy: bool(),
  includeGitInstructions: bool(),
  cleanupPeriodDays: num(30),
  autoCompactEnabled: bool(),
  autoMemoryEnabled: bool(),
  autoUpdatesChannel: str(["latest", "stable"]),
  respectGitignore: bool(),
  plansDirectory: str(),
  language: str(),
  theme: str(["dark", "light", "dark-daltonized", "light-daltonized", "dark-ansi", "light-ansi"]),
  editorMode: str(["normal", "vim"]),
  verbose: bool(),
  spinnerTipsEnabled: bool(),
  spinnerVerbs: obj({ mode: str(["append", "replace"]), verbs: list() }),
  defaultShell: str(["bash", "powershell"]),
  worktree: obj({ symlinkDirectories: list(), sparsePaths: list() }),
});

/** ~/.claude.json: CLI state, of which the user-scope MCP servers and per-project servers are editable. */
const claudeState: Shape = obj({ mcpServers: map(mcpServer), projects: map(obj({ mcpServers: map(mcpServer), allowedTools: list() })) });

// ---------------------------------------------------------------- Gemini CLI (Qwen Code shares most of it)

const GEMINI_HOOK_EVENTS = ["BeforeTool", "AfterTool", "BeforeAgent", "AfterAgent", "Notification", "SessionStart", "SessionEnd", "PreCompress", "BeforeModel", "AfterModel", "BeforeToolSelection"];
const geminiHandler: Shape = { d: { type: "command", command: "" }, k: { type: str(["command"]), name: str(), command: str(), timeout: num(60000), description: str() } };
const geminiServer: Shape = {
  d: { command: "", args: [] },
  k: { command: str(), args: list(), env: envMap, cwd: str(), url: str(), httpUrl: str(), headers: envMap, timeout: num(600000), trust: bool(), description: str(), includeTools: list(), excludeTools: list() },
};
const geminiSettings: Shape = obj({
  general: obj({ defaultApprovalMode: str(["default", "auto_edit", "plan", "yolo"]), preferredEditor: str(), vimMode: bool(), enableAutoUpdate: bool(), enableNotifications: bool(), checkpointing: obj({ enabled: bool() }), sessionRetention: obj({ enabled: bool(), maxAge: str(["30d"]), maxCount: num(100) }) }),
  model: obj({ name: str(), maxSessionTurns: num(-1), compressionThreshold: num(0.5), disableLoopDetection: bool(), summarizeToolOutput: map() }),
  modelConfigs: obj({ aliases: map(), customAliases: map(), overrides: list() }),
  ui: obj({ theme: str(), hideBanner: bool(), hideTips: bool(), hideFooter: bool(), showLineNumbers: bool(), showCitations: bool(), showModelInfoInChat: bool(), inlineThinkingMode: str(["off", "full"]), customWittyPhrases: list(), footer: obj({ hideCWD: bool(), hideSandboxStatus: bool(), hideModelInfo: bool(), hideContextPercentage: bool() }), accessibility: obj({ screenReader: bool() }) }),
  context: obj({ fileName: list(), includeDirectories: list(), loadMemoryFromIncludeDirectories: bool(), discoveryMaxDirs: num(200), fileFiltering: obj({ respectGitIgnore: bool(), respectGeminiIgnore: bool(), enableRecursiveFileSearch: bool(), enableFuzzySearch: bool(), customIgnoreFilePaths: list() }) }),
  tools: obj({ sandbox: str(["docker", "podman", "sandbox-exec"]), core: list(), allowed: list(), exclude: list(), confirmationRequired: list(), discoveryCommand: str(), callCommand: str(), useRipgrep: bool(), shell: obj({ enableInteractiveShell: bool(), showColor: bool(), inactivityTimeout: num(300) }) }),
  mcp: obj({ serverCommand: str(), allowed: list(), excluded: list() }),
  mcpServers: map(geminiServer),
  security: obj({ disableYoloMode: bool(), disableAlwaysAllow: bool(), enablePermanentToolApproval: bool(), folderTrust: obj({ enabled: bool() }), auth: obj({ selectedType: str(["oauth-personal", "gemini-api-key", "vertex-ai", "compute-default-credentials"]), useExternal: bool() }), environmentVariableRedaction: obj({ enabled: bool(), allowed: list(), blocked: list() }) }),
  skills: obj({ enabled: list(), disabled: list() }),
  hooksConfig: obj({ enabled: bool(), disabled: list(), notifications: bool() }),
  hooks: { d: {}, k: Object.fromEntries(GEMINI_HOOK_EVENTS.map((e) => [e, hookGroups(geminiHandler, { sequential: bool() })])), any: hookGroups(geminiHandler) },
  agents: obj({ overrides: map() }),
  experimental: obj({ enableAgents: bool(), worktrees: bool(), autoMemory: bool(), taskTracker: bool() }),
  privacy: obj({ usageStatisticsEnabled: bool() }),
  telemetry: obj({ enabled: bool(), target: str(["local", "gcp"]), otlpEndpoint: str(), otlpProtocol: str(["grpc", "http"]), logPrompts: bool(), outfile: str() }),
  advanced: obj({ excludedEnvVars: list(), autoConfigureMemory: bool(), dnsResolutionOrder: str(["ipv4first", "verbatim"]), bugCommand: map() }),
  ide: obj({ enabled: bool() }),
  policyPaths: list(),
  useWriteTodos: bool(),
});

// ---------------------------------------------------------------- OpenCode

const OC_PERMISSION = str(["ask", "allow", "deny"]);
const opencodeSettings: Shape = obj({
  $schema: str(["https://opencode.ai/config.json"]),
  model: str(),
  small_model: str(),
  default_agent: str(),
  theme: str(),
  autoupdate: bool(),
  share: str(["manual", "auto", "disabled"]),
  instructions: list(),
  enabled_providers: list(),
  disabled_providers: list(),
  provider: map(obj({ options: obj({ apiKey: str(), baseURL: str() }), models: map() })),
  mcp: map({ d: { type: "local", command: [], enabled: true }, k: { type: str(["local", "remote"]), command: list(), environment: envMap, url: str(), headers: envMap, enabled: bool(), timeout: num(5000) } }),
  permission: obj({ edit: OC_PERMISSION, bash: { d: "ask", e: ["ask", "allow", "deny"], any: OC_PERMISSION }, webfetch: OC_PERMISSION, external_directory: OC_PERMISSION, doom_loop: OC_PERMISSION }),
  agent: map(obj({ model: str(), prompt: str(), description: str(), mode: str(["primary", "subagent", "all"]), temperature: num(0), tools: map(bool()), permission: map(OC_PERMISSION) })),
  command: map(obj({ template: str(), description: str(), agent: str(), model: str() })),
  tools: map(bool()),
  formatter: map(),
  lsp: map(),
  watcher: obj({ ignore: list() }),
  keybinds: map(),
});

// ---------------------------------------------------------------- Others

const cursorCli: Shape = obj({ permissions: obj({ allow: list(), deny: list() }), editor: obj({ vimMode: bool() }), model: map() });
const copilotSettings: Shape = obj({ model: str(), theme: str(), trusted_folders: list(), allowed_urls: list(), denied_urls: list() });
const kiroCli: Shape = obj({ "chat.defaultModel": str(), "chat.defaultAgent": str(), "chat.enableThinking": bool(), "telemetry.enabled": bool() });
const kiroAgent: Shape = obj({ name: str(), description: str(), prompt: str(), model: str(), tools: list(), allowedTools: list(), toolsSettings: map(), resources: list(), mcpServers: map(mcpServer), hooks: map(list({ d: { command: "" }, k: { command: str(), matcher: str() } })), includeMcpJson: bool() });

/** The shape for a JSON harness file, from the agent it belongs to, its kind and its name. */
export function shapeFor(entry: Pick<HarnessEntry, "kind" | "name" | "path">, agentId: string): Shape | undefined {
  const file = entry.path.split(/[\\/]/).pop() ?? "";
  if (entry.kind === "mcp") return file === ".claude.json" ? claudeState : mcpFile;
  if (entry.kind === "agent" && agentId.startsWith("kiro")) return kiroAgent;
  if (entry.kind !== "settings") return undefined;
  switch (agentId) {
    case "claude":
      return claudeSettings;
    case "gemini":
    case "qwen":
      return geminiSettings;
    case "opencode":
    case "openrouter":
      return opencodeSettings;
    case "cursor":
    case "cursor-agent":
      return cursorCli;
    case "copilot":
      return copilotSettings;
    case "kiro":
    case "kiro-cli":
      return kiroCli;
    default:
      return undefined;
  }
}
