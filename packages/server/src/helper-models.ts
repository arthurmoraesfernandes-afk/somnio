import { spawn } from "cross-spawn";
import os from "node:os";

import type { HelperSettings, HelperStatus } from "@somnio/protocol";

import { resolveCommand } from "./proc.js";

/**
 * Helper models: small, cheap models Somnio itself calls for app features (session titles, task
 * tags, quick classifications), never for the user's own sessions. Off unless settings.helpers.enabled.
 *
 * Fast LLM ("llm" setting, "auto" by default), first one set up wins:
 *   1. OpenRouter (OPENROUTER_API_KEY): DeepSeek V4.1 Flash, then GLM 5.3 Flash, then Hy4 Flash (OpenRouter's own fallback list).
 *   2. Gemini API (GEMINI_API_KEY / GOOGLE_API_KEY): gemini-flash-lite-latest.
 *   3. Locally, on the user's own plan: `claude -p --model haiku`, then `codex exec -m gpt-6-luna`.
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

export const OPENROUTER_FAST = ["deepseek/deepseek-v4.1-flash", "z-ai/glm-5.3-flash", "tencent/hy4-flash"];
export const GEMINI_FAST = "gemini-flash-lite-latest";
export const CLAUDE_FAST = "haiku";
export const CODEX_FAST = "gpt-6-luna";
export const GEMINI_DECISION = "gemini-decision-1";
export const JEV = "jev-latest";

const TIMEOUT = 30_000;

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

/** The routes "auto" tries, in order, given what this machine has. */
export function llmRoutes(setting: string | undefined, env: Env): Route[] {
  const want = (setting ?? "auto").trim() || "auto";
  if (want !== "auto") {
    const r = parseRoute(want);
    return r ? [r] : [];
  }
  const out: Route[] = [];
  if (env.OPENROUTER_API_KEY) out.push({ via: "openrouter", model: OPENROUTER_FAST.join(",") });
  if (geminiKey(env)) out.push({ via: "gemini", model: GEMINI_FAST });
  if (resolveCommand("claude", env)) out.push({ via: "claude", model: CLAUDE_FAST });
  if (resolveCommand("codex", env)) out.push({ via: "codex", model: CODEX_FAST });
  return out;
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
  constructor(
    private readonly settings: () => HelperSettings | undefined,
    private readonly env: () => Env,
    private readonly fetcher: Fetch = defaultFetch,
    private readonly run: Run = defaultRun
  ) {}

  enabled(): boolean {
    return this.settings()?.enabled === true;
  }

  status(): HelperStatus {
    const s = this.settings() ?? {};
    const env = this.env();
    const llm = llmRoutes(s.llm, env);
    const cls = classifierRoute(s.classifier, env, llm);
    return {
      enabled: s.enabled === true,
      llm: llm.map(label),
      classifier: cls === "gemini" ? `gemini:${GEMINI_DECISION}` : cls === "jev" ? `jev:${JEV}` : cls === "llm" && llm[0] ? label(llm[0]) : null,
    };
  }

  /** One short completion from the first fast LLM that answers. `task` says what to do with `input`. */
  async ask(task: string, input: string, maxTokens = 200, routes = llmRoutes(this.settings()?.llm, this.env())): Promise<{ text: string; engine: string }> {
    const env = this.env();
    if (!routes.length) throw new Error("No helper model: add OPENROUTER_API_KEY or GEMINI_API_KEY to the environment, or install claude or codex");
    // The task goes in the user turn with the input fenced: some fast models ignore system prompts.
    const prompt = `${task}\n\n<input>\n${input.slice(0, 20_000)}\n</input>`;
    let last: unknown;
    for (const r of routes) {
      try {
        const text = clean(await this.complete(r, prompt, maxTokens, env));
        if (text) return { text, engine: label(r) };
        last = new Error(`${label(r)} returned nothing`);
      } catch (e) {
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
        const res = await postJson(this.fetcher, "https://openrouter.ai/api/v1/chat/completions", { Authorization: `Bearer ${env.OPENROUTER_API_KEY ?? ""}`, "X-Title": "Somnio" }, {
          ...(models.length > 1 ? { models } : { model: models[0] }),
          max_tokens: maxTokens + 400,
          temperature: 0.2,
          // Some fast models (GLM 5.3 Flash) can't turn reasoning off; keep it minimal and out of the reply.
          reasoning: { effort: "minimal", exclude: true },
          messages: [{ role: "user", content: prompt }],
        });
        return String(res.choices?.[0]?.message?.content ?? "");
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
  async classify(question: string, input: string, options: Record<string, string>): Promise<Classification> {
    const ids = Object.keys(options);
    if (ids.length < 2) throw new Error("A classification needs at least two options");
    const env = this.env();
    const s = this.settings() ?? {};
    const llm = llmRoutes(s.llm, env);
    const route = classifierRoute(s.classifier, env, llm);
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
    const { text: reply, engine } = await this.ask(`${question}\nAnswer with exactly one of these ids and nothing else:\n${menu}`, text, 20);
    const lower = reply.toLowerCase();
    const choice = ids.find((k) => lower === k.toLowerCase()) ?? ids.find((k) => new RegExp(`\\b${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower));
    if (!choice) throw new Error(`${engine} answered "${reply.slice(0, 60)}"`);
    return { choice, engine };
  }

  /** A 3-6 word title for a session from its first prompt. */
  async title(prompt: string): Promise<string> {
    const { text } = await this.ask(
      "Write a title for the coding-agent session this first message starts. 3 to 6 words, sentence case, in the message's own language, naming the goal. No quotes, no trailing period. Reply with the title only.",
      prompt.slice(0, 4000),
      40
    );
    return text.split(/\r?\n/)[0]!.replace(/^["'`*#\s]+|["'`*.\s]+$/g, "").slice(0, 80);
  }

  /**
   * A transcript label for a batch of tool calls, the way Claude Code labels them for its apps.
   * The user's plan comes first (Claude Code's Haiku, Codex's Luna), then a cheap OpenRouter model;
   * a fast LLM named in the settings is used instead.
   */
  async toolSummary(calls: string[]): Promise<string> {
    const env = this.env();
    const named = (this.settings()?.llm ?? "auto").trim();
    const routes = named && named !== "auto" ? llmRoutes(named, env) : [...localRoutes(env), ...(env.OPENROUTER_API_KEY ? [{ via: "openrouter" as const, model: OPENROUTER_FAST.join(",") }] : []), ...(geminiKey(env) ? [{ via: "gemini" as const, model: GEMINI_FAST }] : [])];
    const { text } = await this.ask(TOOL_SUMMARY_TASK, calls.join("\n").slice(0, 6000), 30, routes);
    return text.split(/\r?\n/)[0]!.replace(/^["'`*#\s-]+|["'`*.\s]+$/g, "").slice(0, 80);
  }

  /** The kind of work a session's first prompt asks for (one of TOPICS). */
  async topic(prompt: string): Promise<string> {
    return (await this.classify("What kind of work does this message ask a coding agent to do?", prompt.slice(0, 8000), TOPICS)).choice;
  }
}

/** Modeled on the label Claude Code writes for each batch of tool calls (tool use summaries). */
export const TOOL_SUMMARY_TASK =
  "Write a short label describing what these tool calls by a coding agent accomplished. It appears as a single collapsed row in a transcript and truncates around 40 characters, so think git commit subject, not sentence. " +
  "Use the past tense and keep the most distinctive noun; drop articles, connectors and long paths first. " +
  "Examples: Searched in auth/, Fixed NPE in UserService, Created signup endpoint, Read config.json, Ran failing tests, Inspected pending DECISIONS diff. Reply with the label only.";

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

function clean(s: string): string {
  // Drop a reasoning block some models inline into the reply.
  return s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}
