import os from "node:os";

import { helperAutomationOn, HELPER_PROMPT_OF, HELPER_PROMPTS, type HelperAutomationId, type HelperSettings, type HelperStatus } from "@somnio/protocol";

import { resolveCommand, spawnPiped } from "./proc.js";

/**
 * Helper models: small, cheap models Somnio itself calls for app features (session titles, task
 * tags, quick classifications), never for the user's own sessions. Off unless settings.helpers.enabled.
 *
 * Fast LLM ("llm" setting, "auto" by default), first one set up wins:
 *   0. With OPENROUTER_API_KEY, the free OpenRouter models that passed that task in the benchmark
 *      (FREE_MODELS; settings.helpers.free false skips them).
 *   1. OpenRouter's cheap paid models (OPENROUTER_API_KEY): PAID_MODELS per task (docs/helper-models-benchmark-paid.md),
 *      always with Hy4 Flash and DeepSeek V4.1 Flash in them (about $0.03 per 1,000 calls).
 *   2. Locally, on the user's own plan: `claude -p --model haiku`, then `codex exec -m gpt-6-luna`
 *      (the session's own vendor first). With settings.helpers.preferPlan false these go last.
 *   3. The rest of OPENROUTER_FAST (GLM 5.3 Flash).
 *   4. Gemini API (GEMINI_API_KEY / GOOGLE_API_KEY): gemini-flash-lite-latest.
 * Or one named: "openrouter:<id>" (or a bare "vendor/model" id), "gemini:<model>", "claude:<model>", "codex:<model>".
 *
 * Classifier ("classifier" setting, "auto" by default): Gemini Decisions (gemini-decision-1), then
 * TypeSafe Jev (TYPESAFE_API_KEY, jev-latest), then the fast LLM asked to pick one option.
 * Or one named: "gemini", "jev", "llm".
 */

type Env = Record<string, string | undefined>;
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string>; headers?: { get(name: string): string | null } }>;
/** Runs a local command with the prompt on stdin and returns stdout. */
export type Run = (command: string, args: string[], input: string, env: Env, timeoutMs?: number) => Promise<string>;

/**
 * Free OpenRouter models per task, best first: only the ones that passed that task in Somnio's
 * benchmark (docs/helper-models-benchmark.md, 2026-12-07; rerun with scripts/helper-bench). Tasks
 * no free model passed (recap) have none. OpenRouter falls back down each list on its own.
 */
export const FREE_SUPER = "nvidia/nemotron-3.5-super-vl:free";
export const FREE_ULTRA = "nvidia/nemotron-3-ultra-550b-a55b:free";
export const FREE_LIGHTNING = "nvidia/nemotron-3.5-lightning:free";
export const FREE_MODELS: Partial<Record<HelperAutomationId, string[]>> = {
  title: [FREE_SUPER],
  topic: [FREE_SUPER, FREE_LIGHTNING, FREE_ULTRA],
  retitle: [FREE_SUPER, FREE_LIGHTNING, FREE_ULTRA],
  suggestion: [FREE_ULTRA],
  status: [FREE_SUPER, FREE_LIGHTNING, FREE_ULTRA],
  toolLabels: [FREE_SUPER, FREE_ULTRA],
  progress: [FREE_SUPER, FREE_ULTRA, FREE_LIGHTNING],
  commit: [FREE_SUPER, FREE_ULTRA],
  prTexts: [FREE_SUPER, FREE_ULTRA],
  branch: [FREE_SUPER, FREE_ULTRA, FREE_LIGHTNING],
  // docs/dictation-cleanup-benchmark.md (2026-12-11): Ultra kept every sentence and the language
  // and formatted lists; Super dropped sentences.
  dictation: [FREE_ULTRA],
  // docs/final-message-benchmark.md (2026-12-11): the only free model that kept every fact in both runs.
  final: [FREE_SUPER],
};

/**
 * The models that passed the Final Message fidelity benchmark (docs/final-message-benchmark.md;
 * rerun with scripts/helper-bench/final.cjs). Final Messages run only on these, whatever "auto"
 * would otherwise pick, unless the person names a model for that automation themselves.
 */
