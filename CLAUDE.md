# Somnio

One desktop app for every coding agent CLI (Claude, Codex, Gemini, OpenCode, Grok, Copilot, Qwen, Cursor, Kiro, Goose, any ACP agent).

## Layout
- `packages/protocol` — shared types and the RPC method/event contract. Change it first when adding a feature.
- `packages/server` — Node server: WebSocket JSON-RPC, session manager, drivers (`src/drivers/claude.ts` via the Agent SDK, `codex.ts` via `codex app-server`, `acp.ts` for everything else) and history readers (`src/history/*`).
- `packages/server/src/github-*.ts` — Somnio's one GitHub sign-in for every agent: git gateway, gh token, `github_*` MCP tools, rules and audit log (`docs/github.md`).
- `apps/web` — React + Vite UI.
- `apps/desktop` — Electron shell that runs the server in-process with a random token.

## Commands
- `npm run check` — typecheck, vitest, and all builds. Run before every push; CI runs the same on Ubuntu, Windows and macOS.
- `npx vitest run packages/server/test/<file>` — one test file.
- `npm run dev` — server on :4317 and Vite on :5317.
- `npm run build && npm run smoke:live [agentId...]` — drives the real CLIs installed on the machine. In cloud sessions it signs in from `SOMNIO_CLAUDE_OAUTH_TOKEN`, `SOMNIO_CODEX_AUTH_JSON`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` when set; agents without credentials report errors, which is expected.
- `npm run build && npm run probe:context [agentId...]` — what each CLI sends its model (system prompt, tools, instruction files, tokens), via a local capture proxy; report in `context-probe-out/`.
- `xvfb-run -a npm run start -w @somnio/desktop` — run the desktop app headless (after `npm run build`).

## Docs MCPs
`.mcp.json` connects the vendors' official docs (Claude Code, Claude Platform, OpenAI/Codex, Google incl. Gemini, xAI/Grok, OpenRouter, Perplexity), the Agent Client Protocol spec, and Context7 for library docs. Check vendor CLI behaviour there before guessing. Google's server needs an API key, which the cloud environment adds as a network secret.

## Rules
- All vendors are equal. No allowlists, no extra permission prompts or blockers beyond what each CLI already has, and no vendor treated as riskier. Somnio passes no permission mode unless the user picks one, so each CLI's own config decides.
- Anything the CLI lets a user do (models, modes, effort, env vars, answering prompts, slash commands) must be doable in the app. Pickers accept free text.
- UI is minimalist and icon-only: no explanatory or labelling lines of text in the app.
- Keep session origins distinct: desktop, CLI, IDE, SDK, cloud, Somnio; and top-level vs subagent sessions (subagents nest under their parent).
- Somnio's profile: each CLI runs from its own home under `<dataDir>/homes/<vendor>` (`packages/server/src/profile.ts`, via the CLI's home variable). Usual homes are only read: first-run settings copy, "Import your settings", and history, which scans both homes.
- History scans must stay bounded and cached: real machines have tens of thousands of session files.
- Tests use the fake agents in `packages/server/test/fixtures`, never real CLIs or network. `packages/server/test/isolation.ts` (vitest setup) hides every built-in agent CLI from PATH and fails a test that starts one; opt in with `allowRealAgents()` or `SOMNIO_TEST_REAL_AGENTS=1`.
