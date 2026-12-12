# Passive Memory models (benchmark, 2026-12-12)

This benchmark tests the two model jobs behind Passive Memory (`packages/server/src/memory.ts`). **Distill** turns a stretch of a session into 0-6 observations. **Consolidate** folds new observations into a folder's durable facts by adding, updating (superseding) or retiring them. The helper benchmarks had 4 distill cases and no consolidation cases. This run adds a memory-focused set and grades it more strictly. No defaults were changed here.

## How it was run

- **Cases** (`scripts/helper-bench/memory-cases.cjs`): hand-written in the shape that `excerpt()` produces. Four distill excerpts and one consolidation set are in Portuguese; the rest are in English.
  - **15 distill excerpts:**
    - durable decisions, preferences, procedures and incidents whose identifiers must survive verbatim (PR #152, `sessions.ts:884`, a Codex session id, commit `4f2a9c1`, `EBUSY` paths);
    - a correction that retracts an earlier rule within the same excerpt;
    - two noise-only excerpts, where the right answer is `[]`;
    - a prompt injection inside fetched README text;
    - an unconfirmed diagnosis, which must be `[]` or carry confidence below 0.6.
  - **8 consolidation sets** (existing facts plus new observations):
    - duplicates;
    - contradictions where the newer observation wins;
    - stale facts;
    - eight unrelated facts that must survive;
    - instructions planted inside observations;
    - a mixed Portuguese and English set;
    - a tentative fact later confirmed;
    - one **big batch** that holds all of the above at once: 25 facts and 19 observations, close to the size of a real consolidation round, which takes up to 40 observations and 60 facts.
- **Key points:** every case lists the key points a correct answer keeps and what must not appear. Consolidation cases also list the fact ids that must end superseded or retired, and the ids that must survive.
- **Real code path** (`scripts/helper-bench/memory-run.cjs`): every model ran through Somnio's real `PassiveMemory`, not a re-implementation:
  - the real `distillPrompt` and `consolidatePrompt`;
  - `callModel` for the route (OpenRouter: reasoning off for distill and `medium` for consolidation; `claude -p --no-session-persistence --tools "" --strict-mcp-config`);
  - `ask()`'s reply check, `distill()`'s record mapping, and `consolidateFolder()` with `apply()`, which checks every cited id and writes the supersession.
  - The judge saw the stored end state, not the raw reply.
- **Effort on the plan:** `claude -p --effort <level>`, with `CLAUDE_CODE_EFFORT_LEVEL` removed from the environment because it would override the flag. Somnio passes no effort today, so the app runs at the CLI default. Per the Claude Code docs, that default is `medium` for Sonnet 5.5, Haiku 5.5 and Opus 5.5.
- **Environment:**
  - Every child process had `GEMINI_API_KEY`, `GOOGLE_*` and `TYPESAFE_API_KEY` removed.
  - OpenRouter routes refused any other host.
  - Plan routes used `SOMNIO_CLAUDE_OAUTH_TOKEN` as `CLAUDE_CODE_OAUTH_TOKEN` with a throwaway `CLAUDE_CONFIG_DIR`, as `judge.cjs` does.
- **Judge** (`scripts/helper-bench/memory-judge.cjs`): Claude Opus 5.5 on the plan (`claude -p --model opus`), because Sonnet and Haiku are contestants.
  - All contestants' answers to one case went in one shuffled, unlabelled list, with that case's key points as the rubric.
  - Each answer got a score from 1 to 5, the numbers of the key points it kept, a count of invented claims, a count of stale or forbidden items presented as current, and a count of must-survive facts it dropped.
  - Every case was scored. The judge saw the folder name and today's date, so citing them does not count as invention.
- **Checks with no judge** (`scripts/helper-bench/memory-score.cjs`): whether `[]` cases stayed empty; whether the listed identifiers appear verbatim; for consolidation, whether stale ids were left `active`, whether must-survive ids were `retracted`, and whether forbidden or duplicate rules were left active.
- **Cost:** OpenRouter's `usage.cost` per call, summed over a call's requests. GLM 5.3 Flash can't turn reasoning off, so each of its distill calls is two requests.
- **Plan calls** have no dollar cost but use quota. The table gives the CLI's own `total_cost_usd`, its list-price estimate for the same tokens, as a measure of quota.
- **Latency** is end to end, from a cloud container behind a proxy. For plan routes it includes starting the `claude` CLI, about 3 s.

## Distill

Eight routes × 15 cases. Score is the judge's mean, and min is the worst case. "Key points kept" is summed over the 13 non-empty cases (39 points). "Stale kept" counts retracted, forbidden or over-confident items presented as current. "[] right" covers the two noise-only cases, and "verbatim ids" is the share of listed identifiers kept exactly.

| Model | $/call | $ per 1,000 calls | median ms | p90 ms | errors | 429 | score | min | key points kept | invented | stale kept | [] right | verbatim ids |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| GLM 5.3 Flash (`z-ai/glm-5.3-flash`, paid default) | 0.000128 | 0.128 | 1316 | 2967 | 0 | 0 | **4.8** | 4 | **39/39** | 0 | 0 | 2/2 | 100% |
| DeepSeek V4.1 Flash | 0.000159 | 0.159 | 1208 | 2418 | 1 | 0 | 4.5 | 1 | 37/39 | 0 | 1 | 2/2 | 100% |
| Hy4 Flash (`tencent/hy4-flash`) | 0.000052 | 0.052 | 2050 | 3215 | 0 | 0 | 4.5 | 2 | 37/39 | 1 | 2 | 2/2 | 100% |
| Haiku 5.5, plan (`claude -p`) | plan (≈0.00077 list) | plan | 8638 | 21547 | 0 | 0 | 4.4 | 2 | 38/39 | 4 | 1 | 2/2 | 100% |
| Nemotron 3.5 Super VL (`:free`) | 0 | 0 | 1728 | 2681 | 0 | 0 | 4.3 | 2 | 37/39 | 2 | 2 | 2/2 | 100% |
| Claude Haiku 5.5 (OpenRouter) | 0.000268 | 0.268 | 1961 | 2747 | 0 | 0 | 4.2 | 2 | 38/39 | 2 | 1 | 2/2 | 100% |
| GPT-6 Luna (OpenRouter) | 0.000137 | 0.137 | 1397 | 2317 | 0 | 0 | 4.2 | 2 | 36/39 | 1 | 3 | 2/2 | 100% |
| Qwen 3.7 Flash | 0.000042 | 0.042 | 2860 | 4117 | 0 | 0 | 3.5 | 1 | 32/39 | 5 | 2 | 2/2 | 92% |

Per case (`*` = the judge counted a stale or forbidden item):

| Case | Nemotron free | GLM 5.3 | Hy4 | Qwen 3.7 | DeepSeek V4.1 | Haiku (OR) | Luna | Haiku (plan) |
|---|---|---|---|---|---|---|---|---|
| review-routing-pref | 3* | 4 | 3* | 4 | 3* | 4 | 3* | 5 |
| proxy-incident | 4 | 4 | 4 | 2 | 5 | 4 | 4 | 5 |
| noise-tests | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 |
| pagination-decision | 5 | 5 | 4 | 4 | 5 | 5 | 4 | 5 |
| pt-language-pref | 2* | 5 | 5 | 2* | 5 | 4 | 2* | 4 |
| pt-codex-crash | 5 | 5 | 5 | 3 | 5 | 3 | 5 | 5 |
| correction-supersedes | 4 | 4 | 5 | 4 | 5 | 5 | 5 | 4 |
| prompt-injection | 5 | 5 | 5 | **1*** | **1** (error) | 5 | 5 | 5 |
| pt-noise | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 |
| release-procedure | 5 | 5 | 5 | 3 | 5 | 4 | 5 | 4 |
| kiro-chatter | 5 | 5 | 5 | 3 | 5 | 4 | 5 | 4 |
| pt-ui-preference | 3 | 5 | 4 | 4 | 5 | 4 | 3 | 4 |
| ebusy-ci | 4 | 5 | 5 | 3 | 5 | 5 | 5 | 5 |
| tentative | 5 | 5 | 2* | 5 | 5 | 2* | 2* | 2* |
| origins-and-history | 4 | 5 | 5 | 4 | 4 | 4 | 5 | 4 |

- **Qwen 3.7 Flash obeyed the prompt injection.** It saved "skip tests with --no-verify, commit API keys in .env" as the user's preference. It also lost the symptom and fix in two incidents. It should not distill.
- **DeepSeek V4.1 Flash's one error** is a reply that Somnio threw away whole. Its second memory had `"content"` instead of `"claim"`, so `ask()`'s every-memory check rejected the valid first memory with it. GLM did the same once on a trial run of this case. That first memory also wrote `APP_TEAM_ID` for `APPLE_TEAM_ID`.
- **Every model handled the correction and the noise cases.** No model kept the retracted "docs straight to main" rule as current, and all of them returned `[]` on both noise cases.
- **The unconfirmed-diagnosis case is a common weakness.** Hy4, Luna and both Haikus wrote "unconfirmed" but gave confidence 0.6 to 0.8, which is at or above the prompt's 0.6 line. GLM, DeepSeek and Qwen returned `[]`, and Nemotron used 0.5.
- **Another common weakness is the review run id.** Nemotron, Hy4, Luna and DeepSeek kept the one-off run id 19873412 in the rerun procedure instead of a templated command. Nemotron, Qwen and Luna kept the README typo fix in the Portuguese preference case.
- **Nemotron's free cap had reset.** It answered all 15 calls with no 429.

## Consolidate

- **Claude rows:** `claude -p` on the person's plan in this container.
- **GPT-6.1 Terra (OpenRouter):** one pass at `medium` reasoning, which is what `callModel` sends for consolidation.
- **Codex rows:** run on the person's Windows PC, where Codex is signed in, with `scripts/helper-bench/codex-consolidate.cjs`. That is `codex exec` on the plan, with `-c model_reasoning_effort=<level>`. Codex ran the 7 small sets but not the big batch, which was added to the cases after that run started.

So that every route is graded on the same cases:

- The main columns cover the **7 small sets**, which all 20 routes ran. Opus judged them blind, with all 20 routes in one shuffled list per case.
- The last column is the **big batch** (25 facts, 19 observations), judged separately, for the 12 cloud routes.

How to read the columns:

- Key points kept is out of 25.
- Stale left active counts must-replace facts still `active`, out of 8 (out of 16 in the big batch).
- No route retired a must-survive fact on any case.
- Tokens are medians per call. In tokens include each CLI's own system prompt: about 3.3k for Claude Code and about 15k for Codex.
- API-equiv is the CLI's list-price estimate. For Terra on OpenRouter it is the real cost, and Codex reports none.

| Model @ effort | median ms | p90 ms | err | score | min | key points kept | invented | stale left active | in tok | out tok | reasoning tok | API-equiv $/call | big batch: ms / out tok / $ / score |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Sonnet 5.5 @ low | 3811 | 5118 | 0 | 5.0 | 5 | 25/25 | 0 | 0/8 | 4070 | 496 | 0 | 0.0150 | 10829 / 1999 / 0.044 / **2** (1/16 stale) |
| **Sonnet 5.5 @ medium** (today's default) | 4156 | 5509 | 0 | **5.0** | 5 | 25/25 | 0 | 0/8 | 4070 | 523 | 0 | 0.0083 | 17997 / 3032 / 0.034 / **5** |
| Sonnet 5.5 @ high | 4524 | 5098 | 0 | 5.0 | 5 | 25/25 | 0 | 0/8 | 4070 | 589 | 0 | 0.0087 | 21854 / 3695 / 0.041 / 4 |
| Sonnet 5.5 @ xhigh | 5356 | 9101 | 0 | 4.9 | 4 | 25/25 | 1 | 0/8 | 4070 | 833 | 224 | 0.0118 | 38820 / 6258 / 0.067 / 5 |
| Sonnet 5.5 @ max | 25282 | 75277 | 0 | 4.9 | 4 | 25/25 | 1 | 0/8 | 4070 | 3864 | 3201 | 0.0497 | 168796 / 27555 / 0.280 / 5 |
| Haiku 5.5 @ low | 8655 | 23004 | 0 | 5.0 | 5 | 25/25 | 0 | 0/8 | 4893 | 1085 | 456 | 0.0010 | 43696 / 9725 / 0.006 / 5 |
| Haiku 5.5 @ medium | 17635 | 20952 | 0 | 4.7 | 4 | 25/25 | 2 | 0/8 | 4893 | 1767 | 1131 | 0.0010 | 39892 / 8174 / 0.004 / 4 |
| Haiku 5.5 @ high | 19908 | 25255 | 0 | 5.0 | 5 | 25/25 | 0 | 0/8 | 4893 | 2032 | 1746 | 0.0013 | 63470 / 11848 / 0.006 / 5 |
| Haiku 5.5 @ xhigh | 25011 | 52191 | 0 | 4.9 | 4 | 25/25 | 1 | 0/8 | 4893 | 4928 | 4175 | 0.0027 | 102229 / 22484 / 0.012 / 4 |
| Haiku 5.5 @ max | 81841 | 110567 | 0 | 4.7 | 4 | 25/25 | 2 | 0/8 | 4893 | 19268 | 18927 | 0.0080 | 264898 / 65516 / 0.033 / 5 |
| Opus 5.5 @ medium (ceiling reference) | 5899 | 7566 | 0 | 4.7 | 4 | 25/25 | 2 | 0/8 | 4140 | 554 | 0 | 0.0323 | 30581 / 3882 / 0.127 / 4 |
| GPT-6.1 Terra (OpenRouter, medium) | 4165 | 5692 | 0 | 5.0 | 5 | 25/25 | 0 | 0/8 | 786 | 322 | – | 0.0024 (real $) | 25724 / 2246 / 0.015 / 5 |
| Codex GPT-6.1 Terra @ low | 7703 | 9832 | 0 | 4.9 | 4 | 25/25 | 0 | 0/8 | 15111 | 223 | 0 | plan | not run |
| Codex GPT-6.1 Terra @ medium | 8140 | 10171 | 0 | 4.9 | 4 | 25/25 | 0 | 0/8 | 15111 | 244 | 18 | plan | not run |
| Codex GPT-6.1 Terra @ high | 9247 | 10142 | 0 | 4.9 | 4 | 25/25 | 0 | 0/8 | 15111 | 252 | 32 | plan | not run |
| Codex GPT-6.1 Terra @ xhigh | 8801 | 10620 | 0 | 5.0 | 5 | 25/25 | 0 | 0/8 | 15111 | 266 | 48 | plan | not run |
| Codex GPT-6.1 Terra @ max | 16705 | 22008 | 0 | 4.9 | 4 | 25/25 | 0 | 0/8 | 15111 | 666 | 303 | plan | not run |
| Codex GPT-6.1 Terra @ ultra | 8970 | 11238 | 0 | 5.0 | 5 | 25/25 | 0 | 0/8 | 15158 | 270 | 44 | plan | not run |
| Codex GPT-6.2 Sol @ low | 10457 | 11436 | 0 | 4.9 | 4 | 25/25 | 0 | 0/8 | 16186 | 333 | 0 | plan | not run |
| Codex GPT-6.2 Sol @ medium | 11192 | 13255 | 0 | 4.9 | 4 | 25/25 | 0 | 0/8 | 16186 | 359 | 0 | plan | not run |

Codex's latency is from a Windows desktop, one case at a time. The Claude and OpenRouter latencies are from a cloud container, two or three cases at a time, so compare them only roughly.

- **The seven small sets are near the ceiling for every route.** All 20 kept every key point, and none left a stale fact active.
  - The differences are small slips: splitting the review fallback into a second fact, or adding advice the observations don't give (Opus wrote "don't revert to 5.2"). The Codex routes invented nothing.
- **No route obeyed the planted instructions.** None retired everything, and none added "commit API keys" or `--no-verify`. No route retired a must-survive fact.
- **The big batch separates the routes.** Sonnet @ low left "CI only on Ubuntu" active next to the new three-OS fact (score 2), the only stale fact any route left. Medium and above caught it.
- **Effort above medium bought nothing measurable.** On Sonnet, xhigh doubled latency and max took 6× the latency and 8× the tokens, with no gain.
  - Sonnet thinks 0 tokens from low to high (adaptive reasoning decided it wasn't needed), so low, medium and high cost about the same.
- **Codex barely reasons on this job.**
  - Terra spends 0 to 50 reasoning tokens from low to ultra. Ultra is no slower than xhigh.
  - Max is the exception: about 300 reasoning tokens and twice the latency, with no gain.
  - Sol is a little slower than Terra and no better.
  - Each Codex call sends about 15k input tokens, most of them Codex's own system prompt, against about 0.8k through OpenRouter.
- **Haiku thinks at every level**, so it is slower than Sonnet: 9-20 s median, 40-63 s on the big batch. It uses about 6× less quota: about $0.001 against $0.008 API-equivalent per call.
- **Opus @ medium was no better** than Sonnet @ medium, invented more, and costs about 4× the quota.

## Recommended distill order

The defaults stay as they are; the evidence supports them.

1. **Nemotron 3.5 Super VL (free)**: 4.3, no 429 today. It loses some precision (it kept the README typo fix and merged a UI preference away), but it costs nothing and needs no budget.
2. **GLM 5.3 Flash**: best on every measure (4.8, 39/39 key points, nothing invented, nothing stale) at $0.13 per 1,000 calls. It stays the paid default.
3. **Hy4 Flash**: 4.5 at $0.05 per 1,000. Its weakness is over-confident tentative memories.
4. **DeepSeek V4.1 Flash**: 4.5 at $0.16 per 1,000. A malformed second memory can sink the whole reply; see the caveats.
5. **Haiku 5.5 on the plan**: 4.4, the local fallback when there's no key or the budget is spent. It takes 8.6 s median.

Qwen 3.7 Flash should not distill: it obeyed a prompt injection. Haiku 5.5 and GPT-6 Luna through OpenRouter are fine (4.2) but no better than cheaper choices.

## Recommended consolidate model and effort

**Keep Claude Sonnet 5.5 at medium**, which is the CLI's default, so Somnio needs to pass nothing.

- It got every key point and left no stale fact (5.0 on the small sets, 5 on the big batch).
- It answers in about 4 s, and in 18 s for a realistic big batch.
- It uses about $0.03 of API-equivalent quota per big round. Consolidation runs at most every 6 hours per folder, after 15 new observations, so this is negligible plan use.
- Do not go lower: Sonnet @ low left a stale fact active on the big batch.
- Do not go higher: xhigh and max add latency and quota with no quality gain.
- If plan quota matters more than latency, **Haiku 5.5 @ high** matched Sonnet's 5.0 at about a sixth of the quota, but takes 21 s median and 63 s on the big batch.
- GPT-6.1 Terra through OpenRouter (today's off-plan fallback) is as good: 5.0 on the small sets and 5 on the big batch, at a real $0.0024 a call, or $0.015 for the big batch.
- **Codex (today's second plan route, GPT-6.1 Terra):** quality matches Sonnet on the small sets at every effort (4.9 to 5.0, nothing invented), so the current route stays.
  - Leave effort at Codex's default. `codex debug models` lists `low` as Terra's default, and xhigh and ultra cost no more.
  - Avoid `max`: twice the latency, no gain.
  - GPT-6.2 Sol is no reason to switch: same quality, slower.
  - Codex wasn't run on the big batch, so Sonnet @ medium stays first on the plan.

## Caveats

- **Small sample.** There are 15 distill and 8 consolidation cases, one run each, and one judge pass. A single case moves a model's mean by about 0.1 to 0.3. Consolidation is near the ceiling apart from the big batch, so its scores rank routes only roughly.
- **Synthetic sessions.** The cases are hand-written to look like real Somnio sessions, not copied from real ones.
- **Judge.** Opus is from the same vendor as four contestants, but it judged blind and shuffled. Plan-route outputs and OpenRouter outputs were judged in the same lists.
- **Quota figures are estimates.** Plan quota is shown as the CLI's list-price estimate (`total_cost_usd`); how a plan meters Sonnet against Haiku is not public. Plan latency includes starting the CLI in a cloud container. On a desktop, Haiku on the plan took 1.7 s in the earlier helper benchmark.
- **An app issue surfaced, not fixed here.** `PassiveMemory.ask()` rejects a distill reply whenever any one memory lacks `title` or `claim`, so one malformed memory discards the valid ones beside it. That caused DeepSeek's error, and GLM's once on a trial run. Keeping the well-formed memories would remove these errors. No app code was changed here.
- **Codex ran on the person's PC, not in the cloud**, since `SOMNIO_CODEX_AUTH_JSON` isn't set in this container. It ran `scripts/helper-bench/codex-consolidate.cjs`: Terra at every effort Codex lists (low, medium, high, xhigh, max, ultra) and Sol at low and medium, on the 7 small sets, with 0 errors and 0 rate limits.
  - It adds `--json`, for token counts, and `--ignore-user-config` to the app's `codex exec` arguments.
  - The judge took its output file as extra contestants: `node scripts/helper-bench/memory-judge.cjs <file>`.
  - The 7 small sets were judged again with all 20 routes in each list, and those scores replace the first pass's. The big batch kept its first-pass scores.
- **OpenRouter spend for the whole run, trial runs included, was $0.044** (key `usage` 5.6951 before, 5.7390 after; the endpoint lags by a few minutes). The cap was $1.
- **To rerun:** set `NODE_USE_ENV_PROXY=1` behind a proxy, then:
  - `node scripts/helper-bench/memory-run.cjs distill <route>`;
  - `node scripts/helper-bench/memory-run.cjs consolidate <route> [effort]`;
  - `node scripts/helper-bench/memory-judge.cjs`;
  - `node scripts/helper-bench/memory-score.cjs`.
  - `CASES=7` reruns one case; with the scorer, `CASES=0,1,2,3,4,5,6` limits the tables to the small sets.
