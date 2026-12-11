# Cheap paid models on helper tasks (benchmark, 2026-12-11)

The free Nemotron models that run Somnio's helpers first (`FREE_MODELS`, see `helper-models-benchmark.md`) share OpenRouter's 1,000-requests-a-day free cap, which ran out on 2026-12-11. This run picks a cheap paid fallback: paid OpenRouter models up to about $0.50 per million output tokens, with Claude Haiku 5.5 and GPT-6 Luna through OpenRouter as references so their cost and latency are real. No defaults changed; that comes in a reviewed PR.

## How it was run

- Same harness, cases and criteria as the free run (`scripts/helper-bench`, 63 calls per model through Somnio's real helper code and prompts), one model per `node scripts/helper-bench/run.cjs openrouter:<id>`, no `:free` or `:batch` variants.
- Same blind judge: Claude Sonnet 5.5 on the plan via `claude -p`, all 20 routes' answers to a case in one shuffled list, the task's own rubric. `claude:haiku` (Haiku 5.5 on the plan) stays on as the quality reference the pass bar is set from; GLM 5.3 Flash stays the distill reference.
- Cost is OpenRouter's own `usage.cost`, summed over every request a call made (helpers retry with reasoning on when the first reply is empty, so some calls are two requests). Cost per 1,000 helper calls is the mean over this benchmark's task mix; real traffic is mostly titles, tags, tool labels and progress, which are cheaper than the mean.
- Every model id was checked against `https://openrouter.ai/api/v1/models` first; prices below are that list's, in $ per million tokens.
- Harness changes: `run.cjs` asks OpenRouter for usage on each request and records cost, tokens, requests and 429s per call, prints p90 latency, keeps any Gemini or Typesafe key out of the run (work tags use the route's own model, `classifier: "llm"`) and refuses any host but OpenRouter for `openrouter:` routes. `judge.cjs` tells the judge how many outputs to score and reads its last `{"scores": ...}` object (with 20 outputs per list it sometimes sent a draft, then a correction).

## Pass criteria

Unchanged from the free run:

- Reliable: at most 2 errors in 63 calls (after up to 5 retries on rate limits), at most 25% of calls rate-limited, median latency at most 3 s.
- Work tags and turn state: at least 5 of 6 right and at most one fewer than Haiku. Retitle: at least 3 of 4.
- Graded tasks: mean at least max(3.0, min(reference, 3.8) − 0.3), no case below 2, at most one error (none for distill).

## Results

Ordered by measured cost. Mean grade per task (`!` = a case scored 1), right answers for the scored tasks; **bold** = passed. µ$/call is the measured mean cost of one helper call; $/1k is the same for 1,000 calls. "pass" counts the 13 tasks passed.

| Model | $/M in / out | µ$/call | $/1k calls | median ms | p90 ms | err | 429 | pass | tags | state | retitle | title | Codex title | recap | suggestion | tool labels | progress | commit | PR texts | branch | distill |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Ling 3.0 Flash | 0.021 / 0.063 | 11 | 0.011 | 1079 | 1380 | 0 | 0 | 8 | **5/6** | **6/6** | **3/4** | 2.7! | 3.0! | 2.5! | **3.5** | **3.6** | **3.8** | 3.0 | 3.3 | **4.5** | **3.5** |
| GPT-5 Nano | 0.050 / 0.400 | 12 | 0.012 | 480 | 1220 | 47 | 0 | unreliable | 0/6 | 0/6 | 1/4 | 1.2! | 1.0! | 1.8! | 1.0! | 1.2! | 1.0! | 1.0! | 1.7! | 3.5 | 1.5! |
| Qwen 3.7 Flash | 0.030 / 0.130 | 18 | 0.018 | 887 | 1965 | 0 | 0 | 11 | **5/6** | **6/6** | **3/4** | **3.2** | **4.2** | 3.0 | **3.3** | **3.4** | **4.0** | 3.3 | **3.7** | **4.5** | **4.0** |
| Hy4 Flash | 0.070 / 0.281 | 34 | 0.034 | 472 | 1015 | 0 | 0 | 12 | **6/6** | **6/6** | **3/4** | **3.2** | **4.3** | **4.8** | 3.0! | **4.0** | **4.2** | **4.3** | **4.0** | **4.0** | **5.0** |
| Qwen4 35B A3B | 0.024 / 0.144 | 48 | 0.048 | 423 | 886 | 1 | 0 | 11 | **6/6** | **6/6** | **4/4** | 2.2! | **3.7** | **4.0** | **3.3** | **3.4** | **3.2** | **3.7** | **5.0** | **4.2** | 3.8! |
| Ministral 8B 2512 | 0.150 / 0.150 | 55 | 0.055 | 473 | 1267 | 7 | 0 | unreliable | 6/6 | 6/6 | 2/4 | 2.8! | 1.8! | 2.5 | 3.0 | 3.4! | 3.2 | 1.0! | 1.0! | 4.8 | 2.5! |
| Mistral Small 2603 | 0.150 / 0.600 | 66 | 0.066 | 561 | 1220 | 0 | 0 | 8 | **5/6** | **6/6** | 2/4 | **3.2** | **4.0** | 2.7 | **3.7** | 3.2 | **3.5** | 2.7! | 3.3 | **4.5** | **4.0** |
| Mistral Small 3.2 24B | 0.075 / 0.200 | 68 | 0.068 | 1101 | 4252 | 0 | 0 | 8 | **5/6** | **6/6** | **3/4** | 3.0! | **3.8** | 1.5! | 2.8! | **3.6** | **3.5** | 3.3 | **3.7** | **3.8** | 3.2 |
| Inkling 2 Mini | 0.060 / 0.240 | 78 | 0.078 | 1059 | 3019 | 0 | 0 | 11 | **6/6** | **6/6** | **4/4** | 3.2! | **4.0** | 3.3 | **4.0** | **4.2** | **4.5** | **4.7** | **4.7** | **4.5** | **4.5** |
| Qwen 3.8 Flash | 0.113 / 0.382 | 82 | 0.082 | 1073 | 2046 | 0 | 0 | 11 | **6/6** | **6/6** | **4/4** | 2.5! | **4.8** | **3.8** | 2.8! | **3.4** | **4.0** | **3.7** | **3.7** | **3.8** | **3.8** |
| Gemini 2.5 Flash Lite | 0.100 / 0.400 | 82 | 0.082 | 386 | 767 | 0 | 0 | 7 | **5/6** | **6/6** | **3/4** | 2.7 | **3.8** | 3.0 | **3.3** | 3.0 | **4.2** | 2.3 | 3.0 | **4.2** | 3.2 |
| GLM 5.3 Flash | 0.105 / 0.340 | 84 | 0.084 | 574 | 978 | 0 | 0 | 13 | **6/6** | **6/6** | **3/4** | **3.2** | **3.8** | **4.8** | **4.2** | **4.2** | **4.2** | **4.0** | **4.3** | **4.2** | **4.2** |
| DeepSeek V4.1 Flash | 0.050 / 0.480 | 86 | 0.086 | 464 | 794 | 0 | 0 | 13 | **6/6** | **6/6** | **3/4** | **3.5** | **4.5** | **4.7** | **3.3** | **3.4** | **4.5** | **5.0** | **4.7** | **3.5** | **4.5** |
| Ministral 14B 2512 | 0.200 / 0.200 | 86 | 0.086 | 544 | 1603 | 6 | 0 | unreliable | 6/6 | 6/6 | 2/4 | 2.8! | 2.5 | 1.7! | 2.7! | 2.8! | 3.8 | 1.0! | 1.0! | 4.8 | 3.8 |
| Seed 2.0 Mini | 0.100 / 0.400 | 91 | 0.091 | 851 | 1469 | 0 | 0 | 6 | **6/6** | **6/6** | **3/4** | 2.5! | 2.5! | 2.8! | 3.2 | **3.6** | **4.0** | 3.0 | 3.0 | **4.8** | 2.8! |
| GPT-6 Luna (reference) | 0.100 / 0.500 | 97 | 0.097 | 533 | 977 | 0 | 0 | 11 | **6/6** | **6/6** | **3/4** | **3.5** | 3.0 | **4.2** | 3.0 | **4.0** | **3.5** | **4.3** | **4.0** | **4.2** | **5.0** |
| MiniMax M3.1 Flash | 0.075 / 0.300 | 131 | 0.131 | 869 | 1751 | 0 | 0 | 12 | **6/6** | **6/6** | **4/4** | 2.8! | **4.2** | **3.5** | **3.7** | **3.4** | **4.8** | **4.0** | **4.0** | **4.5** | **4.8** |
| Claude Haiku 5.5 (reference) | 0.100 / 0.500 | 138 | 0.138 | 568 | 1344 | 0 | 0 | 12 | **6/6** | **6/6** | **4/4** | **3.3** | **4.2** | **3.5** | 3.0! | **3.8** | **4.5** | **3.7** | **4.3** | **4.8** | **4.0** |
| MiMo V2.6 Flash | 0.140 / 0.280 | 149 | 0.149 | 633 | 1696 | 0 | 0 | 10 | **6/6** | **6/6** | 2/4 | **3.7** | **4.3** | **4.5** | **3.5** | **4.0** | **4.0** | 3.0 | 3.0 | **4.2** | **4.0** |
| Haiku 5.5 (plan, judge reference) | plan | plan | plan | 9413 | 21106 | 0 | 0 | ref | 6/6 | 5/6 | 4/4 | 3.3 | 3.5 | 4.0 | 3.5 | 3.6 | 3.5 | 4.3 | 4.7 | 4.2 | 4.0 |

- GPT-5 Nano failed on reliability: its only provider (Azure) answered 502 "high demand … exceeds the maximum usage size allowed during peak load" on 47 of 63 calls, and again on a second run; it also refuses reasoning off ("Reasoning is mandatory"). Worth a retry another day.
- Ministral 8B and 14B fail on errors: they return commit and PR texts in a shape Somnio's parser rejects ("wrote no title") on every case.
- Haiku 5.5 on the plan took 9.4 s median here (a fresh `claude -p` per call in a cloud container, 3 at a time; 1.7 s in the free run). That only marks it unreliable as a route; its grades still set the bar. Through OpenRouter the same model answers in 0.6 s.
- GLM 5.3 Flash and MiniMax M3.1 Flash can't turn reasoning off, so every call is two requests, which doubles MiniMax's cost. Inkling 2 Mini reasons a little anyway (3× the output tokens of the others).
- Mistral Small 2603 is $0.60 per million output tokens, a little over the cap; it was kept as a candidate and passes 8 tasks.

### Best quality per dollar, per task

Among models that passed the task: grade (or share right) divided by the task's measured cost per call.

| Task | Best | Next |
|---|---|---|
| Work tags | Ling 3.0 Flash (5/6, 3 µ$) | Qwen 3.7 Flash (5/6, 6 µ$), Hy4 Flash (6/6, 7 µ$) |
| Turn state | Ling 3.0 Flash (6/6, 49 µ$) | Qwen 3.7 Flash (6/6, 57 µ$) |
| Retitle | Ling 3.0 Flash (3/4, 3 µ$) | Qwen 3.7 Flash (3/4), Hy4 Flash (3/4), Qwen4 35B A3B (4/4, 11 µ$) |
| Session titles | Hy4 Flash (3.2, 14 µ$) | Qwen 3.7 Flash (3.2, 19 µ$), DeepSeek V4.1 Flash (3.5, 61 µ$) |
| Codex titles | Qwen 3.7 Flash (4.2, 6 µ$) | Hy4 Flash (4.3, 6 µ$), Qwen 3.8 Flash (4.8, 24 µ$) |
| Away recap | Hy4 Flash (4.8, 14 µ$) | Qwen4 35B A3B (4.0, 31 µ$), GLM 5.3 Flash (4.8, 45 µ$) |
| Next prompt suggestion | Ling 3.0 Flash (3.5, 5 µ$) | Qwen 3.7 Flash (3.3, 15 µ$), GLM 5.3 Flash (4.2, 56 µ$) |
| Tool group labels | Ling 3.0 Flash (3.6, 3 µ$) | Qwen 3.7 Flash (3.4, 6 µ$), Hy4 Flash (4.0, 8 µ$) |
| Subagent progress | Ling 3.0 Flash (3.8, 7 µ$) | Qwen 3.7 Flash (4.0, 10 µ$), Hy4 Flash (4.3, 13 µ$) |
| Commit messages | Hy4 Flash (4.3, 38 µ$) | Inkling 2 Mini (4.7, 91 µ$), DeepSeek V4.1 Flash (5.0, 118 µ$) |
| PR texts | Hy4 Flash (4.0, 24 µ$) | Qwen 3.7 Flash (3.7, 32 µ$), Qwen4 35B A3B (5.0, 74 µ$) |
| Branch names | Ling 3.0 Flash (4.5, 4 µ$) | Qwen 3.7 Flash (4.5, 13 µ$), Hy4 Flash (4.0, 14 µ$) |
| Memory distill | Ling 3.0 Flash (3.5, 19 µ$) | Hy4 Flash (5.0, 42 µ$), Qwen 3.7 Flash (4.0, 35 µ$) |

## Recommended paid fallback order

After the free models, before the plan and other paid keys. Hy4 Flash passes 12 of 13 tasks at $0.034 per 1,000 calls and Qwen 3.7 Flash 11 at $0.018; between them they cover every task. GLM 5.3 Flash and DeepSeek V4.1 Flash pass all 13 at about $0.085 and are the safety net. Ling 3.0 Flash is the cheapest model that passes anything, but it fails titles, recap and the PR texts, so it only leads on the short tasks.

| Task | Paid models, in order |
|---|---|
| Session titles | Hy4 Flash, Qwen 3.7 Flash, DeepSeek V4.1 Flash |
| Codex titles | Hy4 Flash, Qwen 3.7 Flash, Qwen 3.8 Flash |
| Work tags | Hy4 Flash, Ling 3.0 Flash, Qwen 3.7 Flash |
| Retitle | Qwen4 35B A3B, Hy4 Flash, Qwen 3.7 Flash |
| Next prompt suggestion | Ling 3.0 Flash, Qwen 3.7 Flash, GLM 5.3 Flash |
| Turn state | Ling 3.0 Flash, Qwen 3.7 Flash, Hy4 Flash |
| Tool group labels | Hy4 Flash, Ling 3.0 Flash, GLM 5.3 Flash |
| Subagent progress | Qwen 3.7 Flash, Hy4 Flash, Ling 3.0 Flash |
| Commit messages | Hy4 Flash, Inkling 2 Mini, DeepSeek V4.1 Flash |
| PR texts | Hy4 Flash, Qwen 3.7 Flash, Qwen4 35B A3B |
| Branch names | Ling 3.0 Flash, Qwen 3.7 Flash, Hy4 Flash |
| Memory distill | Hy4 Flash, Qwen 3.7 Flash, GLM 5.3 Flash |
| Away recap | Hy4 Flash, GLM 5.3 Flash, DeepSeek V4.1 Flash |

Away recap had no free model that passed; Hy4 Flash, GLM, DeepSeek, Luna, Haiku 5.5, MiniMax, Qwen 3.8, Qwen4 35B and MiMo all pass it here.

## Caveats

- Small sample: 3 to 6 cases per task, so a grade moves about ±0.3 between judge runs, and a single bad case (`!`) decides several fails (Hy4 Flash on suggestion); Qwen 3.7 Flash misses recap at 3.0 against a 3.5 bar.
- Grades are relative to a 20-model list, against 10 in the free run, so compare them within this table rather than with the free one.
- Cost depends on prompt length: turn state, commit, PR texts and distill send whole conversations or diffs and cost 5 to 20 times a title. The $/1k column is this benchmark's mix, not real traffic's.
- Latency is from a cloud container behind a proxy, one run, three calls at a time; OpenRouter may route a model to different providers on another day.
- Total OpenRouter spend for the whole run, trial runs included: $0.093 (key `usage` 5.6016 before, 5.6946 after). Rerun the same way as the free benchmark: `node scripts/helper-bench/run.cjs openrouter:<id>` per model plus `claude:haiku` and `openrouter:z-ai/glm-5.3-flash`, then `judge.cjs` and `score.cjs`, with `NODE_USE_ENV_PROXY=1` behind a proxy.
