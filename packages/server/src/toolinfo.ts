import { stripHarness } from "@somnio/protocol";

/** Map a tool name and input to a short title and a render kind. Vendor-neutral where possible. */
export function describeTool(name: string, input: unknown): { title: string; kind: string } {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, any>;
  const n = name.toLowerCase();
  const short = (s: unknown, max = 120) => {
    const t = typeof s === "string" ? s : s == null ? "" : JSON.stringify(s);
    const one = t.replace(/\s+/g, " ").trim();
    return one.length > max ? one.slice(0, max - 1) + "…" : one;
  };
  const file = i.file_path ?? i.path ?? i.filePath ?? i.notebook_path;
  if (["bash", "shell", "powershell", "local_shell", "exec_command", "run_shell_command", "commandexecution"].includes(n))
    return { title: short(Array.isArray(i.command) ? i.command.join(" ") : i.command ?? i.cmd ?? name), kind: "execute" };
  if (["read", "read_file", "view", "readfile", "read_many_files"].includes(n)) return { title: `Read ${short(file ?? i.paths ?? "")}`, kind: "read" };
  if (["edit", "multiedit", "replace", "edit_file", "str_replace"].includes(n)) return { title: `Edit ${short(file ?? "")}`, kind: "edit" };
  if (["write", "write_file", "create_file"].includes(n)) return { title: `Write ${short(file ?? "")}`, kind: "edit" };
  if (["notebookedit"].includes(n)) return { title: `Edit notebook ${short(file ?? "")}`, kind: "edit" };
  if (["apply_patch", "filechange"].includes(n)) return { title: "Apply patch", kind: "edit" };
  if (["grep", "search_file_content", "glob", "find", "list_directory", "ls"].includes(n))
    return { title: `${name} ${short(i.pattern ?? i.query ?? i.path ?? "")}`.trim(), kind: "search" };
  if (["webfetch", "web_fetch", "fetch"].includes(n)) return { title: `Fetch ${short(i.url ?? "")}`, kind: "fetch" };
  if (["websearch", "web_search", "google_web_search"].includes(n)) return { title: `Search the web: ${short(i.query ?? "")}`, kind: "fetch" };
  if (["task", "agent", "spawn_agent", "subagent"].includes(n))
    return { title: short(i.description ?? i.prompt ?? "Subagent", 80) || "Subagent", kind: "agent" };
  if (["todowrite", "update_plan"].includes(n)) return { title: "Update plan", kind: "think" };
  if (["exitplanmode"].includes(n)) return { title: "Plan ready for review", kind: "think" };
  if (["askuserquestion"].includes(n)) return { title: "Question", kind: "think" };
  if (n.startsWith("mcp__")) {
    const parts = name.split("__");
    return { title: `${parts[1] ?? "mcp"} · ${parts.slice(2).join("__")}`, kind: "other" };
  }
  return { title: name, kind: "other" };
}

/** Stringify a tool result (string, content blocks, or arbitrary JSON) for display. */
export function toolOutputText(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => {
        if (typeof c === "string") return c;
        if (c?.type === "text") return c.text ?? "";
        if (c?.type === "image") return "[image]";
        if (c?.type === "content" && c.content) return toolOutputText([c.content]);
        if (c?.type === "diff") return `--- ${c.path}\n${c.newText ?? ""}`;
        if (c?.type === "terminal") return `[terminal ${c.terminalId}]`;
        return JSON.stringify(c);
      })
      .join("\n");
  }
  if (typeof content === "object") {
    const o = content as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (typeof o.output === "string") return o.output;
  }
  return JSON.stringify(content, null, 2);
}

// Text Somnio itself puts around a prompt (session context, Team brief, cloud note, harness, reports).
const WRAPPER = /<(somnio-[a-z-]+)\b[^>]*>[\s\S]*?<\/\1>/g;
// One cut short (by a length limit, or an agent that names a session from the start of its prompt).
const OPEN_WRAPPER = /<somnio-[a-z-]+\b[\s\S]*$/;

/** A prompt without the text Somnio wrapped around it. */
export function stripWrappers(text: string): string {
  if (!text.includes("<somnio-")) return text;
  // A nested session's task follows its context under this heading (see wireNested).
  return text.replace(WRAPPER, "\n").replace(OPEN_WRAPPER, "").replace(/^\s*Task \(from the session that started this one\):\s*/, "").trim();
}

/** A session title from its first prompt: the prompt's first non-blank line, so a pasted log under it stays out. */
export function promptTitle(text: string, max = 80): string {
  // The title lies near the top; a multi-megabyte paste isn't scanned past that.
  const line = stripWrappers(text.slice(0, 20000)).slice(0, 4000).replace(/<[^>]+>/g, " ").split(/\r?\n/).find((l) => l.trim()) ?? "";
  return firstLine(line, max);
}

export function firstLine(text: string, max = 80): string {
  const line = text.slice(0, 4000).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/**
 * True for the filler Claude Code writes into a copy of a session (`--teleport`, a fork) for a tool call
 * whose result the original hadn't recorded yet: {type: "tool_result", is_error: true, content:
 * "[Tool call result not in this copy: ...]"}. It carries no marker of its own (Claude Code itself tells
 * it by this opening), and it is not a result: the call may still be running where the copy came from.
 */
export function isCopyPlaceholder(block: any): boolean {
  if (block?.type !== "tool_result") return false;
  const c = block.content;
  const text = typeof c === "string" ? c : Array.isArray(c) && c.length === 1 && c[0]?.type === "text" ? c[0].text : undefined;
  return typeof text === "string" && text.trimStart().startsWith("[Tool call result not in this copy");
}