export const FINAL_PASSED: string[] = ["openrouter:nvidia/nemotron-3.5-super-vl:free", "openrouter:tencent/hy4-flash"];

export const OPENROUTER_FAST = ["deepseek/deepseek-v4.1-flash", "z-ai/glm-5.3-flash", "tencent/hy4-flash"];
export const HY4_FLASH = "tencent/hy4-flash";
const LING = "inclusionai/ling-3.0-flash";
const QWEN4 = "qwen/qwen4-35b-a3b";
const INKLING = "thinkingmachines/inkling-2-mini";
const QWEN_38 = "qwen/qwen3.8-flash";
const [DEEPSEEK, GLM] = OPENROUTER_FAST as [string, string];
/**
 * Cheap paid OpenRouter models per task, best first (docs/helper-models-benchmark-paid.md,
 * 2026-12-11), tried after the free ones and before the plan. Hy4 Flash and DeepSeek V4.1 Flash
 * are added to any list that lacks them; "titleCodex" is session titles in Codex's style.
 * Dictation has none: it keeps the OPENROUTER_FAST chain (docs/dictation-cleanup-benchmark.md).
 */
export const PAID_MODELS: Record<string, string[]> = {
  title: [HY4_FLASH, DEEPSEEK],
  titleCodex: [HY4_FLASH, DEEPSEEK, QWEN_38],
  topic: [HY4_FLASH, LING, DEEPSEEK],
  retitle: [QWEN4, HY4_FLASH, DEEPSEEK],
  suggestion: [LING, DEEPSEEK, GLM],
  status: [LING, DEEPSEEK, HY4_FLASH],
  toolLabels: [HY4_FLASH, LING, GLM],
  progress: [DEEPSEEK, HY4_FLASH, LING],
  commit: [HY4_FLASH, INKLING, DEEPSEEK],
  prTexts: [HY4_FLASH, DEEPSEEK, QWEN4],
  branch: [LING, DEEPSEEK, HY4_FLASH],
  recap: [HY4_FLASH, GLM, DEEPSEEK],
};
/** The paid models that go ahead of the plan for a task, and the rest of OPENROUTER_FAST that goes after it. */
export function paidModels(task?: string): { head: string[]; tail: string[] } {
  if (task === "dictation") return { head: [], tail: OPENROUTER_FAST };
  const head = [...new Set([...(PAID_MODELS[task ?? ""] ?? []), HY4_FLASH, DEEPSEEK])];
  return { head, tail: OPENROUTER_FAST.filter((m) => !head.includes(m)) };
}
export const GEMINI_FAST = "gemini-flash-lite-latest";
export const CLAUDE_FAST = "haiku";
export const CODEX_FAST = "gpt-6-luna";
export const GEMINI_DECISION = "gemini-decision-1";
export const JEV = "jev-latest";

const TIMEOUT = 30_000;
/** How long dictation cleanup waits on one route before trying the next. */
const DICTATION_ROUTE_MS = 4_000;

class SlowRoute extends Error {}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new SlowRoute(`No answer in ${Math.round(ms / 1000)} s`)), ms);
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });
}
/** How long a route that failed goes to the back of the line. */
const ROUTE_DOWN_MS = 10 * 60_000;
/**
 * How long a free route is waited on before the next route gets the call. Free models answer in
 * about a second; one that is down or queued upstream can hold the connection open far longer.
 */
const FREE_ROUTE_MS = 15_000;

const geminiKey = (env: Env) => env.GEMINI_API_KEY || env.GOOGLE_API_KEY;

/** OpenRouter's free-model daily cap ran out; it is shared by every `:free` model until `until` (epoch ms). */
class FreeCapReached extends Error {
  constructor(readonly until: number, detail: string) {
    super(`429 ${detail}`);
  }
}

/** The next 00:00 UTC, when the free daily cap resets if the response gives no time. */
function nextUtcMidnight(now: number): number {
  return Math.floor(now / 86_400_000) * 86_400_000 + 86_400_000;
}

