# Somnio

One desktop app for every coding agent CLI. Somnio starts, resumes and drives sessions of Claude Code, Codex,
Gemini CLI, OpenCode, OpenRouter, Grok Build, GitHub Copilot, Qwen Code, Cursor Agent, Kimi Code, Kiro, goose, and
any other agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com). It runs them side by side,
lets them start and message each other across vendors, and reads the sessions you started elsewhere (terminal,
vendor desktop apps, IDE extensions, SDK, cloud).

Somnio adds no permission layer of its own. Every agent runs with exactly the permission modes, models, flags and
environment its own CLI accepts, and all of them can be changed while a session runs.

[**Download the latest release**](https://github.com/arthurmoraesfernandes-afk/somnio/releases/latest) for Windows,
macOS (Apple silicon and Intel) or Linux (AppImage, deb). Windows and AppImage installs update themselves.

![A Claude Code session with a Gemini CLI session nested under it, and a council of three vendors judging a decision](docs/screenshots/council.webp)

<sub>Every screenshot on this page is the real app (v0.1.5), captured from the Electron build with live Claude Code,
Gemini CLI and OpenCode sessions in a demo workspace.</sub>

## Features

### Every agent, one window

- **Twelve agents built in**, plus any ACP agent from the live registry or a command you type. All vendors are
  treated the same: no allowlists, no extra prompts, no vendor singled out.
- **Each CLI's own controls**: model, effort, permission mode, config options, environment variables, slash
  commands, plan approval, questions and permission prompts. Pickers accept free text, so anything the CLI accepts works.
- **Model picker grouped by vendor**, with real logos, plan vs. API labels and optional list prices (input/output per
  million tokens, or per image/second for media).
- **History from every CLI**: Claude Code (and the Claude desktop app), Codex, Gemini CLI, OpenCode, Grok Build,
  GitHub Copilot, Qwen Code, Cursor Agent, Kimi Code, Kiro and goose sessions show up with their origin (desktop, CLI, IDE, SDK, cloud, Somnio). Open any of them read-only, and resume or fork top-level sessions live where the CLI supports it. Scans
  stay bounded and cached for machines with tens of thousands of session files.
- **Somnio profiles**: each built-in CLI runs from its own home under Somnio's data folder (or your usual home, if you prefer), with in-app sign-in and
  "Import your settings" to bring over plugins, skills, MCP servers and memory from your usual setup.

| | |
|---|---|
| ![Model picker grouped by vendor, with prices](docs/screenshots/model-picker.webp) | ![A Claude Code permission prompt answered from the app](docs/screenshots/permission.webp) |

### Sessions that work together

- **Nested sessions across vendors**: any session can start another agent's session under it (a Gemini CLI session
  under a Claude Code one, Codex under OpenCode, ...) and message it, through Somnio's MCP server injected into every
  session. Children report back when their turn ends.
- **Teams**: turn on Team in the effort menu when starting a session and it leads a Team, Somnio's take on a Claude
  project. The lead routes your requests and gives each piece of work its own thread, which can use any agent,
  model and effort and can run locally or in the cloud. Threads report back to the lead. The Team pane holds the
  shared context (instructions, folders), thread defaults, environment variables and repositories, the threads
  grouped by state, Team memory every thread reads, output files, and the Team's own prompts (in place of
  Harness's). Several Teams can work in one repository at once, each with its own lead, threads, memory, prompts
  and settings; the Team pane's name switches between them or starts a new one there.
- **Cloud sessions for every agent**: Claude Code and Codex run on their own clouds; every other agent (Gemini,
  OpenCode, OpenRouter, Grok, Copilot, Qwen, Cursor, Kimi, Kiro, goose, any ACP agent) runs inside a Claude Code
  cloud container through a relay hook, with no Claude model turn. See [docs/cloud-relay.md](docs/cloud-relay.md).
- **Subagents pane**: Claude Code and Codex subagents, background tasks and nested sessions with model, time, tool
  count and context use, one click from the composer.
