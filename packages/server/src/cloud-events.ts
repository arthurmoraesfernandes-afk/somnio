import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { attachmentBytes } from "./media.js";

/**
 * Reading a Claude Code cloud session from its events endpoint (`GET /v1/sessions/<id>/events`), the
 * feed the Claude apps and the CLI's own teleport read. Pages come newest first with `before_id` /
 * `after_id` cursors; each event is one SDK message (user, assistant, system, result), an assistant
 * message arriving one content block per event. It is called with the account sign-in the CLI keeps
 * in its home; the token goes to this one host and nowhere else, and is never logged.
 */

/** The API host (tests point it at a local server). */
export const claudeCloudApi = { base: "https://api.anthropic.com" };

export interface ClaudeAccount {
  token: string;
  org?: string;
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The CLI's account sign-in in its own home (<CLAUDE_CONFIG_DIR>/.credentials.json: Windows and Linux;
 * macOS keeps it in the Keychain, which is left alone). Only Somnio's own home is read. Undefined when
 * there is none or it has expired (the CLI refreshes it the next time it runs).
 */
export function claudeAccount(env: Record<string, string>): ClaudeAccount | undefined {
  const dir = env.CLAUDE_CONFIG_DIR;
  if (!dir) return undefined;
  const oauth = readJson(path.join(dir, ".credentials.json"))?.claudeAiOauth;
  if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) return undefined;
  if (typeof oauth.expiresAt === "number" && oauth.expiresAt < Date.now() + 30_000) return undefined;
  const org = readJson(path.join(dir, ".claude.json"))?.oauthAccount?.organizationUuid;
  return { token: oauth.accessToken, org: typeof org === "string" && org ? org : undefined };
}

/** An events request that failed; status 0 when it never got an answer. */
export class CloudEventsError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Seconds the endpoint asked to wait (Retry-After), when it said. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

interface Page {
  data: any[];
  has_more?: boolean;
  first_id?: string;
  last_id?: string;
}

