# GitHub through Somnio

Somnio holds the person's GitHub identity once and gives every session the same GitHub access, under rules the person sets in Somnio. No vendor (Claude, Codex, Gemini, OpenCode, Grok, Copilot, Qwen, Cursor, Kimi, Kiro, goose, Antigravity or any ACP agent) needs its own GitHub connection.

## Sign-in (`packages/server/src/github-auth.ts`)

You can sign in three ways, all from Settings > Profile > GitHub:

- **Device flow**: GitHub's OAuth device flow with Somnio's OAuth app. It asks for the `repo`, `workflow` and `read:org` scopes. `SOMNIO_GITHUB_CLIENT_ID` in the code is empty until a Somnio OAuth app with device flow turned on is registered. Until then, `settings.github.clientId` or the `SOMNIO_GITHUB_CLIENT_ID` variable supplies one, and the sign-in button stays hidden while none is set.
- **Import gh**: copies the gh CLI's login (`gh auth token`).
- **Token**: a pasted personal access token, which Somnio checks against `/user`.

Where the token is kept: `<dataDir>/github/credentials.bin`, encrypted with the OS keychain through Electron `safeStorage`. On Linux this only applies when a real keyring backend is present. Without encryption it goes to `<dataDir>/github/credentials.json` with owner-only permissions. The token is never written into a vendor home.

## Local sessions (`github-git.ts`, `github-service.ts`)

Each local session of every vendor gets the same per-process variables, set in `SessionManager.startDriver`. The person's git config is never edited.

- `GIT_CONFIG_COUNT/KEY_n/VALUE_n` (git 2.31+). If the person already set entries, Somnio's are appended after them.
  - `credential.https://github.com.helper`: first set to empty, which resets the person's own helpers for github.com. Then Somnio's helper is added: an inline `node -e` script that asks `POST /git/credential` on Somnio's server, sending the session's run token. Repositories whose access is `none` get no answer. Grants are logged, at most once per session and repository every ten minutes.
  - `url.<somnio>/git/<run-token>/.pushInsteadOf` for `https://github.com/`, `git@github.com:` and `ssh://git@github.com/`. This sends **every push** through Somnio's push gateway. The gateway reads the receive-pack ref updates and applies the rules. A refused push gets git's own report: `! [remote rejected] main (main is protected in Somnio's GitHub rules)`. An allowed push is streamed to GitHub with Somnio's token. Fetches go straight to GitHub.
- `GH_TOKEN` for gh, unless the person turns it off (`settings.github.ghToken: false`) or already set `GH_TOKEN`/`GITHUB_TOKEN`. gh's own API calls are outside Somnio's rules, and the setting says so.
- Nothing is added while Somnio is signed out, or when `settings.github.sessions` is `false`.

Somnio's own gh calls (the pull request pane) also use the Somnio token.

## Tools (`github-tools.ts`)

Every session of every vendor gets these MCP tools on Somnio's server while it is signed in:

`github_repo`, `github_branches`, `github_prs`, `github_pr`, `github_pr_create`, `github_pr_update` (including draft ⇄ ready), `github_comment`, `github_review`, `github_merge`, `github_checks`, `github_ci_log`, `github_issues`, `github_issue`, `github_issue_create`, `github_issue_update`, `github_push`, `github_commit`, `github_api` (any REST call, under the same rules).

A tool without a `repo` argument uses the session folder's GitHub remote. Each call is written to `<dataDir>/github/audit.jsonl` with the session id, agent, repository, target and outcome. The log is rotated at 2 MB. Settings shows it under the history icon, and `github.audit` returns it.

## Rules (`github-rules.ts`, `settings.github.rules`)

Each rule matches `owner/name`, `owner/*` or `*`, and the most specific match wins. A rule sets:

- access: `none`, `read` or `write`
- `merge`: whether merging is allowed
- `protected`: branch patterns, where `*` matches within one path segment and `**` matches across segments

With no rules, everything the account can do is allowed. Somnio adds no prompts or blockers of its own (CLAUDE.md rules).

| Path | none | read | write | merge rule | protected branches |
|---|---|---|---|---|---|
| github_* tools | refused | reads only | ✓ | enforced | push, commit, merge into, ref updates |
| git fetch / clone (helper) | no credential | ✓ | ✓ | n/a | n/a |
| git push (gateway) | refused | refused | ✓ | n/a | refused |
| gh with GH_TOKEN | not enforced | not enforced | ✓ | not enforced | not enforced |

## Cloud sessions

- **Works now:** a vendor-cloud session (Claude cloud, Codex cloud) already reaches Somnio's tools over the relay (the inbox, or `<somnio-request>` blocks). So the `github_*` tools work there with Somnio's identity and rules: pull requests, reviews, checks, CI logs, merges and issues. `github_commit` writes files to a branch through the Git Data API with no local checkout. That gives a cloud session a way to push without the vendor's GitHub app.
- **Not done:** cloning a private repository into the vendor's container. The vendor provisions that container with its own GitHub app. A short-lived token could be handed over the relay, but the only token Somnio has is the person's long-lived OAuth token, so handing it to a vendor machine would leak it. Doing this safely needs the follow-up below.

## Follow-ups

1. A Somnio GitHub App with per-repository installs. Short-lived installation tokens, minted with `contents:read` for read-only repositories, would also fence raw gh calls and could be handed to cloud sessions safely.
2. Register Somnio's OAuth app and set `SOMNIO_GITHUB_CLIENT_ID`.
3. Somnio's own Push button (`git.push`) on the Somnio token, and session terminals getting the same access.
4. GitHub Enterprise hosts. Only github.com is supported now.
