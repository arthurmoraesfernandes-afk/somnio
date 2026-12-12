import type { McpTool } from "./mcp.js";

/**
 * Other names callers use for an argument, by the argument's own name. A tool takes them for each
 * argument of its own, except a name it uses for something else (team_update's name is the Team's).
 */
const ALIASES: Record<string, string[]> = {
  session_id: ["session", "sessionId", "id"],
  // start_session's existing cloud session to attach.
  session: ["session_id", "sessionId"],
  path: ["name", "file", "filename", "file_path", "filePath"],
  content: ["text", "body"],
  message: ["text", "body", "content"],
};

/** The names a tool accepts for one of its arguments: its own, then the aliases it doesn't use otherwise. */
export function acceptedNames(tool: Pick<McpTool, "inputSchema">, arg: string): string[] {
  const own = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {});
  return [arg, ...(ALIASES[arg] ?? []).filter((n) => !own.includes(n))];
}

/** Text naming the accepted names, for an error: `"path" (accepted names: "path", "name", ...)`. */
export function namesText(tool: Pick<McpTool, "inputSchema">, arg: string): string {
  const names = acceptedNames(tool, arg);
  return names.length > 1 ? `"${arg}" (accepted names: ${names.map((n) => `"${n}"`).join(", ")})` : `"${arg}"`;
}

const given = (v: unknown) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");

/**
 * A tool call's arguments with aliases resolved to the tool's own names, checked for the ones its
 * schema requires. Throws an error that lists the accepted names of every missing argument.
 */
export function toolArgs(tool: Pick<McpTool, "inputSchema"> | undefined, args: Record<string, unknown>): Record<string, unknown> {
  if (!tool || !args || typeof args !== "object") return args;
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  let out = args;
  for (const arg of Object.keys(schema?.properties ?? {})) {
    if (given(out[arg])) continue;
    const alias = acceptedNames(tool, arg).slice(1).find((n) => given(out[n]));
    if (alias) out = { ...out, [arg]: out[alias] };
  }
  const missing = (schema?.required ?? []).filter((r) => !given(out[r]));
  if (missing.length) throw new Error(`${missing.map((m) => namesText(tool, m)).join(" and ")} ${missing.length > 1 ? "are" : "is"} required`);
  return out;
}
