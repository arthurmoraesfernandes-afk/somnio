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

/** What a cloud session's first prompt says about reaching Somnio through the inbox. */
export function cloudNote(dataDir: string, sessionId: string): string {
  const dir = path.join(dataDir, INBOX);
  return [
    "<somnio-note>",
    `You were started from Somnio on the user's computer (your Somnio session id: ${sessionId}). Somnio runs coding agents of every vendor there and reads your replies.`,
    'To do something on that computer (start a session of any agent in one of its folders, message or read a Somnio session, start another cloud session Somnio follows), end your reply with one or more blocks <somnio-request>{"tool":"<tool>","arguments":{...}}</somnio-request> and end your turn. Somnio runs them there and sends you the results as the next message.',
    'Tools: list_agents, start_session {agent, prompt, model?, mode?, effort?, cwd? (a folder on that computer), cloud? (true: run on the vendor cloud), repo? (owner/name for cloud), branch? (an existing branch, e.g. a pull request head, the cloud session works and pushes on)}, send_message {session_id, message, model?, effort?, mode?}, read_session {session_id}, list_sessions; also swarm, council, ready (reviews), memory_*, team_* (in a Team); "tools/list" shows all with their arguments. A session you start reports back to you when its turn ends.',
    `If list_computer_folders offers the user's folders you may also attach them directly. Or write the same request as JSON {"from":"${sessionId}","tool","arguments"} into ${path.join(dir, "<unique-name>.json")} after attaching only that folder; the answer appears as <unique-name>.result.json.`,
    "</somnio-note>",
  ].join("\n");
}

// A block can't span another opening tag, so a reply that names the tag in prose keeps its real requests.
const REQUEST = /<somnio-request>\s*((?:(?!<somnio-request>)[\s\S])*?)\s*<\/somnio-request>/g;

/** The requests at the end of a cloud reply (see the note above), in order: all of them unless `max` says otherwise. */
export function cloudRequests(text: string, max = Infinity): { tool: string; arguments: Record<string, unknown> }[] {
  const out: { tool: string; arguments: Record<string, unknown> }[] = [];
  for (const m of text.matchAll(REQUEST)) {
    if (out.length >= max) break;
    let req: any;
    try {
      req = JSON.parse(m[1]!.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    } catch {
      out.push({ tool: "", arguments: { error: "not valid JSON" } });
      continue;
    }
    out.push({ tool: typeof req?.tool === "string" ? req.tool : "", arguments: req?.arguments && typeof req.arguments === "object" ? req.arguments : {} });
  }
  return out;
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
