# Cloud sessions for agents without a cloud

Claude Code and Codex have clouds of their own. Every other agent in Somnio (Gemini CLI, OpenCode, OpenRouter,
Grok, Copilot, Qwen, Cursor, Kimi, Kiro, goose, any ACP agent) runs its cloud sessions inside a **Claude Code cloud
container**, started and followed from Somnio. In the app it is that agent's session (origin cloud, its own
transcript, its models and modes), not a Claude session.

## How it works

1. Somnio starts a Claude Code cloud session on the repository (`claude --cloud`) and sends each message with
   `claude -p --cloud <id>`, as for Claude cloud sessions. Each message starts with a `<somnio-relay>{...}` line:
   the agent, its ACP command, model, mode, effort and the agent's session id to resume.
2. In the container, a `UserPromptSubmit` hook (the relay, `~/.somnio/cloud-relay.mjs`) sees that line, runs the
   agent over ACP in the checkout with the rest of the message, and collects the turn (whole messages, final tool
   states, plan, usage).
3. The hook **blocks** the prompt. Claude Code runs no model turn and records the block reason, which holds the
   agent's turn, in the cloud transcript.
4. Somnio reads the transcript back with `claude -p --teleport` (as for Claude cloud sessions) and maps the turn
   through its ACP mapper.

Messages without a relay line pass through untouched, so the hook doesn't change ordinary Claude sessions. The hook
runs only what the environment's setup script set up (`~/.somnio/relay-allow.json`, written by `--install --allow`):
each agent's program with its exact arguments and its variables **with their values pinned** at install. A relay
line can't start another program or add arguments, and no value is taken from it: its variables only pick one of
the installed launches of that program (OpenCode and OpenRouter are both `opencode acp`, told apart by
`OPENCODE_CONFIG_CONTENT`); a line whose variables match none is refused. Credentials are never pinned or relayed:
the agent reads them from the container's own environment. Variables that load code, pick programs, move homes or
change network trust (`NODE_*`, `PATH`, `HOME`, `XDG_*`, `LD_*`, `DYLD_*`, `BASH_ENV`, `PYTHON*`, `BUN_*`,
`JAVA_TOOL_OPTIONS`, `ELECTRON_*`, `*_PROXY`, `SSL_CERT_*`, ...) are neither relayed nor pinned. After changing an
agent's command, arguments or variables, copy the setup script again. Each message carries a nonce, so the same text
sent twice runs twice, while a second copy of the hook for one message steps aside (the lock names its holder by pid,
start time and boot, so a killed hook or a reused pid doesn't hold it).

## Setting up the cloud environment

Settings > Profile > relay > **Copy setup script**, then in claude.ai/code edit the cloud environment:

- **Setup script**: paste it. It installs each enabled agent's CLI, writes the relay and adds it as a hook in
  `~/.claude/settings.json` and in each checkout's `.claude/settings.local.json` (kept out of git through
  `.git/info/exclude`).
- **Network**: allow the hosts the toast lists (for example `generativelanguage.googleapis.com` for Gemini,
  `openrouter.ai` for OpenRouter), or use full network access.
- **Credentials**: add them as environment variables or network secrets of the environment (`GEMINI_API_KEY`,
  `OPENROUTER_API_KEY`, ...). They never go into messages or the repository: the relay request leaves out every
  profile variable whose name or value looks like a credential (including keys inside an inline JSON config such as
  `OPENCODE_CONFIG_CONTENT`, keys in a URL's query such as `?api_key=` or `?client_secret=`, JSON nested in JSON strings, and config that looks
  like JSON but doesn't parse, such as JSONC; reference keys as `{env:NAME}` instead). Without credentials the agent's sign-in fails
  and the session shows why.

If a repository can't use the setup script (a cached environment, several repositories), committing the hook to the
repository's `.claude/settings.json` works too:

```json
{ "hooks": { "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "[ -f ~/.somnio/cloud-relay.mjs ] && node ~/.somnio/cloud-relay.mjs || true", "timeout": 3600 }] }] } }
```

## Behaviour

- **Permissions**: nobody can answer a prompt in the container. The agent's own mode decides; a permission it still
  asks for is declined and shown. Pick the agent's mode (for example YOLO) in the session to let it act.
- **Resume**: the agent's session id comes back with each turn and goes with the next message. A new container
  (after the old one was reclaimed) doesn't have the agent's session files: the agent starts a new session and says so.
- **Size**: a turn is cut to about 40 KB (long tool output first) to fit a transcript record.
- **Images** don't reach cloud sessions.
- If the environment has no relay, Claude would read the message: the request tells it to answer only
  `RELAY_MISSING`, and Somnio shows that the setup is missing instead of Claude's answer.