- **Native reviewers**: seventeen reviewer kinds (correctness, tests, security, regressions, UI, accessibility, ...)
  that review a session's changes with another model, by default from another vendor, before it calls the work ready.
  An agent's `ready` tool runs them as subagents of its session (any agent and model it names) and returns the verdict.
- **Council**: strong models from three or more vendors (picked for you, or your own lineup) give
  independent opinions, peer-review them and get a chaired verdict that quotes the dissent; with fewer vendors, one
  or two judges score the work instead. It can judge plans, break review deadlocks
  and review releases on its own.
- **Swarm**: cheap workers from several vendors fan out over a task (research, deep research, sweep, map) and a
  larger model digests their results.

| | |
|---|---|
| ![A Gemini CLI session nested under a Claude Code session](docs/screenshots/nested.webp) | ![Subagents pane](docs/screenshots/subagents.webp) |
| ![Native reviewers](docs/screenshots/reviewers.webp) | ![Swarm results](docs/screenshots/swarm.webp) |

### Made for real work

- **Artifacts** from any vendor: agents publish HTML, React, Markdown, SVG, Mermaid and Vega pages with
  `artifact_publish`; they are versioned, sandboxed and hosted locally. Charts and diagrams also render inline in the
  transcript.
- **Built-in browser** pane that every session can drive through `browser_*` tools.
- **Library**: one set of MCP servers, skills and plugins (with marketplaces and the MCP registry) shared by every
  agent, injected into each session at launch.
- **Media**: image, video and speech generation from OpenRouter, Gemini, OpenAI and Codex models in one gallery.
- **Passive Memory**: distils what you work on into a local store and gives relevant notes back to every agent, on a
  weekly budget you set. Off by default.
- **Harness editor**: Somnio's own system prompt, built from editable sections per vendor, plus each CLI's files
  (CLAUDE.md, AGENTS.md, GEMINI.md, settings, skills, commands, agents) in one place. New sessions can use
  each CLI's native prompt instead (Settings).
- **Desktop niceties**: git Changes pane with PR and CI status, integrated terminal, worktree sessions, split view
  and side chats, scheduled tasks, voice dictation, quick-entry hotkey and tray, OS notifications, Open in your editor,
  Markdown export, and a New page with your recent folders and a few headlines.

