# Somnio

One app for every coding agent CLI. Somnio starts, resumes and drives sessions of Claude Code, Codex,
Gemini CLI, OpenCode, Grok Build, GitHub Copilot, Qwen Code, Cursor Agent, Kimi Code, Kiro, goose, and any other
agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com). It also reads the
sessions you started elsewhere (terminal, vendor desktop apps, IDE extensions) and shows them side by
side, with subagents nested under the session that spawned them.

Somnio adds no permission layer of its own. Every agent runs with exactly the permission modes, models,
flags and environment its own CLI accepts, and all of them can be changed while a session runs.

## Run it

Needs Node 22.16 or later in the 22.x line, Node 24.x, or Node 26 and later. The desktop app runs on Windows 10+, macOS 13+ and current Linux.

```bash
npm install
npm run desktop          # build everything and open the Electron app
# or
npm run build && npm start   # serve the UI at http://127.0.0.1:4317 in your browser
npm run dev              # hot-reload server + UI at http://localhost:5317
npm run package          # installers for this OS into apps/desktop/release
```

Somnio drives the CLIs you already have installed and signed in to. Data (settings, agent profiles,
Somnio sessions) lives in `~/.somnio` (override with `SOMNIO_HOME`).

## Releases and updates

Releases are cut by hand, one OS at a time, from the tag of a reviewed commit on `main`, with a
GitHub token (`GH_TOKEN`, or a signed-in `gh`):

```bash
git tag v<version> && git push origin v<version>   # after bumping apps/desktop/package.json
git checkout v<version> && npm ci
npm run release               # on Windows, macOS and Linux in turn: build, verify, upload to the draft
npm run release -- --finalize # check every OS's installers and manifests, then publish
```

Builds never publish on their own: each run builds that OS's installers (Windows
`Somnio-Setup-<version>.exe`, macOS dmg/zip for Apple silicon and Intel, Linux AppImage/deb),
checks them with `verify-package.mjs`, and only then uploads them to a draft pinned to the tag's
commit. `--finalize --allow-missing=mac` publishes without an OS (it then gets no update). The
`release` workflow does the same on a tag, but is disabled to save Actions minutes.

Installed apps check that release feed in the background, download a newer build and install it on
quit; a restart icon appears in the sidebar once it is ready. The repository is private, so the app
authenticates with `SOMNIO_UPDATE_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, else the GitHub CLI's
`gh auth token`; with none it reads the feed anonymously, which works once releases are public.
`SOMNIO_DISABLE_AUTO_UPDATE=1` turns updates off. Windows and the Linux AppImage update themselves;
the .deb is left to the package manager, and macOS updates only once builds carry a Developer ID.

Signing is off until these are set, as environment variables for `npm run release` or as secrets
in the workflow's `release` environment (restricted to `v*` tags), and then needs no other change: `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` (Windows .pfx, path or base64; a signed build
also makes the updater check the publisher), `MAC_CSC_LINK` + `MAC_CSC_KEY_PASSWORD` (Developer ID
.p12; locally `CSC_LINK` + `CSC_KEY_PASSWORD`), and for notarization `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`.
Unsigned macOS builds are signed ad hoc, so Gatekeeper asks before the first launch.

Before re-enabling the workflow for publishing, protect it in the repository settings: a tag ruleset
on `v*` that lets only the owner create, update or delete release tags, and the `release`
environment restricted to `v*` tags before any signing secret is added to it.

## How it talks to each agent

| Driver | Used for | Transport |
|---|---|---|
| `claude` | Claude Code | `@anthropic-ai/claude-agent-sdk` on top of your own `claude` binary (falls back to the SDK's bundled one): live permission mode, model and effort switching, interrupts, slash commands, AskUserQuestion, plan approval, subagent streams |
| `codex` | Codex | `codex app-server` JSON-RPC: thread start/resume/fork, live model list, approval policy and sandbox per turn, command/patch/permission approvals, user-input requests, steering, subagent threads |
| `acp` | everything else | Agent Client Protocol over stdio: modes, models and config options as the agent reports them, permission requests, file system and terminal capabilities, session load/resume |

Add any agent from **Settings → +**: pick one from the live ACP registry or type a command. Each
profile has its own command, arguments, environment variables, default model / mode / effort and
history location. Model and mode pickers always accept free text, so anything the CLI accepts works.

## Sessions

Every session carries an **origin** and a **kind**:

- origin: `somnio`, `cli`, `desktop`, `ide`, `sdk`, `cloud` — read from Claude Code's `entrypoint`
  field and Codex's `source` / `originator` in their on-disk transcripts.
- kind: `top` or `subagent`, with `parentId` linking a subagent to its parent. Claude subagents
  come from `subagents/agent-*.jsonl` and `parent_tool_use_id` in live streams; Codex subagents from
  `source.subagent` on disk and `parentThreadId` live.

History is imported from Claude Code, Codex, Gemini CLI, OpenCode, Qwen Code (whose `session_source`
record sets the origin), Kimi Code and Grok Build. Qwen and Kimi subagents nest under the agent that launched them.

Any history session can be opened read-only and resumed (or forked) into a live Somnio session.

## Layout

```
packages/protocol   shared types for the WebSocket RPC
packages/server     Node server: drivers, history readers, session manager, HTTP + WebSocket
apps/web            React UI
apps/desktop        Electron shell (starts the server in-process, loads the UI)
```

Architecture borrows from [t3code](https://github.com/pingdotgg/t3code) (MIT): a local server that owns
agent processes and a thin UI that renders a normalised event stream.

## Keyboard

`Enter` send · `Shift+Enter` newline · `Shift+Tab` cycle permission mode · `Esc` stop · `/` slash commands ·
`1`–`9` answer a permission prompt · `Ctrl/Cmd+N` new session · `Ctrl/Cmd+\` sidebar · `Ctrl/Cmd+,` settings

## License

MIT
