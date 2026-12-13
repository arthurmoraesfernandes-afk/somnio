import fs from "node:fs";
import path from "node:path";

/**
 * Somnio's file inbox: a request dropped into `<dataDir>/inbox/<name>.json` runs one of Somnio's
 * session tools (the same ones its MCP server offers every session), and the answer is written next
 * to it as `<name>.result.json`. It is how a session that can't reach Somnio's MCP server, such as a
 * Claude Code cloud session that has attached this computer's folders, starts local or cloud sessions
 * and messages sessions through Somnio.
 *
 * Request: { "from": "<Somnio session id of the caller>", "tool": "start_session", "arguments": {...} }
 * ("tool": "tools/list" lists the tools). Only someone who can write Somnio's data folder can use it.
 */

export const INBOX = "inbox";

/** What a cloud session's first prompt says about reaching Somnio: request blocks in its replies, and (Claude's) the inbox. */
export function cloudNote(dataDir: string, sessionId: string, folders = true): string {
  const dir = path.join(dataDir, INBOX);
  return [
    "<somnio-note>",
    `You were started from Somnio on the user's computer (your Somnio session id: ${sessionId}). Somnio runs coding agents of every vendor there and reads your replies.`,
    'To do something on that computer (start a session of any agent in one of its folders, message or read a Somnio session, start another cloud session Somnio follows), end your reply with one or more blocks <somnio-request>{"tool":"<tool>","arguments":{...}}</somnio-request> and end your turn. Somnio runs them there and sends you the results as the next message.',
    'Tools: list_agents, start_session {agent, prompt, model?, mode?, effort?, cwd? (a folder on that computer), cloud? (true: run on the vendor cloud), repo? (owner/name for cloud), branch? (an existing branch, e.g. a pull request head, the cloud session works and pushes on)}, send_message {session_id, message, model?, effort?, mode?}, read_session {session_id}, list_sessions; also swarm, council, ready (reviews), memory_*, team_* (in a Team); "tools/list" shows all with their arguments. A session you start reports back to you when its turn ends.',
    // Claude Code's cloud can attach the person's folders; another vendor's cloud has only the blocks.
    ...(folders ? [`If list_computer_folders offers the user's folders you may also attach them directly. Or write the same request as JSON {"from":"${sessionId}","tool","arguments"} into ${path.join(dir, "<unique-name>.json")} after attaching only that folder; the answer appears as <unique-name>.result.json.`] : []),
    "</somnio-note>",
  ].join("\n");
}

const OPEN = "<somnio-request>";
const CLOSE = "</somnio-request>";

/** One request a cloud reply makes. tool "" is a block Somnio can't run (arguments.error says why). */
export interface CloudRequest {
  tool: string;
  arguments: Record<string, unknown>;
}

/** Where the JSON object or array starting at `at` ends (strings and escapes respected), or -1. */
function jsonEnd(text: string, at: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
  }
  return -1;
}

const LEAD = /\s*(?:```(?:json)?\s*)?/y;
const TAIL = /\s*(?:```)?\s*<\/somnio-request>/y;

/**
 * The request blocks of a reply, with where each sits. After an opening tag comes one JSON value and
 * then the closing tag, so tag text inside the JSON's strings (a prompt that quotes the syntax) is just
 * text. Anything else between a pair of tags is a block that isn't valid JSON, and it can't span
 * another opening tag: a reply that names the tag in prose keeps its real requests.
 */
function blocks(text: string): { start: number; end: number; request: CloudRequest }[] {
  const out: { start: number; end: number; request: CloudRequest }[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(OPEN, from);
    if (start < 0) break;
    const inner = start + OPEN.length;
    LEAD.lastIndex = inner;
    const json = inner + (LEAD.exec(text)?.[0].length ?? 0);
    if (text[json] === "{") {
      const end = jsonEnd(text, json);
      TAIL.lastIndex = end;
      const tail = end > 0 ? TAIL.exec(text) : null;
      if (tail) {
        let req: any;
        try {
          req = JSON.parse(text.slice(json, end));
        } catch {
          req = undefined;
        }
        if (req) {
          from = end + tail[0].length;
          out.push({ start, end: from, request: { tool: typeof req.tool === "string" ? req.tool : "", arguments: req.arguments && typeof req.arguments === "object" ? req.arguments : {} } });
          continue;
        }
      }
    }
    const close = text.indexOf(CLOSE, inner);
    const next = text.indexOf(OPEN, inner);
    if (close >= 0 && (next < 0 || close < next)) {
      from = close + CLOSE.length;
      out.push({ start, end: from, request: { tool: "", arguments: { error: "not valid JSON" } } });
    } else from = inner;
  }
  return out;
}

/** The requests of a cloud reply (see the note above), in order: all of them unless `max` says otherwise. */
export function cloudRequests(text: string, max = Infinity): CloudRequest[] {
  return blocks(text)
    .slice(0, max)
    .map((b) => b.request);
}

/** A cloud reply taken apart: its text without the request blocks, and the requests. */
export function cloudReply(text: string): { text: string; requests: CloudRequest[] } {
  const found = blocks(text);
  if (!found.length) return { text, requests: [] };
  let rest = "";
  let at = 0;
  for (const b of found) {
    rest += text.slice(at, b.start);
    at = b.end;
  }
  rest += text.slice(at);
  return { text: rest.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), requests: found.map((b) => b.request) };
}

