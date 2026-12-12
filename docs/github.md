# GitHub through Somnio

Somnio holds the person's GitHub identity once and gives every session the same GitHub access, under rules the person sets in Somnio. No vendor (Claude, Codex, Gemini, OpenCode, Grok, Copilot, Qwen, Cursor, Kimi, Kiro, goose, Antigravity or any ACP agent) needs its own GitHub connection.

## Sign-in (`packages/server/src/github-auth.ts`)

You can sign in three ways, all from Settings > Profile > GitHub:

- **Device flow**: GitHub's OAuth device flow with Somnio's OAuth app. It asks for the `repo`, `workflow` and `read:org` scopes. `SOMNIO_GITHUB_CLIENT_ID` in the code is empty until a Somnio OAuth app with device flow turned on is registered. Until then, `settings.github.clientId` or the `SOMNIO_GITHUB_CLIENT_ID` variable supplies one, and the sign-in button stays hidden while none is set.
- **Import gh**: copies the gh CLI's login (`gh auth token`).
- **Token**: a pasted personal access token, which Somnio checks against `/user`.

Where the token is kept: `<dataDir>/github/credentials.bin`, encrypted with the OS keychain through Electron `safeStorage`. On Linux this only applies when a real keyring backend is present. Without encryption it goes to `<dataDir>/github/credentials.json` with owner-only permissions. The token is never written into a vendor home.

## Local sessions (`github-git.ts`, `github-service.ts`)

Each local session of every vendor gets the same per-process variables, set in `SessionManager.startDriver`. The person's git config is never edited, and Somnio's GitHub token is never put in git's configuration or environment.

- `GIT_CONFIG_COUNT/KEY_n/VALUE_n` (git 2.31+). If the person already set entries, Somnio's are appended after them.
  - `url.<somnio>/git/.insteadOf` for the github.com URL forms in `GITHUB_PREFIXES`: `https://github.com/` (also with `:443`, a trailing dot, `www.`, `git@` or `x-access-token@`), `http://github.com/`, `git://github.com/`, `git@github.com:`, `github.com:` and `ssh://git@github.com/` (also with `:22` and a trailing dot). This sends **every fetch, clone and push** through Somnio's git gateway.
  - `http.<somnio>/git/.extraHeader`: `x-somnio-run: <run token>`. git sends this header only to the gateway's URL, so the run token is in no URL and in none of git's output (such as the `To <url>` line). The gateway refuses requests without a known run token.
  - `credential.https://github.com.helper` set to empty. This clears the person's own credential helpers for github.com, so a URL form the gateway doesn't catch gets no credential from them.
- The gateway (`GitGateway`) only serves git's smart HTTP (`info/refs`, `git-upload-pack`, `git-receive-pack`) for one `owner/name` path. It checks every request:
  - Fetches (upload-pack) need `read` or `write` access. Repositories set to `none` are refused.
  - Every receive-pack request (the advertisement and each POST) needs `write` access. A compressed (gzip) push is decompressed and sent on uncompressed. Other encodings are refused.
  - The ref updates are read to the flush packet that ends them. A push is refused whole if they don't end, are malformed, are signed (`push-cert`), or take more than 1 MB. A push to a protected branch gets git's own report: `! [remote rejected] main (main is protected in Somnio's GitHub rules)`.
  - Allowed requests go to GitHub with Somnio's token, which only Somnio's process holds. Redirects are not followed, because a renamed repository would leave the rules for its old name.
  - Where a rule protects branches or turns merging off, a workflow pushed to any branch could push to the protected one with Actions' own token (Somnio's token has the `workflow` scope). So for those repositories the gateway adds `no-thin` to GitHub's receive-pack advertisement, which makes git send a pack holding every new object. It saves the push, reads the pack with `git index-pack` in a scratch repository, and refuses the push if a commit in it brings a new `.github/workflows` tree. Objects GitHub already has aren't in the pack, so such a tree is one the push adds or changes. A pack it can't read whole, such as a thin pack from a client that ignores `no-thin`, is refused. GitHub also already has every object of the repository's forks, so a commit made in a fork needs no pack at all. Every ref a push moves must therefore keep its `.github/workflows` tree or take the default branch's, read from the pack or through GitHub's git data API (`github-workflows.ts`); a commit Somnio can't read is refused.
  - Fetches are logged at most once per session and repository every ten minutes. Pushes and refusals are logged every time.
