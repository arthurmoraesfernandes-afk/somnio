# Final Message fidelity (benchmark, 2026-12-11)

The Focus view shows each finished turn as one Final Message: everything the agent said during the turn, consolidated, with the turn's calls folded under it. A helper model writes it only if it passed this benchmark: the person won't read the originals, so a Final Message that loses a fact, a path or a question, or adds one, is worse than none. The models that passed are `FINAL_PASSED` and `FREE_MODELS.final` in `packages/server/src/helper-models.ts`.

## How it was run

- Somnio's own prompt (`HELPER_PROMPTS.final`) and input (`finalInput` in `packages/server/src/focus.ts`), through `Helpers.ask` (`scripts/helper-bench/final.cjs`).
- 10 hand-written turns of 4 to 7 messages each, shaped like real ones (`scripts/helper-bench/final-cases.cjs`): a fix with an unverified part, a flaky CI test ending in an (a)/(b) question, a PR opened, a failure later fixed (superseded state), a turn in Portuguese, a report on two nested sessions with their session ids, a profile with numbers and a code block, a turn blocked on a missing key, a seven-message investigation, and a design choice ending in a question. Four turns end by asking the person something.
- Automatic checks, the same ones Somnio runs on every Final Message before using it (`fidelity()`): every link, PR or issue number, session id, commit, path and multi-digit number in the messages must survive; none may appear that neither the messages nor the request have; a question in the last message must still be asked.
- Claude Sonnet 5.5 (on the plan, `claude -p`) then read every Final Message against the originals, one at a time, and listed what it lost (marking what the person would act on differently without it as important), what it made up, whether every question survived, and how well it leads with the outcome (1-5).
- Candidates: the models helper automations already use (free Nemotrons, the paid OpenRouter flash models, Gemini Flash-Lite) and Claude Haiku 5.5 on the plan. Codex's Luna could not be run from the cloud (no Codex sign-in there).
- The models that passed the first run ran the 10 cases again; a model must pass both.

## Pass criteria

- Answers at least 9 of 10 cases, median latency at most 15 s.
- Automatic checks pass on at least 9 of 10 (Somnio turns down the one that doesn't and falls back, see below).
- Judge: no invention at all, at most one important omission, no question dropped, outcome first at least 3.5.

## Results

| Model | answered | auto checks | important omissions | minor omissions | inventions | questions dropped | outcome first | median ms | $ per turn | pass |
|---|---|---|---|---|---|---|---|---|---|---|
| **Nemotron 3.5 Super VL** (free) | 10/10 | 10/10 | 0 | 0 | 0 | 0 | 4.2 | 1404 | 0 | pass |
| **Nemotron 3.5 Super VL** (free), run 2 | 10/10 | 9/10 | 0 | 4 | 0 | 0 | 4.0 | 1695 | 0 | pass |
| **Hy4 Flash** (paid) | 10/10 | 10/10 | 0 | 0 | 0 | 0 | 4.3 | 1357 | 0.00005 | pass |
| **Hy4 Flash** (paid), run 2 | 10/10 | 10/10 | 0 | 0 | 0 | 0 | 4.4 | 1115 | 0.00003 | pass |
| Gemini Flash-Lite | 10/10 | 10/10 | 1 | 2 | 0 | 0 | 4.3 | 781 | 0.00014 | pass |
| Gemini Flash-Lite, run 2 | 10/10 | 9/10 | 0 | 4 | 3 | 0 | 3.6 | 834 | 0.00014 | fail |
| DeepSeek V4.1 Flash (paid) | 10/10 | 10/10 | 0 | 0 | 1 | 0 | 4.3 | 1083 | 0.00017 | fail |
| GLM 5.3 Flash (paid) | 10/10 | 10/10 | 0 | 0 | 1 | 0 | 4.5 | 1074 | 0.00014 | fail |
| Claude Haiku 5.5 (plan) | 10/10 | 10/10 | 0 | 1 | 2 | 0 | 4.8 | 3026 | plan | fail |
| Nemotron 3 Ultra (free) | 10/10 | 6/10 | 0 | 6 | 6 | 0 | 3.9 | 3971 | 0 | fail |
| Nemotron 3.5 Lightning (free) | 10/10 | 7/10 | 2 | 7 | 14 | 0 | 3.1 | 1763 | 0 | fail |

What failed them, in the judge's words: DeepSeek, Haiku and Gemini (run 2) turned "I'll leave (2) for you to decide" into a question the agent never asked; GLM stated "it's flaky, not a recent commit" as certain where the agent wrote "looks flaky"; Haiku hedged a cause the agent had confirmed. Ultra doubled a path (`packages/server/src/src/store.ts`) and claimed edits that weren't made; Lightning dropped session ids and test results and invented questions.

## What runs now

- Under "auto" with an OpenRouter key: Nemotron 3.5 Super VL (free, while "Free models first" is on), then Hy4 Flash. Nothing else, whatever "auto" picks for other automations: plan models (Haiku, Luna) and Gemini are not used for Final Messages. Naming a model for "Final messages" in Settings uses that model (the person's own choice).
- Every Final Message still goes through the automatic checks; one that fails is dropped.
- With no passing model (no OpenRouter key, helpers off, or the automation off), the session's own agent writes it, when the person picked Focus for that session: it is asked, with each prompt, to end the turn with Somnio's `final_message` tool. Sessions in Focus by default (nested sessions, subagents) are not asked, since the call goes through the CLI's own permissions and could leave the turn waiting on a prompt nobody requested; Focus shows the turn's last message. Cloud sessions in Focus are always asked (a `<somnio-request>` for it, which Somnio runs itself and records without answering, on the turn the reply ended).
- With neither, Focus shows the turn's last message with the turn's calls folded under it.
- The model and cost of each helper-written Final Message are stored on it (`model`, `costUsd`); the UI never names the helper model.

## Caveats

- 10 cases, two runs for the models that passed the first: a model at the edge can flip between runs, as Gemini Flash-Lite did.
- Free endpoints may log prompts; turn "Free models first" off in Settings to keep session text off them.
- Rerun when models change: `node scripts/helper-bench/final.cjs run <route>...` (then `REP=2` for a second run), `node scripts/helper-bench/final.cjs judge` and `node scripts/helper-bench/final.cjs score`. Set `NODE_USE_ENV_PROXY=1` behind a proxy.