/** How a result names its request: "[2] send_message". */
export const head = (i: number, tool: string) => `[${i + 1}] ${tool || "?"}`;

/** The message that answers a reply's requests: one numbered section each, or a single line when none ran. */
export function cloudResult(results: ({ tool: string; ok: boolean; text: string } | string)[]): string {
  return `<somnio-result>\n${results.map((r, i) => (typeof r === "string" ? r : `${head(i, r.tool)}${r.ok ? "" : " (failed)"}\n${r.text}`)).join("\n\n")}\n</somnio-result>`;
}

/**
 * Reads a result message back (the reverse of cloudResult) for the requests it answered, in order;
 * undefined when the text isn't one. A message without sections (nothing ran) fails every request with its text.
 */
export function cloudResults(text: string, tools: string[]): { ok: boolean; text: string }[] | undefined {
  const m = /^<somnio-result>\n([\s\S]*)\n<\/somnio-result>/.exec(text.trim());
  if (!m) return undefined;
  const body = m[1]!;
  // Each section's start, header end and outcome.
  const marks: ({ at: number; text: number; ok: boolean } | undefined)[] = [];
  let from = 0;
  for (const [i, tool] of tools.entries()) {
    const h = head(i, tool);
    let found: { at: number; text: number; ok: boolean } | undefined;
    // The first section may follow a note of Somnio's own (an earlier answer it lost).
    const top = i === 0 && body.startsWith(h);
    for (let at = top ? 0 : body.indexOf(`\n\n${h}`, from); at >= 0 && !found; at = body.indexOf(`\n\n${h}`, at + 1)) {
      const after = at + (top && at === 0 ? 0 : 2) + h.length;
      const failed = body.startsWith(" (failed)", after);
      const eol = after + (failed ? " (failed)".length : 0);
      if (eol === body.length || body[eol] === "\n") found = { at, text: Math.min(eol + 1, body.length), ok: !failed };
    }
    if (!found && i === 0) return tools.map(() => ({ ok: false, text: body }));
    marks.push(found);
    if (found) from = found.text - 1;
  }
  return marks.map((mark, i) => {
    if (!mark) return { ok: false, text: "" };
    const next = marks.slice(i + 1).find((x) => x);
    return { ok: mark.ok, text: body.slice(mark.text, next ? Math.max(next.at, mark.text) : body.length) };
  });
}

/** Strips the note above from a prompt (to compare or show what the user wrote). */
export function withoutCloudNote(text: string): string {
  return text.replace(/\s*<somnio-note>[\s\S]*?<\/somnio-note>\s*/g, "\n").trim();
}

export type Handle = (callerId: string, msg: unknown) => Promise<unknown>;

/** Runs one Somnio session tool for a caller ("tools/list" lists them). */
export async function callTool(handle: Handle, from: string, tool: string, args: unknown): Promise<{ ok: boolean; text: string }> {
  if (!tool) throw new Error(args && typeof (args as any).error === "string" ? (args as any).error : '"tool" is missing');
  const msg =
    tool === "tools/list"
      ? { jsonrpc: "2.0", id: 1, method: "tools/list" }
      : { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args && typeof args === "object" ? args : {} } };
  const res: any = await handle(from, msg);
  if (res?.error) throw new Error(String(res.error.message));
  if (tool === "tools/list") return { ok: true, text: JSON.stringify(res.result.tools.map((t: any) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), null, 1) };
  return { ok: !res.result?.isError, text: (res.result?.content ?? []).map((c: any) => c.text ?? "").join("\n") };
}

export class Inbox {
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  readonly dir: string;

  constructor(
    dataDir: string,
    private readonly handle: Handle,
    private readonly validCaller: (id: string) => boolean,
  ) {
    this.dir = path.join(dataDir, INBOX);
  }

  start(intervalMs = 2000): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {
      return;
    }
    this.timer = setInterval(() => void this.scan(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Run every waiting request once. */
  async scan(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      let names: string[];
      try {
        names = fs.readdirSync(this.dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (!name.endsWith(".json") || name.endsWith(".result.json") || name.startsWith(".")) continue;
        await this.run(name);
      }
    } finally {
      this.busy = false;
    }
  }

  private async run(name: string): Promise<void> {
    const file = path.join(this.dir, name);
    const working = `${file}.working`;
    const out = path.join(this.dir, name.replace(/\.json$/, ".result.json"));
    // Claim it first, so a slow call never runs twice.
    try {
      fs.renameSync(file, working);
    } catch {
      return;
    }
    let answer: { ok: boolean; text: string };
    try {
      let req: any;
      try {
        req = JSON.parse(fs.readFileSync(working, "utf8"));
      } catch {
        // A file still being written: give it back for the next scan, unless it's old.
        const age = Date.now() - fs.statSync(working).mtimeMs;
        if (age < 10_000) {
          fs.renameSync(working, file);
          return;
        }
        throw new Error("The request is not valid JSON");
      }
      const from = typeof req?.from === "string" ? req.from : "";
      if (!from || !this.validCaller(from)) throw new Error('"from" must be your Somnio session id');
      answer = await callTool(this.handle, from, typeof req.tool === "string" ? req.tool : "", req.arguments);
    } catch (e) {
      answer = { ok: false, text: e instanceof Error ? e.message : String(e) };
    }
    try {
      fs.writeFileSync(out, JSON.stringify(answer, null, 1));
    } finally {
      fs.rmSync(working, { force: true });
    }
  }
}
