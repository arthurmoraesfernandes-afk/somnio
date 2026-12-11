import { spawn } from "cross-spawn";
import os from "node:os";

import { helperAutomationOn, HELPER_PROMPT_OF, HELPER_PROMPTS, type HelperAutomationId, type HelperSettings, type HelperStatus } from "@somnio/protocol";

import { resolveCommand } from "./proc.js";

/**
 * Helper models: small, cheap models Somnio itself calls for app features (session titles, task
 * tags, quick classifications), never for the user's own sessions. Off unless settings.helpers.enabled.
 *
 * Fast LLM ("llm" setting, "auto" by default), first one set up wins:
 *   0. With OPENROUTER_API_KEY, the free OpenRouter models that passed that task in the benchmark
 *      (FREE_MODELS; settings.helpers.free false skips them).
 *   1. Locally, on the user's own plan: `claude -p --model haiku`, then `codex exec -m gpt-6-luna`
 *      (the session's own vendor first). With settings.helpers.preferPlan false these go last.
 *   2. OpenRouter (OPENROUTER_API_KEY): DeepSeek V4.1 Flash, then GLM 5.3 Flash, then Hy4 Flash (OpenRouter's own fallback list).
 *   3. Gemini API (GEMINI_API_KEY / GOOGLE_API_KEY): gemini-flash-lite-latest.
 * Or one named: "openrouter:<id>" (or a bare "vendor/model" id), "gemini:<model>", "claude:<model>", "codex:<model>".
 *
 * Classifier ("classifier" setting, "auto" by default): Gemini Decisions (gemini-decision-1), then
 * TypeSafe Jev (TYPESAFE_API_KEY, jev-latest), then the fast LLM asked to pick one option.
 * Or one named: "gemini", "jev", "llm".
 */

type Env = Record<string, string | undefined>;
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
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
};

export const OPENROUTER_FAST = ["deepseek/deepseek-v4.1-flash", "z-ai/glm-5.3-flash", "tencent/hy4-flash"];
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

const geminiKey = (env: Env) => env.GEMINI_API_KEY || env.GOOGLE_API_KEY;

async function postJson(fetcher: Fetch, url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const res = await fetcher(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const defaultFetch: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });

