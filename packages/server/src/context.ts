import type { ContextCategory, ContextUsage, PlanEntry, SessionSummary, SubagentInfo, TranscriptItem } from "@somnio/protocol";

/** Rough tokens for a piece of text (about four characters per token). */
export function tokensOf(text: string | undefined): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

/** A typical cost of one image in the window. */
export const IMAGE_TOKENS = 1600;

/**
 * Best-known context window for a model id, for sessions whose agent never reported one.
 * Only a fallback: an agent's own figure always wins.
 */
export function modelWindow(model: string | undefined): number | undefined {
  const m = (model ?? "").toLowerCase();
  if (!m) return undefined;
  if (/\[1m\]|-1m\b/.test(m)) return 1_000_000;
  if (/claude|opus|sonnet|haiku|fable/.test(m)) return 200_000;
  if (/gemini/.test(m)) return 1_048_576;
  if (/gpt-4\.1/.test(m)) return 1_047_576;
  if (/codex|gpt-5|gpt-6|\bo[134]\b|o[134]-/.test(m)) return 400_000;
  if (/gpt-4o|gpt-4-turbo/.test(m)) return 128_000;
  if (/grok-4|grok-code/.test(m)) return 256_000;
  if (/grok/.test(m)) return 131_072;
  if (/kimi|moonshot/.test(m)) return 262_144;
  if (/qwen3?-coder|qwen3-max|qwen-plus/.test(m)) return 262_144;
  if (/qwen/.test(m)) return 131_072;
  if (/deepseek/.test(m)) return 128_000;
  if (/glm/.test(m)) return 200_000;
  if (/minimax/.test(m)) return 1_000_000;
  if (/mistral|devstral|codestral/.test(m)) return 128_000;
  if (/llama-4/.test(m)) return 1_000_000;
  return undefined;
}

const COMPACTED = /^(conversation|context) compacted$/i;

/**
 * Count what a transcript puts in the window, by kind. Only items after the last compaction count.
 * When the agent reported its total, the rows are fitted to it: the remainder is the agent's own
 * system prompt and tools, and a total below the count means older turns were trimmed.
 */
export function estimateContext(items: TranscriptItem[], summary: Pick<SessionSummary, "context" | "model">): ContextUsage {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "notice" && COMPACTED.test(it.text)) {
      start = i + 1;
      break;
    }
  }
  const sums = { user: 0, peers: 0, assistant: 0, thinking: 0, calls: 0, results: 0, plans: 0, images: 0 };
  for (let i = start; i < items.length; i++) {
    const it = items[i]!;
    switch (it.type) {
      case "user":
        if (it.from) sums.peers += tokensOf(it.text);
        else sums.user += tokensOf(it.text);
        sums.images += (it.images?.length ?? 0) * IMAGE_TOKENS;
        break;
      case "assistant":
        sums.assistant += tokensOf(it.text);
        break;
      case "thinking":
        sums.thinking += tokensOf(it.text);
        break;
      case "tool": {
        let input = "";
        try {
          input = it.input === undefined ? "" : typeof it.input === "string" ? it.input : JSON.stringify(it.input);
        } catch {
          /* unserializable input counts as nothing */
        }
        sums.calls += tokensOf(it.name) + tokensOf(input);
        sums.results += tokensOf(it.output);
        break;
      }
      case "plan":
        sums.plans += tokensOf(it.entries.map((e) => e.content).join("\n"));
        break;
      default:
        break;
    }
  }
  const rows: ContextCategory[] = [
    { id: "user", name: "Prompts", tokens: sums.user, kind: "used" },
    { id: "peers", name: "Session messages", tokens: sums.peers, kind: "used" },
    { id: "images", name: "Images", tokens: sums.images, kind: "used" },
    { id: "assistant", name: "Replies", tokens: sums.assistant, kind: "used" },
    { id: "thinking", name: "Thinking", tokens: sums.thinking, kind: "used" },
    { id: "tool_calls", name: "Tool calls", tokens: sums.calls, kind: "used" },
    { id: "tool_results", name: "Tool results", tokens: sums.results, kind: "used" },
    { id: "plans", name: "Plans", tokens: sums.plans, kind: "used" },
  ];
  const counted = rows.reduce((n, r) => n + r.tokens, 0);
  const reported = summary.context?.used;
  let used = counted;
  if (reported !== undefined && reported >= 0) {
    used = reported;
    if (counted > reported && counted > 0) {
      // Scaled down to the total, remainders handed out largest first so the rows sum exactly.
      const f = reported / counted;
      const exact = rows.map((r) => r.tokens * f);
      rows.forEach((r, i) => (r.tokens = Math.floor(exact[i]!)));
      let left = reported - rows.reduce((n, r) => n + r.tokens, 0);
      for (const i of exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]).map(([, i]) => i)) {
        if (left <= 0) break;
        rows[i]!.tokens++;
        left--;
      }
    } else if (reported > counted) rows.unshift({ id: "system", name: "System prompt and tools", tokens: reported - counted, kind: "used" });
  }
  const max = summary.context?.max ?? modelWindow(summary.model);
  const categories = rows.filter((r) => r.tokens > 0);
  if (max && max > used) categories.push({ id: "free_space", name: "Free", tokens: max - used, kind: "free" });
  return { used, max, model: summary.model, estimated: true, categories };
}