/** An `X-RateLimit-Reset` value (epoch milliseconds, or seconds) as epoch ms, if it is a time in the future. */
function resetTime(raw: unknown, now: number): number | undefined {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const ms = n < 1e11 ? n * 1000 : n;
  // A reset more than a day out is not believable: free caps are daily.
  return ms > now && ms <= now + 2 * 86_400_000 ? ms : undefined;
}

function freeCap(res: { status: number; headers?: { get(name: string): string | null } }, text: string): FreeCapReached | undefined {
  if (res.status !== 429 || !/openrouter_free_tier_daily|free-models-per-day/.test(text)) return undefined;
  const now = Date.now();
  let inBody: unknown;
  try {
    const h = JSON.parse(text)?.error?.metadata?.headers ?? {};
    inBody = h["X-RateLimit-Reset"] ?? h["x-ratelimit-reset"];
  } catch {
    // Not JSON: the header or midnight decides.
  }
  const until = resetTime(res.headers?.get("X-RateLimit-Reset"), now) ?? resetTime(inBody, now) ?? nextUtcMidnight(now);
  return new FreeCapReached(until, text.slice(0, 300));
}

/** An HTTP error from a helper API, or one OpenRouter put in a 200 response's body. */
class HttpError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`${status} ${detail}`);
  }
}

async function postJson(fetcher: Fetch, url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const res = await fetcher(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw freeCap(res, text) ?? new HttpError(res.status, text.slice(0, 300));
  return JSON.parse(text);
}

/**
 * The error OpenRouter reports inside a 200 response. Once a request is dispatched the 200 is sent,
 * so a provider that is rate limited, overloaded or unavailable (after OpenRouter's own fallbacks)
 * comes back as `{"error": {...}}` or a choice with finish_reason "error", not as an HTTP status.
 */
function bodyError(res: any): Error | undefined {
  const choice = res?.choices?.[0];
  const err = res?.error ?? choice?.error ?? (choice?.finish_reason === "error" && !choice?.message?.content ? { message: "finish_reason error" } : undefined);
  if (!err) return undefined;
  const status = Number(err.code) || 502;
  const detail = JSON.stringify(err).slice(0, 300);
  return freeCap({ status }, detail) ?? new HttpError(status, detail);
}

/** A route made only of free OpenRouter models. */
const isFree = (r: Route) => r.via === "openrouter" && r.model.split(",").every((m) => m.trim().endsWith(":free"));

const defaultFetch: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });

const defaultRun: Run = (command, args, input, env, timeoutMs = TIMEOUT * 2) =>
  new Promise((resolve, reject) => {
    const resolved = resolveCommand(command, env) ?? command;
    // cross-spawn quotes arguments for .cmd shims on Windows (the empty --tools value included).
    const child = spawnPiped(resolved, args, { env, cwd: os.tmpdir() });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split(/\r?\n/).slice(-3).join("\n") || `${command} exited with ${code}`));
    });
    // A child that exits without reading stdin would otherwise raise EPIPE on the server.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });

/** One way to reach a fast LLM: "openrouter:<id>", "gemini:<model>", "claude:<model>" or "codex:<model>". */
export type Route = { via: "openrouter" | "gemini" | "claude" | "codex"; model: string };

function parseRoute(spec: string): Route | null {
  const m = /^(openrouter|gemini|claude|codex):(.+)$/.exec(spec.trim());
  if (m) return { via: m[1] as Route["via"], model: m[2]!.trim() };
  if (spec.includes("/")) return { via: "openrouter", model: spec.trim() };
  return null;
}

/**
 * The routes "auto" tries, in order, given what this machine has. `free` models (on OpenRouter)
 * go first: they cost nothing, answer in about half a second and spend no plan quota. With `plan`
 * the small models on the user's own plans (Claude Code, Codex) come next, `prefer`'s vendor ahead
 * of the other; paid API keys (OpenRouter, Gemini) follow.
 */
export function llmRoutes(setting: string | undefined, env: Env, plan?: { prefer?: string }, free?: string[], task?: string): Route[] {
  const want = (setting ?? "auto").trim() || "auto";
  if (want !== "auto") {
    const r = parseRoute(want);
    return r ? [r] : [];
  }
  const head: Route[] = free?.length && env.OPENROUTER_API_KEY ? [{ via: "openrouter", model: free.join(",") }] : [];
  return [...head, ...planAndKeyed(env, plan, task)];
}