- `GH_TOKEN` for gh, only while no rule limits anything: every rule (if any) gives read and write access, allows merging and protects no branch. As soon as one rule limits something, `GH_TOKEN` is left out, whatever `settings.github.ghToken` says, and the setting shows as off and disabled. With no limiting rule the person can still turn it off (`ghToken: false`), and a `GH_TOKEN`/`GITHUB_TOKEN` the person set wins. **GH_TOKEN is Somnio's real token**: gh's own calls, and anything else in the session that reads it, are outside Somnio's rules, which is why it is only handed out when there are none. A session gets its variables when it starts, so one started while no rule limited anything keeps `GH_TOKEN` after a rule is added, until it restarts.
- Nothing is added while Somnio is signed out, or when `settings.github.sessions` is `false`.

What this does not cover:

- URL forms that aren't in the list, such as another user name (`https://me@github.com/`) or an upper-case host. These go straight to GitHub with no Somnio credential, so private repositories and pushes fail there.
- The person's own access. SSH keys, URL forms rewritten by the person's own `insteadOf` rules, and tokens written into a remote URL reach GitHub with the person's own credentials, outside Somnio's rules, as they would without Somnio.
- Files on disk. A session runs as the same OS user as Somnio. Without OS keychain encryption, it could read `<dataDir>/github/credentials.json` directly.

Somnio's own gh calls (the pull request pane) also use the Somnio token.

## The github_* tools (`github-tools.ts`)

- Branch and base names (`github_commit`, `github_pr_create`, `github_pr_update`) must pass the same checks as git's `check-ref-format`: no `..`, no empty or dot-led components, no leading `/` or `-`, no control characters or ``~^:?*[\`` and space, no `@{`, no `.lock` ending. So the URL GitHub routes names the branch the rules checked (`x/../main` is refused).
- `github_api` paths are decoded and checked segment by segment (no `.`, `..`, empty, double-encoded or backslash segments). Writes may not carry a query string. A ref is a branch write in any form GitHub takes: `git/refs/heads/{b}`, `git/refs/refs/heads/{b}`, and `ref: refs/heads/{b}` or `heads/{b}` in a body. Renaming a branch checks both the old and the new name.
- Where a rule protects branches or turns merging off, a session with write access could still get around it. So for those repositories Somnio refuses:
  - new deploy keys, collaborators and invitations (`keys`, `collaborators`, `invitations`);
  - webhooks (`hooks`) and Actions permission changes (`actions/permissions/...`);
  - writes to `.github/workflows/` (and to `.github` as a whole), through `github_commit`, the contents API and `git/trees`. A workflow could otherwise push to a protected branch with Actions' own token.
  - moving a branch or tag to a commit whose `.github/workflows` differs from the ref's own and the default branch's: `git/refs` creates and updates, `github_commit` (whose base could bring them) and merges (`github_merge`, `pulls/{n}/merge`, `merges`), where the head may also keep the merge base's. The commit can come from anywhere GitHub shares objects with, forks included.
  - a release that creates its tag at, or a deployment of, a commit (`target_commitish`, `ref`) that isn't a branch and whose `.github/workflows` differs from the default branch's. Actions runs release, tag-push and deployment workflows from that commit.
  - `merge-upstream`, which brings in another repository's commits.
- `github_push` runs git with the folder's hooks, fsmonitor, credential helpers, askpass, `core.sshCommand`, push signing and the `ext::` transport turned off by `-c` overrides.

## Cloud sessions

- **Works now:** a vendor-cloud session (Claude cloud, Codex cloud) already reaches Somnio's tools over the relay (the inbox, or `<somnio-request>` blocks). So the `github_*` tools work there with Somnio's identity and rules: pull requests, reviews, checks, CI logs, merges and issues. `github_commit` writes files to a branch through the Git Data API with no local checkout. That gives a cloud session a way to push without the vendor's GitHub app.
- **Not done:** cloning a private repository into the vendor's container. The vendor provisions that container with its own GitHub app. A short-lived token could be handed over the relay, but the only token Somnio has is the person's long-lived OAuth token, so handing it to a vendor machine would leak it. Doing this safely needs the follow-up below.

## Follow-ups

1. A Somnio GitHub App with per-repository installs. Short-lived installation tokens, minted with `contents:read` for read-only repositories, would also fence raw gh calls and could be handed to cloud sessions safely.
2. Register Somnio's OAuth app and set `SOMNIO_GITHUB_CLIENT_ID`.
3. Somnio's own Push button (`git.push`) on the Somnio token, and session terminals getting the same access.
4. GitHub Enterprise hosts. Only github.com is supported now.