const clip = (t: string, n: number) => {
  const one = t.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** A subagent's tool result as a report: Claude Code's hand-back framing taken off, one short paragraph. */
export function subagentReport(output: string): string {
  let t = output.replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g, "");
  const frame = t.indexOf("[Subagent hand-back]");
  if (frame >= 0) {
    const mark = "The report follows:";
    const at = t.indexOf(mark, frame);
    const nl = t.indexOf("\n", frame);
    t = at >= 0 ? t.slice(at + mark.length) : nl >= 0 ? t.slice(nl + 1) : "";
  }
  // The trailer naming the agent id (for continuing it) is not part of the report.
  t = t.replace(/\n\s*agentId: [\s\S]*$/, "");
  return clip(t, 280);
}

/**
 * What a subagent did, from its transcript: when it worked, what it was asked, its latest step,
 * tool calls, plan and context use (the agent's own figure when it reported one, else an estimate).
 */
export function subagentStats(
  items: TranscriptItem[],
  summary: Pick<SessionSummary, "createdAt" | "updatedAt" | "status" | "context" | "model">,
): Pick<SubagentInfo, "startedAt" | "lastAt" | "context" | "task" | "latest" | "tools" | "plan"> {
  let first: number | undefined;
  let last: number | undefined;
  let task: string | undefined;
  let tools = 0;
  let plan: PlanEntry[] | undefined;
  let reply: string | undefined;
  let running: string | undefined;
  for (const it of items) {
    if (it.at) {
      if (first === undefined || it.at < first) first = it.at;
      if (last === undefined || it.at > last) last = it.at;
    }
    switch (it.type) {
      case "user":
        if (task === undefined && !it.from && it.text.trim()) task = it.text;
        break;
      case "assistant":
        if (!it.parentToolId && it.text.trim()) reply = it.text;
        break;
      case "tool":
        tools++;
        running = it.status === "running" || it.status === "pending" ? it.title || it.name : undefined;
        break;
      case "plan":
        plan = it.entries;
        break;
      default:
        break;
    }
  }
  const working = summary.status === "running" || summary.status === "starting" || summary.status === "awaiting";
  const latest = working && running ? running : reply;
  const ctx = summary.context ? { used: summary.context.used, max: summary.context.max ?? modelWindow(summary.model) } : items.length ? (({ used, max }) => ({ used, max, estimated: true }))(estimateContext(items, summary)) : undefined;
  return {
    startedAt: first ?? summary.createdAt,
    lastAt: Math.max(last ?? 0, summary.updatedAt),
    context: ctx,
    task: task ? clip(task, 2000) : undefined,
    latest: latest ? clip(latest, 280) : undefined,
    tools,
    plan,
  };
}