/** OpenRouter takes a short fallback list per request, so a long one goes out as several routes. */
function openrouterRoutes(models: string[]): Route[] {
  const out: Route[] = [];
  for (let i = 0; i < models.length; i += 3) out.push({ via: "openrouter", model: models.slice(i, i + 3).join(",") });
  return out;
}

function planAndKeyed(env: Env, plan?: { prefer?: string }, task?: string): Route[] {
  const { head, tail } = paidModels(task);
  const cheap = env.OPENROUTER_API_KEY ? openrouterRoutes(head) : [];
  const keyed: Route[] = env.OPENROUTER_API_KEY ? openrouterRoutes(tail) : [];
  if (geminiKey(env)) keyed.push({ via: "gemini", model: GEMINI_FAST });
  const local = localRoutes(env);
  if (!plan) return [...cheap, ...keyed, ...local];
  if (plan.prefer === "codex") local.reverse();
  return [...cheap, ...local, ...keyed];
}

/** The local small models, on the user's own plan: Claude Code's Haiku, then Codex's Luna. */
export function localRoutes(env: Env): Route[] {
  const out: Route[] = [];
  if (resolveCommand("claude", env)) out.push({ via: "claude", model: CLAUDE_FAST });
  if (resolveCommand("codex", env)) out.push({ via: "codex", model: CODEX_FAST });
  return out;
}

export function classifierRoute(setting: string | undefined, env: Env, llm: Route[]): "gemini" | "jev" | "llm" | null {
  const want = (setting ?? "auto").trim() || "auto";
  if (want === "gemini" || want === "jev" || want === "llm") return want;
  if (geminiKey(env)) return "gemini";
  if (env.TYPESAFE_API_KEY) return "jev";
  return llm.length ? "llm" : null;
}

/** Routes cut down to the models that passed the Final Message fidelity benchmark. */
export function passedOnly(routes: Route[], passed: string[] = FINAL_PASSED): Route[] {
  const ok = new Set(passed);
  const out: Route[] = [];
  for (const r of routes) {
    if (r.via !== "openrouter") {
      if (ok.has(`${r.via}:${r.model}`)) out.push(r);
      continue;
    }
    const models = r.model.split(",").map((m) => m.trim()).filter((m) => ok.has(`openrouter:${m}`));
    if (models.length && !out.some((o) => o.via === "openrouter" && o.model === models.join(","))) out.push({ via: "openrouter", model: models.join(",") });
  }
  return out;
}

const label = (r: Route) => `${r.via}:${r.via === "openrouter" ? r.model.split(",")[0] : r.model}`;

export interface Classification {
  choice: string;
  /** Probability per option where the engine gives them. */
  probabilities?: Record<string, number>;
  engine: string;
}

export class Helpers {
  /** Routes that failed lately, until when they go last. */
  private readonly down = new Map<string, number>();
  /** Until when OpenRouter's shared free daily cap is spent (epoch ms): no `:free` route is tried before then. */
  private freeUntil = 0;

  constructor(
    private readonly settings: () => HelperSettings | undefined,
    private readonly env: () => Env,
    private readonly fetcher: Fetch = defaultFetch,
    private readonly run: Run = defaultRun
  ) {}

  enabled(): boolean {
    return this.settings()?.enabled === true;
  }

  /** Whether helper models are on and this automation's own switch is (its default when unset). */
  automation(id: HelperAutomationId): boolean {
    return helperAutomationOn(this.settings(), id);
  }

  /** The prompt an automation runs with: the user's own, else the vendor's. */
  prompt(id: HelperAutomationId): string {
    const own = this.settings()?.prompts?.[id]?.trim();
    if (own) return own;
    if (id === "title" && this.settings()?.titleStyle === "codex") return HELPER_PROMPTS.titleCodex;
    return HELPER_PROMPTS[HELPER_PROMPT_OF[id]];
  }

