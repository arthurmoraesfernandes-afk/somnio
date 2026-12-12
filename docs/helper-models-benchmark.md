# Free models on helper tasks (benchmark, 2026-12-07)

Which free models can run Somnio's helper automations (see `helper-prompts.md`) and Passive Memory's distiller, and which tasks each one passed. The passing models are the defaults in `FREE_MODELS` (`packages/server/src/helper-models.ts`) and `DISTILL_FREE` (`packages/server/src/memory.ts`).

## How it was run

- Every task ran through Somnio's real code and the vendors' prompts (`scripts/helper-bench`), on hand-written inputs that look like real sessions: 6 first prompts (one in Portuguese, one a stack trace, one a bare PR link), 6 finished turns (done, waiting on CI, blocked on a key, answered question, asking which PR, impossible premise), 5 tool batches, 4 subagents, 4 retitle prompts, 3 diffs, 4 branch descriptions and 4 memory excerpts (one with nothing worth keeping). 63 calls per model.
- Work tags, turn state and retitle are scored against the expected answer. Everything else was graded 1 to 5 by Claude Sonnet 5.5 on the plan, blind: all models' answers to a case in one shuffled list, with the task's own rubric.
- References: Claude Haiku 5.5 through `claude -p` (today's first choice on the plan) and, for distill, GLM 5.3 Flash (today's distiller).
- Candidates: every free text model on OpenRouter that day. OpenCode's free models could not be tested from the cloud (its free tier refuses shared cloud addresses) and are meant for use inside OpenCode.

## Pass criteria

- Reliable: at most 2 errors in 63 calls (after up to 5 retries on rate limits), at most 25% of calls rate-limited, median latency at most 3 s.
- Work tags and turn state: at least 5 of 6 right and at most one fewer than Haiku. Retitle: at least 3 of 4.
- Graded tasks: mean at least max(3.0, min(reference, 3.8) − 0.3), no case below 2, at most one error (none for distill).

## Results

Mean grade per task (`!` = a case scored 1), right answers for the scored tasks, median latency, errors and rate-limit retries.

| Model | ms | err | 429 | tags | state | retitle | title | Codex title | recap | suggestion | tool labels | progress | commit | PR texts | branch | distill |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Haiku 5.5 (plan, reference) | 1718 | 0 | 0 | 6/6 | 6/6 | 4/4 | 3.5 | 3.8 | 3.5! | 2.8! | 3.6 | 3.8 | 4.0 | 4.7 | 4.8 | 3.3! |
| DeepSeek V4.1 Flash (paid) | 470 | 0 | 0 | 6/6 | 6/6 | 3/4 | 3.8 | 4.3 | 4.2 | 4.0 | 4.0 | 4.5 | 4.7 | 5.0 | 4.0 | 4.5 |
| GLM 5.3 Flash (paid, distill reference) | 494 | 0 | 0 | 6/6 | 6/6 | 4/4 | 3.5 | 3.7 | 3.7 | 3.7 | 3.8 | 4.8 | 5.0 | 3.7 | 4.3 | 4.5 |
| **Nemotron 3.5 Super VL** (free) | 518 | 0 | 11 | 6/6 | 6/6 | 3/4 | 4.0 | 3.7 | 2.8 | 2.8 | 3.8 | 3.8 | 4.3 | 4.0 | 4.8 | 4.3 |
| **Nemotron 3 Ultra** (free) | 1109 | 0 | 15 | 6/6 | 5/6 | 3/4 | 3.0 | 3.7 | 3.0 | 3.2 | 3.8 | 4.3 | 3.7 | 4.0 | 5.0 | 2.8 |
| **Nemotron 3.5 Lightning** (free) | 383 | 1 | 2 | 6/6 | 6/6 | 3/4 | 3.0 | 2.8! | 2.0! | 2.5! | 3.0 | 3.8 | 2.7 | 2.3 | 4.3 | 2.8! |
| Particle 1 (free) | 8282 | 1 | 41 | 6/6 | 6/6 | 4/4 | 3.5! | 3.7! | 4.3 | 3.3 | 4.0 | 4.5 | 3.7! | 4.7 | 4.0 | 4.0 |
| Tinsel Alpha (free, stealth) | 3168 | 1 | 0 | 6/6 | 6/6 | 4/4 | 2.7! | 4.0 | 4.2 | 2.5! | 3.0! | 4.0 | 3.7 | 4.3 | 4.5 | 5.0 |
| Nemotron 3 Nano Omni (free) | 473 | 3 | 8 | 6/6 | 4/6 | 4/4 | 2.5! | 3.0 | 1.8! | 2.7 | 3.2 | 4.5 | 3.3 | 1.7! | 3.5 | 1.0! |
| LFM 3 1.7B (free) | 8712 | 35 | 18 | 6/6 | 1/6 | 3/4 | 1.0! | 1.2! | 2.7 | 4.2 | 1.8! | 1.0! | 1.7! | 1.0! | 2.5! | 1.0! |

Gemma 4 31B and 26B (free) and Flint 1.1 (free) did not finish 63 calls in 15 minutes: Google's free pool kept answering 429, and Flint can't turn reasoning off. Particle 1 and Tinsel Alpha write well but fail on reliability (Particle was rate-limited on 41 of 63 calls, Tinsel takes 3 s); Nano Omni and LFM fail on errors.

## What each task runs on now

Under "auto", with an OpenRouter key and "Free models first" on, each task tries its free models first (OpenRouter falls back down the list by itself), then the usual chain: plan models (Haiku, Luna) when "Plan models first" is on, then paid keys.

| Task | Free models, in order |
|---|---|
| Session titles | Super VL |
| Work tags | Super VL, Lightning, Ultra (ahead of the paid Decisions API) |
| Retitle | Super VL, Lightning, Ultra |
| Next prompt suggestion | Ultra |
| Turn state | Super VL, Lightning, Ultra |
| Tool group labels | Super VL, Ultra |
| Subagent progress | Super VL, Ultra, Lightning |
| Commit messages, PR texts | Super VL, Ultra |
| Branch names | Super VL, Ultra, Lightning |
| Memory distill | Super VL (free routes stay on past the weekly budget) |
| Away recap | none passed: plan, then paid, as before |

## Caveats

- Small sample: 3 to 6 cases per task, so a grade moves about ±0.3 between judge runs.
- OpenRouter allows 1,000 free requests a day once an account has bought $10 of credit (50 otherwise) and about 20 a minute. A rate-limited free model drops to the back for 10 minutes and the paid or plan routes take over.
- Free endpoints may log prompts for training: turn "Free models first" off in Settings > General (helpers) and Settings > Memory to keep session text off them.
- Free models come and go; rerun the benchmark when one disappears:
  `node scripts/helper-bench/run.cjs openrouter:<id>` per model (plus `claude:haiku` and `openrouter:z-ai/glm-5.3-flash` as references), then `node scripts/helper-bench/judge.cjs` and `node scripts/helper-bench/score.cjs`. Set `NODE_USE_ENV_PROXY=1` behind a proxy.

Final Messages (the Focus view) have a benchmark of their own, on fidelity: `final-message-benchmark.md`.
