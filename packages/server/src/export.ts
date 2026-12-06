import type { SessionSummary, TranscriptItem } from "@somnio/protocol";

const MAX_OUTPUT = 4000;

/** A fence longer than any backtick run in the text, so the content can't close it. */
function fence(text: string, lang = ""): string {
  const longest = (text.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 2);
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${text.replace(/\n$/, "")}\n${f}`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

function clip(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… (${text.length - MAX_OUTPUT} more characters)` : text;
}

function inputText(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

/** The conversation as Markdown: prompts, replies, tool calls (input and clipped output), plans, prompts answered and results. */
export function toMarkdown(s: SessionSummary, items: TranscriptItem[], agentName: string): string {
  const out: string[] = [`# ${s.title || "Session"}`, ""];
  const meta = [
    ["Agent", agentName],
    ["Model", s.model],
    ["Folder", s.cwd],
    ["Started", new Date(s.createdAt).toISOString()],
    ["Session", s.nativeId ?? s.id],
  ].filter(([, v]) => v);
  for (const [k, v] of meta) out.push(`- **${k}:** ${v}`);
  out.push("");
  for (const it of items) {
    switch (it.type) {
      case "user":
        out.push(it.from ? `## ${it.from.title || it.from.agentId}` : "## User", "", it.text, "");
        if (it.images?.length) out.push(`_${it.images.length} image(s)_`, "");
        break;
      case "assistant":
        if (it.parentToolId) break;
        out.push("## Assistant", "", it.text, "");
        break;
      case "thinking":
        if (it.parentToolId || !it.text.trim()) break;
        out.push("<details><summary>Thinking</summary>", "", it.text, "", "</details>", "");
        break;
      case "tool": {
        if (it.parentToolId) break;
        out.push(`**${it.title || it.name}**${it.status === "error" ? " (failed)" : ""}`, "");
        for (const d of it.diff ?? []) {
          const body = [...(d.oldText ? d.oldText.replace(/\n$/, "").split("\n").map((l) => `-${l}`) : []), ...d.newText.replace(/\n$/, "").split("\n").map((l) => `+${l}`)].join("\n");
          out.push(`\`${d.path}\``, "", fence(clip(body), "diff"), "");
        }
        const input = inputText(it.input);
        if (input && !it.diff?.length) out.push(fence(clip(input), typeof it.input === "string" ? "" : "json"), "");
        if (it.output?.trim()) out.push(fence(clip(it.output)), "");
        break;
      }
      case "plan":
        out.push("**Plan**", "", ...it.entries.map((e) => `- [${e.status === "completed" ? "x" : " "}] ${e.content}`), "");
        break;
      case "permission":
        out.push(quote(`${it.request.title}${it.resolution ? ` → ${it.request.options.find((o) => o.id === it.resolution)?.label ?? it.resolution}` : ""}`), "");
        break;
      case "question":
        if (it.answers) out.push(quote(Object.entries(it.answers).map(([q, a]) => `${q}: ${a}`).join("\n")), "");
        break;
      case "notice":
        if (it.level !== "info") out.push(quote(`${it.level}: ${it.text}`), "");
        break;
      case "result":
        if (it.isError && it.text) out.push(quote(`error: ${it.text}`), "");
        break;
      default:
        break;
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