| | |
|---|---|
| ![Artifacts view](docs/screenshots/artifacts.webp) | ![A Vega-Lite chart rendered inline](docs/screenshots/chart.webp) |
| ![Library of skills shared by every agent](docs/screenshots/library.webp) | ![Media gallery](docs/screenshots/art.webp) |
| ![Harness editor with Somnio's system prompt sections](docs/screenshots/harness.webp) | ![New page](docs/screenshots/new.webp) |

## Install

Download the installer for your OS from [Releases](https://github.com/arthurmoraesfernandes-afk/somnio/releases/latest):
`Somnio-Setup-<version>.exe` (Windows 10+), `.dmg` / `.zip` (macOS 13+, `arm64` or `x64`), `.AppImage` or `.deb` (Linux).
Builds are not code-signed yet: Windows SmartScreen and macOS Gatekeeper ask before the first launch.

Somnio drives the CLIs you already have installed; sign in to each one from the app or from its own CLI. Settings,
agent homes and Somnio sessions live in `~/.somnio` (override with `SOMNIO_HOME`).

### From source

Needs Node 22.16 or later in the 22.x line, Node 24.x, or Node 26 and later.

```bash
npm install
npm run desktop          # build everything and open the Electron app
# or
npm run build && npm start   # serve the UI at http://127.0.0.1:4317 in your browser
npm run dev              # hot-reload server + UI at http://localhost:5317
npm run package          # installers for this OS into apps/desktop/release
npm run check            # typecheck, tests and every build (what CI runs on Windows, macOS and Linux)
```

## How it talks to each agent

| Driver | Used for | Transport |
|---|---|---|
| `claude` | Claude Code | `@anthropic-ai/claude-agent-sdk` on top of your own `claude` binary (falls back to the SDK's bundled one): live permission mode, model and effort switching, interrupts, slash commands, AskUserQuestion, plan approval, subagent streams |
| `codex` | Codex | `codex app-server` JSON-RPC: thread start/resume/fork, live model list, approval policy and sandbox per turn, command/patch/permission approvals, user-input requests, steering, subagent threads |
| `acp` | everything else | Agent Client Protocol over stdio: modes, models and config options as the agent reports them, permission requests, file system and terminal capabilities, session load/resume |

Add any agent from **Settings → +**: pick one from the live ACP registry or type a command. Each profile has its own
command, arguments, environment variables, default model / mode / effort and history location.

## Sessions

Every session carries an **origin** and a **kind**:

- origin: `somnio`, `cli`, `desktop`, `ide`, `sdk`, `cloud` — read from Claude Code's `entrypoint` field, Codex's
  `source` / `originator`, Qwen's `session_source` and the Claude desktop app's session index.
- kind: `top` or `subagent`, with `parentId` linking a subagent to its parent (Claude `subagents/agent-*.jsonl` and
  `parent_tool_use_id`, Codex `source.subagent` and `parentThreadId`, Qwen and Kimi agent records). Nested sessions
  started by another session carry `nestedUnder` and show as a tree under it, whatever the vendors.

## Releases and updates

Releases are published from a `v<version>` tag on a reviewed commit of `main`: the `release` workflow builds every
OS's installers, checks them with `verify-package.mjs` and publishes them with their update manifests. Merging a
version bump (`apps/desktop/package.json`) into `main` is enough: the `tag` workflow tags that commit and starts the
release. They can also
be cut by hand instead (with the workflow disabled, since both publish to the same tag), one OS at a time, with a GitHub
token (`GH_TOKEN`, or a signed-in `gh`):

```bash
git tag v<version> && git push origin v<version>   # after bumping the versions (see apps/desktop/package.json)
git checkout v<version> && npm ci
npm run release               # on Windows, macOS and Linux in turn: build, verify, upload to the draft
npm run release -- --finalize # check every OS's installers and manifests, then publish
```

Installed apps check the release feed in the background, download a newer build and install it on quit; a restart
icon appears in the sidebar once it is ready. `SOMNIO_DISABLE_AUTO_UPDATE=1` turns updates off. Windows and the Linux
AppImage update themselves; the .deb is left to the package manager, and macOS updates only once builds carry a
Developer ID.

Signing is off until these are set, as environment variables for `npm run release` or as secrets in the workflow's
`release` environment (restricted to `v*` tags): `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` (Windows .pfx, path or
base64), `MAC_CSC_LINK` + `MAC_CSC_KEY_PASSWORD` (Developer ID .p12; locally `CSC_LINK` + `CSC_KEY_PASSWORD`), and for
notarization `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. Unsigned macOS builds are signed ad hoc.

## Layout

```
packages/protocol   shared types for the WebSocket RPC
packages/server     Node server: drivers, history readers, session manager, MCP tools, HTTP + WebSocket
apps/web            React UI
apps/desktop        Electron shell (starts the server in-process, loads the UI)
```

Architecture borrows from [t3code](https://github.com/pingdotgg/t3code) (MIT): a local server that owns agent
processes and a thin UI that renders a normalised event stream.

## Keyboard

`Enter` send · `↑`/`↓` earlier prompts · `Shift+Tab` cycle permission mode · `Esc` stop · `/` slash commands ·
`1`–`9` answer a permission prompt · `Ctrl/Cmd+N` new session · `Ctrl/Cmd+K` search sessions · `Ctrl/Cmd+F` find in
transcript · `Alt+↑`/`↓` previous / next session · `Ctrl/Cmd+Click` open beside · `Ctrl/Cmd+\` sidebar ·
`Ctrl/Cmd+,` settings · `` Ctrl+` `` terminal · `Ctrl/Cmd+Shift+B` browser · `Ctrl/Cmd+Shift+Space` quick entry ·
`Ctrl/Cmd+/` all shortcuts

## License

MIT
