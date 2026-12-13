# Helper automation prompts

The vendors' apps make small model calls for themselves: titles, recaps, suggestions, labels,
classifiers. Somnio rebuilds the useful ones as **helper automations** with the vendors' own
prompts (`packages/protocol/src/helper-automations.ts`), run on Somnio's helper models
(`packages/server/src/helper-models.ts`). Settings > General > Helper models has a switch and an
editable prompt for each one.

Sources, read on 2026-12-07:

- **Claude Code 2.1.337** (native binary): every helper call carries a `querySource`. The list
  below is all of them in that build.
- **Claude Code 2.1.42** (`cli.js` from npm) for calls the newer build moved or dropped.
- **Codex 0.174.0** (`codex` binary strings; Codex is open source, so these match its repo).
- ChatGPT and claude.ai run their helpers server side; no first-party prompt is published, and
  third-party "leaks" were not used.

## Implemented in Somnio

| Automation | Vendor call | When | Default | Notes |
| --- | --- | --- | --- | --- |
| Session titles | Claude Code `generate_session_title` | first prompt | on | Prompt verbatim, JSON `{title}`. Codex's title prompt is the alternative style. |
| Work tags | Somnio | first prompt | on | Somnio's own classifier (Gemini Decisions / Jev / fast LLM). |
| Retitle on new topic | Claude Code `terminal_update_title` (2.1.42) | each later prompt | off | Only renames titles a helper wrote. Off by default: one call per prompt. |
| Away recap | Claude Code `away_summary` | end of a turn of 2 min or more | on | Claude Code recaps when the terminal was left; a long turn stands in for "away". Shown above the composer until the next prompt. |
| Next prompt suggestion | Claude Code `prompt_suggestion` | end of turn | on | Shown in the empty composer, Tab takes it. Claude Code's filters (no agent voice, no questions, at most 12 words) are kept. |
| Turn state | Claude Code `agent_classifier` (`CLASSIFIER_SYSTEM_PROMPT`) | end of turn | on | done / working / blocked / failed + one-line detail. Blocked and failed show an icon on the sidebar row. |
| Tool group labels | Claude Code `tool_use_summary_generation` | each batch of calls, when the next reply starts | on | Labels the calls since the last reply, shown on the folded group. Claude sessions get Claude Code's own labels (`CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES`); Settings > "Tool call labels" turns both off. |
| Subagent progress | Claude Code `agent_summary` | while a subagent or nested session runs, every 20 s at most | on | 3-5 word "-ing" label in the subagents pane. |
| Commit messages | Claude Code `ship_pr_texts` (/ship) | on demand (sparkles in the changes pane) | on | Title + Summary/Test plan body from changed files and the session. |
| Pull request texts | Claude Code `ship_pr_texts` | creating a PR from the changes pane | on | Replaces `gh pr create --fill`; falls back to it on failure. |
| Worktree branch names | Claude Code `teleport_generate_title` (2.1.42) | new session with a worktree | on | `claude/` prefix changed to `somnio/`; waits 8 s at most, then the prompt's slug. |
| Dictation cleanup | Somnio | when a dictation stops | on | Removes filler words and speech habits, applies spoken corrections and formatting, infers lists and paragraphs, keeps the language spoken. Its own model picker (Settings > Dictation cleanup model); see `dictation-cleanup-benchmark.md`. The raw transcript stays when no model answers or the reply isn't a cleanup of it. |
| Team compaction summaries | Somnio | a Team lead or thread compacts (any vendor, local or cloud) | on | Goal, threads with their pull request, review and CI, merged work, decisions and rules, what's next. Shown inside the compaction marker and handed, with the Team's brief and the lead's `state.md`, to the agent with its next prompt. Without a helper model Somnio writes it from the threads and their pull requests. |

Codex title prompt (`titleStyle: "codex"`): "Generate a concise, single-line task title of at most
N characters...". The binary builds N at run time; Somnio uses 40.

## Engines

"Automatic" fast model with **Plan models first** on (default): the session's own plan model
first (Claude Code's Haiku via `claude -p`, or Codex's Luna via `codex exec`), then the other
plan, then OpenRouter's cheap list (DeepSeek V4.1 Flash, GLM 5.3 Flash, Hy4 Flash), then Gemini
Flash Lite. Off: paid keys first, as before. A model picked by hand always wins.

## Found and not implemented

| Vendor call | What it does | Why not |
| --- | --- | --- |
| Claude Code `compact` | 9-section conversation summary for compaction | Each CLI compacts its own context; Somnio doesn't hold the model context. |
| Codex compaction (remote `responses/compact`) | Same, server side | Same. |
| Claude Code `side_question` (/btw) | Answer a side question from context, no tools | Somnio's side chats fork the real session, which answers with full context. |
| Codex side conversation | Same idea | Same. |
| Claude Code `web_fetch_apply`, `web_search_tool` | Run a prompt over fetched pages | Part of the CLIs' own tools. |
| Claude Code `bash_extract_prefix`, `auto_mode`, `auto_mode_critique` | Permission classifiers | Somnio adds no permission layer (all vendors equal; each CLI decides). |
| Codex guardian review | Approval classifier | Same. |
| Claude Code `extract_memories`, `session_memory`, `auto_dream`; Codex memory phases 1-2 | Memory writing and consolidation | Somnio's Passive Memory covers this with its own pipeline. |
| Codex `/review` prompt | Code review findings with P0-P3 | Somnio's native reviewers cover review. |
| Claude Code `agent_namer`, `rename_generate_name` | 2-4 word job labels, kebab-case session names | Covered by session titles and branch names. |
| Claude Code `agent_creation`, `hook_prompt`, `hook_agent`, `magic_docs`, `insights`, `skill_improvement_apply`, `plugin_eval_*` | Agent authoring, prompt hooks, docs, usage insights, plugin evals | CLI features that run inside the CLI itself. |
| Claude Code `artifact_comment_*`, `held_turn`, `comparison_fork`, `resume_cache_warm`, `model_validation`, `mcp_datetime_parse` | Claude-app and internal plumbing | Not helper features a user sees in Somnio. |