async function page(account: ClaudeAccount, sessionId: string, query: Record<string, string>): Promise<Page> {
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) throw new CloudEventsError(0, "not a cloud session id");
  const headers: Record<string, string> = { authorization: `Bearer ${account.token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "ccr-byoc-2025-07-29" };
  if (account.org) headers["x-organization-uuid"] = account.org;
  const qs = new URLSearchParams({ limit: "100", ...query }).toString();
  let res: Response;
  try {
    // No redirects: the token is for this host only.
    res = await fetch(`${claudeCloudApi.base}/v1/sessions/${sessionId}/events?${qs}`, { headers, redirect: "error", signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    throw new CloudEventsError(0, (e as Error).message);
  }
  const body = await res.text().catch(() => "");
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const wait = Number(res.headers.get("retry-after"));
    throw new CloudEventsError(res.status, `${res.status}${json?.error?.message ? ` ${String(json.error.message).slice(0, 200)}` : ""}`, Number.isFinite(wait) && wait > 0 ? wait : undefined);
  }
  // The page may come bare or wrapped in one key.
  const p = Array.isArray(json?.data) ? json : Object.values(json ?? {}).find((v: any) => Array.isArray(v?.data));
  if (!p) throw new CloudEventsError(res.status, "unexpected events response");
  return p as Page;
}

/** A cloud session's own title (as its page shows it) and the GitHub repository (owner/name) it runs on, or undefined. */
export async function fetchCloudSession(account: ClaudeAccount, sessionId: string): Promise<{ title?: string; repo?: string } | undefined> {
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) return undefined;
  const headers: Record<string, string> = { authorization: `Bearer ${account.token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "ccr-byoc-2025-07-29" };
  if (account.org) headers["x-organization-uuid"] = account.org;
  try {
    const res = await fetch(`${claudeCloudApi.base}/v1/sessions/${sessionId}`, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return undefined;
    return cloudSessionInfo(await res.json());
  } catch {
    return undefined;
  }
}

/** The title and repository of a cloud session's record (GET /v1/sessions/<id>). */
export function cloudSessionInfo(json: any): { title?: string; repo?: string } {
  const s = json?.session && typeof json.session === "object" && !json.title ? json.session : json;
  const title = typeof s?.title === "string" && s.title.trim() ? s.title.trim() : undefined;
  const sources: any[] = Array.isArray(s?.session_context?.sources) ? s.session_context.sources : [];
  let repo: string | undefined;
  for (const src of sources) {
    const m = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(String(src?.git_repository?.url ?? ""));
    if (m) {
      repo = m[1];
      break;
    }
  }
  return { ...(title ? { title } : {}), ...(repo ? { repo } : {}) };
}

/** A cloud session as the sessions list shows it. parent: the cloud session it was started from, if any. */
export interface CloudSessionListing {
  id: string;
  title?: string;
  parent?: string;
  createdAt?: number;
  archived?: boolean;
}

/**
 * The account's newest cloud sessions (`GET /v1/sessions`, newest first), at most `pages` pages of
 * 100: enough to find the sessions started lately, never the whole account. Undefined when the list
 * can't be read.
 */
export async function listCloudSessions(account: ClaudeAccount, pages = 2): Promise<CloudSessionListing[] | undefined> {
  const headers: Record<string, string> = { authorization: `Bearer ${account.token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "ccr-byoc-2025-07-29" };
  if (account.org) headers["x-organization-uuid"] = account.org;
  const out: CloudSessionListing[] = [];
  let after: string | undefined;
  try {
    for (let n = 0; n < pages; n++) {
      const qs = new URLSearchParams({ limit: "100", ...(after ? { after_id: after } : {}) }).toString();
      const res = await fetch(`${claudeCloudApi.base}/v1/sessions?${qs}`, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return n ? out : undefined;
      const json: any = await res.json();
      const data: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.sessions) ? json.sessions : [];
      for (const x of data) {
        const id = typeof x?.id === "string" && /^(?:session|cse)_[A-Za-z0-9]{8,}$/.test(x.id) ? x.id : undefined;
        if (!id) continue;
        const parent = typeof x.parent_session_id === "string" && x.parent_session_id ? x.parent_session_id : undefined;
        const created = typeof x.created_at === "string" ? Date.parse(x.created_at) : NaN;
        const status = String(x.session_status ?? x.status ?? "");
        out.push({ id, title: typeof x.title === "string" && x.title.trim() ? x.title.trim() : undefined, parent, createdAt: Number.isFinite(created) ? created : undefined, archived: /archived/i.test(status) || undefined });
      }
      after = typeof json?.last_id === "string" && json.last_id ? json.last_id : data.length ? data[data.length - 1]?.id : undefined;
      if (!json?.has_more || !after) break;
    }
  } catch {
    return out.length ? out : undefined;
  }
  return out;
}

/** An event's own id (the cursor the endpoint pages by). */
export function eventId(ev: any): string | undefined {
  if (typeof ev?.id === "string") return ev.id;
  if (typeof ev?.uuid === "string") return ev.uuid;
  const body = eventBody(ev);
  return typeof body?.uuid === "string" ? body.uuid : undefined;
}

const KINDS = ["user", "assistant", "system", "result"] as const;

/** An event's kind and SDK message, whether it comes flat ({type, message}) or keyed by kind. */
function eventBody(ev: any): (Record<string, any> & { kind?: string }) | undefined {
  if (!ev || typeof ev !== "object") return undefined;
  if (typeof ev.type === "string") return { ...ev, kind: ev.type };
  for (const k of KINDS) {
    const v = ev[k];
    if (v && typeof v === "object") {
      const inner = v.internal_anthropic_catchall && typeof v.internal_anthropic_catchall === "object" ? { ...v.internal_anthropic_catchall, uuid: v.uuid ?? v.internal_anthropic_catchall.uuid } : v;
      return { ...inner, kind: k, created_at: ev.created_at };
    }
  }
  return undefined;
}

/**
 * Events as the transcript records Claude Code writes locally (what parseClaudeTranscript reads).
 * A subagent's own events (parent_tool_use_id) stay out, as they stay out of the main transcript file;
 * so do stream deltas and anything else that isn't a conversation message.
 */
export function eventRecords(events: readonly any[]): any[] {
  const out: any[] = [];
  for (const ev of events) {
    const b = eventBody(ev);
    // A message that reached the session mid-turn: cloudRecords counts the person's sends among them.
    if (b?.kind === "attachment" && b.attachment?.type === "queued_command") {
      out.push({ type: "attachment", uuid: b.uuid ?? eventId(ev), timestamp: b.timestamp ?? b.created_at, attachment: b.attachment });
      continue;
    }
    if (!b || !(KINDS as readonly string[]).includes(b.kind!)) continue;
    if (b.parent_tool_use_id) continue;
    const rec: any = { type: b.kind, uuid: b.uuid ?? eventId(ev), timestamp: b.timestamp ?? b.created_at };
    for (const k of ["message", "subtype", "isMeta", "isCompactSummary", "isApiErrorMessage", "gitBranch", "content", "level", "is_error", "result", "modelUsage"]) if (b[k] !== undefined) rec[k] = b[k];
    if (b.tool_use_result !== undefined || b.toolUseResult !== undefined) rec.toolUseResult = b.toolUseResult ?? b.tool_use_result;
    if (b.isCompactSummary === undefined && b.is_compact_summary) rec.isCompactSummary = true;
    if (b.kind === "assistant" && b.error && !rec.isApiErrorMessage) rec.isApiErrorMessage = true;
    if (b.kind !== "result" && b.kind !== "system" && !rec.message) continue;
    out.push(rec);
  }
  return out;
}

/** True when the conversation's newest message is a turn's result: the cloud agent has stopped. */
export function eventsTurnEnded(records: readonly any[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type === "result") return true;
    if (r.type === "user" || r.type === "assistant") return false;
  }
  return false;
}

/** How many pages one read may take (a page is 100 events): bounded, newest kept first. */
const MAX_PAGES = 400;

/**
 * Reads a session's events incrementally: the first read pages back from the newest to the start (at
 * most MAX_PAGES), later reads only what came after the last one seen.
 */
export class CloudEventsFeed {
  readonly events: any[] = [];
  private seen = new Set<string>();
  private last: string | undefined;

  constructor(private readonly sessionId: string) {}

  /** Read what is new. True when anything was. */
  async read(account: ClaudeAccount): Promise<boolean> {
    const before = this.events.length;
    if (!this.last) {
      // Newest first, then back while older events remain.
      const pages: any[][] = [];
      let p = await page(account, this.sessionId, {});
      pages.unshift(p.data);
      for (let n = 1; p.has_more && p.data.length && n < MAX_PAGES; n++) {
        const first = p.first_id ?? eventId(p.data[0]);
        if (!first) break;
        p = await page(account, this.sessionId, { before_id: first });
        pages.unshift(p.data);
      }
      for (const d of pages) this.add(d);
    }
    // Then forward from the newest seen, until a page has nothing new.
    for (let n = 0; this.last && n < MAX_PAGES; n++) {
      const p = await page(account, this.sessionId, { after_id: this.last });
      if (!this.add(p.data) || !p.has_more) break;
    }
    return this.events.length > before;
  }

  private add(data: readonly any[]): boolean {
    let added = false;
    for (const ev of data) {
      const id = eventId(ev);
      if (id && this.seen.has(id)) continue;
      if (id) this.seen.add(id);
      this.events.push(ev);
      added = true;
    }
    const tail = data.length ? eventId(data[data.length - 1]) : undefined;
    if (tail) this.last = tail;
    return added;
  }
}

/**
 * Queue a user message, its words and its images together, into a cloud session through the same
 * endpoint (`POST /v1/sessions/<id>/events`), the one the CLI's own `-p --cloud` send goes through: the
 * cloud agent sees the images directly. The CLI itself takes text only there. Throws a CloudEventsError:
 * status 0 when no answer came (the message may or may not have arrived). The answer's body is never
 * kept: only its status and error type, which are safe to log.
 */
export async function postCloudMessage(account: ClaudeAccount, sessionId: string, text: string, images: readonly { mediaType: string; data: string; path?: string }[]): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) throw new CloudEventsError(400, "not a cloud session id");
  const content: unknown[] = [];
  if (text.trim()) content.push({ type: "text", text });
  for (const img of images) content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data || attachmentBytes(img).toString("base64") } });
  await postEvent(account, sessionId, { uuid: randomUUID(), session_id: sessionId, type: "user", parent_tool_use_id: null, message: { role: "user", content } }, 120_000);
}

/**
 * Send a control request (the SDK control protocol the CLI's own `--cloud` start uses for its permission
 * mode) to a cloud session through the same endpoint: the session's Claude Code applies it, as a local
 * one applies what its SDK host sends. Throws a CloudEventsError like postCloudMessage.
 */
export async function postCloudControl(account: ClaudeAccount, sessionId: string, request: Record<string, unknown> & { subtype: string }): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) throw new CloudEventsError(400, "not a cloud session id");
  await postEvent(account, sessionId, { uuid: randomUUID(), session_id: sessionId, type: "control_request", request_id: randomUUID(), request }, 10_000);
}

async function postEvent(account: ClaudeAccount, sessionId: string, event: Record<string, unknown>, timeout: number): Promise<void> {
  const headers: Record<string, string> = { authorization: `Bearer ${account.token}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "ccr-byoc-2025-07-29" };
  if (account.org) headers["x-organization-uuid"] = account.org;
  let res: Response;
  try {
    // No redirects: the token is for this host only.
    res = await fetch(`${claudeCloudApi.base}/v1/sessions/${sessionId}/events`, { method: "POST", headers, body: JSON.stringify({ events: [event] }), redirect: "error", signal: AbortSignal.timeout(timeout) });
  } catch {
    throw new CloudEventsError(0, "no answer");
  }
  if (res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return;
  }
  let type: string | undefined;
  try {
    const t = JSON.parse(await res.text())?.error?.type;
    if (typeof t === "string" && /^[a-z_]{1,40}$/.test(t)) type = t;
  } catch {
    /* not JSON */
  }
  throw new CloudEventsError(res.status, `${res.status}${type ? ` ${type}` : ""}`);
}