  private routes(env: Env, prefer?: string, id?: HelperAutomationId): Route[] {
    const s = this.settings() ?? {};
    const own = id ? s.models?.[id]?.trim() : undefined;
    if (own && own !== "auto") return this.uncapped(llmRoutes(own, env));
    const task = id === "title" && s.titleStyle === "codex" ? "titleCodex" : id;
    const routes = this.uncapped(llmRoutes(s.llm, env, s.preferPlan === false ? undefined : { prefer }, this.free(id), task));
    if (id === "final") return passedOnly(routes);
    if (id !== "dictation") return routes;
    // Dictation cleanup (docs/dictation-cleanup-benchmark.md): the free model, then the paid fast
    // ones. The plan CLIs only when nothing else is set up (or picked by hand): Claude Haiku
    // translated Portuguese dictation into English.
    const local = (r: Route) => r.via === "claude" || r.via === "codex";
    const cloud = routes.filter((r) => !local(r));
    return cloud.length ? cloud : routes;
  }

  /** Whether the free daily cap is spent right now. */
  private freeCapped(): boolean {
    return this.freeUntil > Date.now();
  }

  /** `routes` without the free ones while OpenRouter's shared free cap is spent. */
  private uncapped(routes: Route[]): Route[] {
    return this.freeCapped() ? routes.filter((r) => !isFree(r)) : routes;
  }

  /** Whether a helper model may write Final Messages now: helpers and the automation on, and a passing model set up. */
  canFinal(prefer?: string): boolean {
    return this.automation("final") && this.routes(this.env(), prefer, "final").length > 0;
  }

  /** The free models that passed task `id`, unless the settings turn free models off. */
  private free(id?: HelperAutomationId): string[] | undefined {
    return id && this.settings()?.free !== false ? FREE_MODELS[id] : undefined;
  }

  status(): HelperStatus {
    const s = this.settings() ?? {};
    const env = this.env();
    // As session titles see it: free models first where one passed.
    const llm = this.routes(env, undefined, "title");
    // As work tags see it.
    const tags = this.routes(env, undefined, "topic");
    const cls = this.classifierFor(tags, "topic");
    return {
      enabled: s.enabled === true,
      llm: llm.map(label),
      classifier: cls === "gemini" ? `gemini:${GEMINI_DECISION}` : cls === "jev" ? `jev:${JEV}` : cls === "llm" && tags[0] ? label(tags[0]) : null,
      ...(this.failures.size ? { failed: Object.fromEntries(this.failures) } : {}),
    };
  }

  /** The classifier "auto" picks: a free model that passed this classification goes ahead of the paid ones. */
  private classifierFor(llm: Route[], id?: HelperAutomationId): ReturnType<typeof classifierRoute> {
    const s = this.settings() ?? {};
    const free = this.free(id);
    const freeFirst = (s.classifier ?? "auto").trim() === "auto" && !!free && llm[0]?.model === free.join(",");
    return freeFirst ? "llm" : classifierRoute(s.classifier, this.env(), llm);
  }