const defaultRun: Run = (command, args, input, env, timeoutMs = TIMEOUT * 2) =>
  new Promise((resolve, reject) => {
    const resolved = resolveCommand(command, env) ?? command;
    const child = spawn(resolved, args, {
      env: env as NodeJS.ProcessEnv,
      cwd: os.tmpdir(),
      // cross-spawn quotes arguments for .cmd shims on Windows (the empty --tools value included).
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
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
type Route = { via: "openrouter" | "gemini" | "claude" | "codex"; model: string };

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
export function llmRoutes(setting: string | undefined, env: Env, plan?: { prefer?: string }, free?: string[]): Route[] {
  const want = (setting ?? "auto").trim() || "auto";
  if (want !== "auto") {
    const r = parseRoute(want);
    return r ? [r] : [];
  }
  const head: Route[] = free?.length && env.OPENROUTER_API_KEY ? [{ via: "openrouter", model: free.join(",") }] : [];
  return [...head, ...planAndKeyed(env, plan)];
}

function planAndKeyed(env: Env, plan?: { prefer?: string }): Route[] {
  const keyed: Route[] = [];
  if (env.OPENROUTER_API_KEY) keyed.push({ via: "openrouter", model: OPENROUTER_FAST.join(",") });
  if (geminiKey(env)) keyed.push({ via: "gemini", model: GEMINI_FAST });
  const local = localRoutes(env);
  if (!plan) return [...keyed, ...local];
  if (plan.prefer === "codex") local.reverse();
  return [...local, ...keyed];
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
    if (own && own !== "auto") return llmRoutes(own, env);
    const routes = llmRoutes(s.llm, env, s.preferPlan === false ? undefined : { prefer }, this.free(id));
    if (id !== "dictation") return routes;
    // Dictation cleanup (docs/dictation-cleanup-benchmark.md): the free model, then the paid fast
    // ones. The plan CLIs only when nothing else is set up (or picked by hand): Claude Haiku
    // translated Portuguese dictation into English.
    const local = (r: Route) => r.via === "claude" || r.via === "codex";
    const cloud = routes.filter((r) => !local(r));
    return cloud.length ? cloud : routes;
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
  async ask(task: string, input: string, maxTokens = 200, prefer?: string, id?: HelperAutomationId): Promise<{ text: string; engine: string }> {
    const env = this.env();
    const routes = this.routes(env, prefer, id);
    if (!routes.length) throw new Error("No helper model: add OPENROUTER_API_KEY or GEMINI_API_KEY to the environment, or install claude or codex");
    // The task goes in the user turn with the input fenced: some fast models ignore system prompts.
    const prompt = `${task}\n\n<input>\n${input.slice(0, 20_000)}\n</input>`;
    let last: unknown;
    // A route that just failed (a CLI that isn't signed in, a key out of credit) waits its turn at the end.
    const now = Date.now();
    const order = [...routes.filter((r) => !((this.down.get(label(r)) ?? 0) > now)), ...routes.filter((r) => (this.down.get(label(r)) ?? 0) > now)];
    for (const r of order) {
      try {
        // Dictation is waited on: a slow free model hands over to the next route instead of stalling.
        const call = this.complete(r, prompt, maxTokens, env);
        const text = clean(await (id === "dictation" && order.length > 1 && r !== order[order.length - 1] ? within(call, DICTATION_ROUTE_MS + 20 * input.length) : call));
        this.down.delete(label(r));
        if (text) return { text, engine: label(r) };
        last = new Error(`${label(r)} returned nothing`);
      } catch (e) {
        // A route that was only slow for one long dictation stays in line for the other automations.
        if (routes.length > 1 && !(e instanceof SlowRoute)) this.down.set(label(r), Date.now() + ROUTE_DOWN_MS);
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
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
        const text = clean(await this.complete(r, prompt, 4000, env, timeoutMs));
        if (text) return text;
        last = new Error("No answer");
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  private async complete(r: Route, prompt: string, maxTokens: number, env: Env, timeoutMs?: number): Promise<string> {
    switch (r.via) {
      case "openrouter": {
        const models = r.model.split(",").map((m) => m.trim()).filter(Boolean);
        const ask = async (reasoning: Record<string, unknown>, headroom: number) => {
          const res = await postJson(this.fetcher, "https://openrouter.ai/api/v1/chat/completions", { Authorization: `Bearer ${env.OPENROUTER_API_KEY ?? ""}`, "X-Title": "Somnio" }, {
            ...(models.length > 1 ? { models } : { model: models[0] }),
            max_tokens: maxTokens + headroom,
            temperature: 0.2,
            reasoning,
            messages: [{ role: "user", content: prompt }],
          });
          return String(res.choices?.[0]?.message?.content ?? "");
        };
        // Reasoning off first: an "analyze..." task can spend every token thinking. Models that can't
        // turn it off (GLM 5.3 Flash) refuse that, so the retry keeps it minimal and out of the reply.
        const first = await ask({ effort: "none", exclude: true }, 400).catch(() => "");
        return first.trim() ? first : ask({ effort: "minimal", exclude: true }, 2000);
      }
      case "gemini": {
        const res = await postJson(this.fetcher, `https://generativelanguage.googleapis.com/v1beta/models/${r.model}:generateContent`, { "x-goog-api-key": geminiKey(env) ?? "" }, {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens + 400 },
        });
        return String(res.candidates?.[0]?.content?.parts?.map((p: any) => (p.thought ? "" : p.text ?? "")).join("") ?? "");
      }
      case "claude":
        // The user's own Claude Code on their plan: no tools, no MCP servers, nothing saved to history.
        return this.run("claude", ["-p", "--model", r.model, "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--output-format", "text"], prompt, env, timeoutMs);
      case "codex":
        return this.run("codex", ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-m", r.model, "-"], prompt, env, timeoutMs);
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
        if (a && ids.includes(a.choice)) return { choice: a.choice, probabilities: a.probabilities, engine: route === "gemini" ? `gemini:${GEMINI_DECISION}` : `jev:${res.model ?? JEV}` };
        throw new Error(`Unexpected answer: ${JSON.stringify(a).slice(0, 200)}`);
      } catch (e) {
        // A named classifier reports its own failure; "auto" falls back to the fast LLM.
        if ((s.classifier ?? "auto") !== "auto" || !llm.length) throw e;
      }
    }
    if (!llm.length) throw new Error("No classifier: add GEMINI_API_KEY, TYPESAFE_API_KEY or OPENROUTER_API_KEY to the environment");
    const menu = ids.map((k) => (options[k] ? `${k}: ${options[k]}` : k)).join("\n");
    const { text: reply, engine } = await this.ask(`${question}\nAnswer with exactly one of these ids and nothing else:\n${menu}`, text, 20, undefined, id);
    const lower = reply.toLowerCase();
    const choice = ids.find((k) => lower === k.toLowerCase()) ?? ids.find((k) => new RegExp(`\\b${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower));
    if (!choice) throw new Error(`${engine} answered "${reply.slice(0, 60)}"`);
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