  /** One short completion from the first fast LLM that answers. `task` says what to do with `input`. */
  async ask(task: string, input: string, maxTokens = 200, prefer?: string, id?: HelperAutomationId): Promise<{ text: string; engine: string; costUsd?: number }> {
    const env = this.env();
    const routes = this.routes(env, prefer, id);
    if (!routes.length && this.freeCapped()) throw this.failed(id, `OpenRouter's free daily cap is spent until ${new Date(this.freeUntil).toISOString()}, and no paid helper model is set up`);
    if (!routes.length) throw this.failed(id, id === "final" ? "No helper model that passed the Final Message fidelity benchmark is set up" : "No helper model: add OPENROUTER_API_KEY or GEMINI_API_KEY to the environment, or install claude or codex");
    // The task goes in the user turn with the input fenced: some fast models ignore system prompts.
    const prompt = `${task}\n\n<input>\n${input.slice(0, 20_000)}\n</input>`;
    let last: unknown;
    // A route that just failed (a CLI that isn't signed in, a key out of credit) waits its turn at the end.
    const now = Date.now();
    const order = [...routes.filter((r) => !((this.down.get(label(r)) ?? 0) > now)), ...routes.filter((r) => (this.down.get(label(r)) ?? 0) > now)];
    for (const r of order) {
      if (isFree(r) && this.freeCapped()) {
        last ??= new Error(`OpenRouter's free daily cap is spent until ${new Date(this.freeUntil).toISOString()}`);
        continue;
      }
      try {
        // Dictation is waited on: a slow free model hands over to the next route instead of stalling.
        // So is any free route with another behind it: a free model that is down can hang for a long time.
        const call = this.complete(r, prompt, maxTokens, env);
        const notLast = order.length > 1 && r !== order[order.length - 1];
        const budget = !notLast ? undefined : id === "dictation" ? DICTATION_ROUTE_MS + 20 * input.length : isFree(r) ? FREE_ROUTE_MS : undefined;
        const got = await (budget ? within(call, budget) : call);
        const text = clean(got.text);
        this.down.delete(label(r));
        if (text) return this.ok(id, { text, engine: id === "final" && got.model ? `${r.via}:${got.model}` : label(r), ...(got.costUsd ? { costUsd: got.costUsd } : {}) });
        last = new Error(`${label(r)} returned nothing`);
      } catch (e) {
        if (e instanceof FreeCapReached) {
          // One cap for every free model: none is tried again until it resets, whichever route hit it.
          this.freeUntil = Math.max(this.freeUntil, e.until);
          last = e;
          continue;
        }
        // A route that was only slow for one long dictation stays in line for the other automations.
        if (routes.length > 1 && !(e instanceof SlowRoute && id === "dictation")) {
          if (!((this.down.get(label(r)) ?? 0) > Date.now())) console.warn(`[somnio] helper route ${label(r)} failed${id ? ` (${id})` : ""}, trying the next: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400));
          this.down.set(label(r), Date.now() + ROUTE_DOWN_MS);
        }
        last = e;
      }
    }
    throw this.failed(id, last ?? "No helper model answered");
  }

  /** A task's last failure, kept until it next succeeds (shown in the settings). */
  private readonly failures = new Map<HelperAutomationId, string>();

  private ok<T>(id: HelperAutomationId | undefined, v: T): T {
    if (id) this.failures.delete(id);
    return v;
  }

  private failed(id: HelperAutomationId | undefined, e: unknown): Error {
    const err = e instanceof Error ? e : new Error(String(e));
    if (id) this.failures.set(id, err.message.slice(0, 300));
    return err;
  }

  /**
   * A longer completion from a small model on the user's own plan, run locally: Claude Code's
   * Haiku, then Codex's Luna. For app features the person starts themselves (the system prompt
   * agent), so it does not need helper models turned on.
   */
  async local(prompt: string, timeoutMs = 180_000): Promise<string> {
    const env = this.env();
    const routes = localRoutes(env);
    if (!routes.length) throw new Error("Install Claude Code or Codex to use this");
    let last: unknown;
    for (const r of routes) {
      try {
        const text = clean((await this.complete(r, prompt, 4000, env, timeoutMs)).text);
        if (text) return text;
        last = new Error("No answer");
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  /** One completion on one route: the text, the model that wrote it (OpenRouter picks down a list) and what it cost. */
  private async complete(r: Route, prompt: string, maxTokens: number, env: Env, timeoutMs?: number): Promise<{ text: string; model?: string; costUsd?: number }> {
    switch (r.via) {
      case "openrouter": {
        const models = r.model.split(",").map((m) => m.trim()).filter(Boolean);
        let cost = 0;
        const ask = async (reasoning: Record<string, unknown>, headroom: number) => {
          const res = await postJson(this.fetcher, "https://openrouter.ai/api/v1/chat/completions", { Authorization: `Bearer ${env.OPENROUTER_API_KEY ?? ""}`, "X-Title": "Somnio" }, {
            ...(models.length > 1 ? { models } : { model: models[0] }),
            max_tokens: maxTokens + headroom,
            temperature: 0.2,
            reasoning,
            usage: { include: true },
            messages: [{ role: "user", content: prompt }],
          });
          const failed = bodyError(res);
          if (failed) throw failed;
          cost += Number(res?.usage?.cost) || 0;
          return { text: String(res.choices?.[0]?.message?.content ?? ""), model: typeof res?.model === "string" ? res.model : undefined };
        };
        // Reasoning off first: an "analyze..." task can spend every token thinking. Models that can't
        // turn it off (GLM 5.3 Flash) refuse that with a 400, so the retry keeps it minimal and out of
        // the reply. Any other failure (rate limit, provider down, no credit, timeout) is the route's:
        // the next route gets the call at once instead of a second request here.
        const first = await ask({ effort: "none", exclude: true }, 400).catch((e) => {
          if (e instanceof HttpError && e.status === 400) return { text: "", model: undefined };
          throw e;
        });
        const got = first.text.trim() ? first : await ask({ effort: "minimal", exclude: true }, 2000);
        return { ...got, costUsd: cost };
      }
      case "gemini": {
        const res = await postJson(this.fetcher, `https://generativelanguage.googleapis.com/v1beta/models/${r.model}:generateContent`, { "x-goog-api-key": geminiKey(env) ?? "" }, {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens + 400 },
        });
        const u = res.usageMetadata ?? {};
        // Flash-Lite's list price, as memory.ts counts it.
        const costUsd = ((Number(u.promptTokenCount) || 0) * 0.1 + (Number(u.candidatesTokenCount) || 0) * 0.4) / 1e6;
        return { text: String(res.candidates?.[0]?.content?.parts?.map((p: any) => (p.thought ? "" : p.text ?? "")).join("") ?? ""), costUsd };
      }
      case "claude":
        // The user's own Claude Code on their plan: no tools, no MCP servers, nothing saved to history.
        return { text: await this.run("claude", ["-p", "--model", r.model, "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--output-format", "text"], prompt, env, timeoutMs) };
      case "codex":
        return { text: await this.run("codex", ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-m", r.model, "-"], prompt, env, timeoutMs) };
    }
  }

  /** Pick one of `options` (id -> description, "" when the id says it) for `input`. */
  async classify(question: string, input: string, options: Record<string, string>, id?: HelperAutomationId): Promise<Classification> {
    const ids = Object.keys(options);
    if (ids.length < 2) throw new Error("A classification needs at least two options");
    const env = this.env();
    const s = this.settings() ?? {};
    const llm = this.routes(env, undefined, id);
    const route = this.classifierFor(llm, id);
    const text = input.slice(0, 20_000);
    if (route === "gemini" || route === "jev") {
      try {
        const res =
          route === "gemini"
            ? await postJson(this.fetcher, "https://generativelanguage.googleapis.com/v1beta/decisions", { "x-goog-api-key": geminiKey(env) ?? "" }, { model: GEMINI_DECISION, input: text, questions: { q: { type: "choice", instructions: question, criteria: options } } })
            : await postJson(this.fetcher, "https://api.typesafe.ai/v1/systemone", { Authorization: `Bearer ${env.TYPESAFE_API_KEY ?? ""}` }, { model: JEV, state: text, questions: { q: { type: "choice", instructions: question, criteria: Object.fromEntries(ids.map((k) => [k, options[k] || null])) } } });
        const a = res.answers?.q;
        if (a && ids.includes(a.choice)) return this.ok(id, { choice: a.choice, probabilities: a.probabilities, engine: route === "gemini" ? `gemini:${GEMINI_DECISION}` : `jev:${res.model ?? JEV}` });
        throw new Error(`Unexpected answer: ${JSON.stringify(a).slice(0, 200)}`);
      } catch (e) {
        // A named classifier reports its own failure; "auto" falls back to the fast LLM.
        if ((s.classifier ?? "auto") !== "auto" || !llm.length) throw this.failed(id, e);
      }
    }
    if (!llm.length) throw this.failed(id, "No classifier: add GEMINI_API_KEY, TYPESAFE_API_KEY or OPENROUTER_API_KEY to the environment");
    const menu = ids.map((k) => (options[k] ? `${k}: ${options[k]}` : k)).join("\n");
    const { text: reply, engine } = await this.ask(`${question}\nAnswer with exactly one of these ids and nothing else:\n${menu}`, text, 20, undefined, id);
    const lower = reply.toLowerCase();
    const choice = ids.find((k) => lower === k.toLowerCase()) ?? ids.find((k) => new RegExp(`\\b${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower));
    if (!choice) throw this.failed(id, `${engine} answered "${reply.slice(0, 60)}"`);
    return { choice, engine };
  }

  /** A short title for a session from its first prompt, in the vendor style the settings pick. */
  async title(prompt: string, prefer?: string): Promise<string> {
    const lang = "Write the title in the predominant language of the session \u2014 a stray word or code token in another language doesn't change it, and neither does the English of these instructions.";
    const { text } = await this.ask(`${this.prompt("title")}\n\n${lang}`, prompt.slice(0, 4000), 60, prefer, "title");
    const json = parseJson(text);
    const title = typeof json?.title === "string" ? json.title : text.split(/\r?\n/)[0]!;
    return title.replace(/^["'`*#\s]+|["'`*.\s]+$/g, "").slice(0, 80);
  }

  /**
   * A transcript label for a batch of tool calls, the way Claude Code labels them for its apps.
   * With the prompt Claude Code uses (tool_use_summary_generation). Plan models come first unless
   * the settings turn that off; a fast LLM named in the settings is used instead.
   */
  async toolSummary(calls: string[], prefer?: string): Promise<string> {
    const { text } = await this.ask(this.prompt("toolLabels"), `Tools completed:\n\n${calls.join("\n").slice(0, 6000)}\n\nLabel:`, 30, prefer, "toolLabels");
    return text.split(/\r?\n/)[0]!.replace(/^["'`*#\s-]+|["'`*.\s]+$/g, "").slice(0, 80);
  }

  /**
   * Dictated text without filler words and speech habits, punctuated, in the language spoken. The
   * raw text comes back when the "dictation" automation is off, no model answers, or the reply is
   * not a cleanup of it (a model that answered the dictation instead of cleaning it).
   */
  async dictation(raw: string, words: string[] = []): Promise<{ text: string; engine: string }> {
    const text = raw.trim();
    if (!text || !this.automation("dictation")) return { text, engine: "" };
    const count = (s: string) => s.split(/\s+/).filter(Boolean).length;
    try {
      const hint = words.length ? `\n\nSpell these names this way when the text means them (speech models mishear them, e.g. "Cloud" for Claude): ${words.join(", ")}.` : "";
      const r = await this.ask(this.prompt("dictation") + hint, text, Math.min(4000, 60 + Math.ceil(text.length / 2)), undefined, "dictation");
      const out = r.text.replace(/^<input>\s*|\s*<\/input>$/g, "").replace(/^"([\s\S]*)"$/, "$1").trim();
      const n = count(out);
      const m = count(text);
      if (!out || n > m * 1.3 + 8 || n < m * 0.3) return { text, engine: "" };
      return { text: out, engine: r.engine };
    } catch {
      return { text, engine: "" };
    }
  }

  /** The kind of work a session's first prompt asks for (one of TOPICS). */
  async topic(prompt: string): Promise<string> {
    return (await this.classify(this.prompt("topic"), prompt.slice(0, 8000), TOPICS, "topic")).choice;
  }
}

/** Task kinds a session can be tagged with, for filtering and grouping. */
export const TOPICS: Record<string, string> = {
  bugfix: "fix a bug, error, failing test or broken behaviour",
  feature: "build or add new functionality",
  refactor: "restructure, clean up or simplify existing code",
  question: "answer a question or explain something, no changes",
  research: "investigate, compare options or gather information",
  review: "review code, a PR or a design",
  docs: "write or update documentation or text",
  ops: "build, deploy, release, configure, CI, dependencies or environment",
  design: "UI, UX, visuals or styling",
  other: "",
};

/** The first JSON object in a reply (models wrap it in fences or prose now and then). */
export function parseJson(text: string): any {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

function clean(s: string): string {
  // Drop a reasoning block some models inline into the reply.
  return s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}
