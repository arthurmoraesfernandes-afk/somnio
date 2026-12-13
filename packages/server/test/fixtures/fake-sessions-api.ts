// A stand-in for a Claude Code cloud session's events endpoint (GET /v1/sessions/<id>/events), serving
// the conversation fake-cloud.mjs keeps in <CLAUDE_CONFIG_DIR>/fake-cloud-state.json: one event per
// content block, thinking included, a subagent's own events, and a result at the end of each turn.
// As in the real cloud, a thinking block's text is empty unless a control request set the session's
// thinking display to "summarized" before the turn was taken: a display applies to the prompts that
// came after it (the state's displays, each from a prompt index), never to turns that already ran.
// Pages of `limit` events: no cursor gives the newest, before_id older ones, after_id newer ones.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const TOKEN = "test-token";

/**
 * Write a file whole: a temp file renamed over it, so a reader (fake-cloud.mjs in another process, this
 * server, a test) never sees it half-written. The rename is retried while Windows reports the target busy.
 */
export function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, data);
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 50 || !["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** The fake cloud's state (<CLAUDE_CONFIG_DIR>/fake-cloud-state.json), or `empty` when there is none yet. */
export function readState(conf: string, empty: any = { prompts: [] }): any {
  const file = path.join(conf, "fake-cloud-state.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : empty;
}

export function writeState(conf: string, st: unknown): void {
  writeFileAtomic(path.join(conf, "fake-cloud-state.json"), JSON.stringify(st));
}

/** Change the fake cloud's state in place. */
export function editState(conf: string, fn: (st: any) => void): void {
  const st = readState(conf);
  fn(st);
  writeState(conf, st);
}

// Somnio's notes (where images are, that they follow) aren't what the fake agent answers to.
const NOTES = /\s*<somnio-note>(?:Images attached|This message has images)[\s\S]*?<\/somnio-note>/g;

function events(conf: string): { list: any[]; status?: number } {
  const st = readState(conf);
  const out: any[] = [];
  const at = (n: number) => new Date(1_700_000_000_000 + n).toISOString();
  st.prompts.forEach((p: unknown, i: number) => {
    if (typeof p !== "string") return;
    const ev = (type: string, id: string, message: unknown, extra: Record<string, unknown> = {}) => out.push({ type, uuid: id, session_id: "x", parent_tool_use_id: null, timestamp: at(out.length), message, ...extra });
    // A message POSTed with images: its words and image blocks, as the cloud keeps it.
    const blocks: any[] | undefined = st.blocks?.[i];
    ev("user", `u-${i}`, { role: "user", content: blocks ? [...(p ? [{ type: "text", text: p }] : []), ...blocks] : p });
    const display = ((st.displays ?? []) as { from: number; display: string }[]).filter((d) => d.from <= i).at(-1)?.display;
    ev("assistant", `a-${i}-t`, { id: `msg_${i}`, role: "assistant", content: [{ type: "thinking", thinking: display === "summarized" ? `thought:${p}` : "", signature: "sig" }], stop_reason: null });
    // A subagent's events belong to its own transcript.
    ev("assistant", `sub-${i}`, { id: `msg_sub_${i}`, role: "assistant", content: [{ type: "text", text: "subagent noise" }] }, { parent_tool_use_id: "toolu_task" });
    if ((p as string).includes("LONG")) for (let k = 0; k < 250; k++) ev("assistant", `a-${i}-p${k}`, { id: `msg_${i}`, role: "assistant", content: [{ type: "text", text: `part:${k}` }], stop_reason: null });
    // HOLD: the turn is still running until the state says it may finish.
    if (p.includes("HOLD") && !st.release) return;
    const text = p.includes("ASK_SOMNIO") ? 'On it.\n<somnio-request>{"tool":"list_agents","arguments":{}}</somnio-request>' : `reply:${p.replace(NOTES, "")}${st.images?.[i] ? ` images:${st.images[i]}` : ""}`;
    ev("assistant", `a-${i}`, { id: `msg_${i}`, role: "assistant", content: [{ type: "text", text }], stop_reason: null });
    out.push({ type: "result", uuid: `r-${i}`, subtype: "success", is_error: false, session_id: "x" });
  });
  return { list: out, status: st.eventsStatus };
}

/**
 * A message POSTed to the events: it joins the conversation with its images (the state's postStatus
 * answers instead: a status, or 0 to drop the connection unanswered).
 */
function post(conf: string, posts: Posted[], controls: Posted[], req: http.IncomingMessage, res: http.ServerResponse, send: (code: number, body: unknown) => void): void {
  let raw = "";
  req.setEncoding("utf8").on("data", (d) => (raw += d));
  req.on("end", () => {
    const body = JSON.parse(raw);
    const st = readState(conf);
    // A control request (listed apart from messages): set_max_thinking_tokens sets the thinking display.
    if (body.events?.every((ev: any) => ev.type === "control_request")) {
      controls.push({ url: req.url ?? "", headers: req.headers, body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { type: "authentication_error" } });
      if (st.controlStatus) return send(st.controlStatus, { error: { type: "invalid_request_error" } });
      for (const ev of body.events) if (ev.request?.subtype === "set_max_thinking_tokens" && "thinking_display" in ev.request) (st.displays ??= []).push({ from: st.prompts.length, display: ev.request.thinking_display });
      writeState(conf, st);
      return send(200, { events: body.events });
    }
    posts.push({ url: req.url ?? "", headers: req.headers, body });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { type: "authentication_error", message: "bad token tok-secret-echo" } });
    if (st.postStatus === 0) return void res.destroy();
    if (st.postStatus) return send(st.postStatus, { error: { type: "invalid_request_error", message: "refused, body says tok-secret-echo" } });
    for (const ev of body.events) {
      const blocks: any[] = ev.message.content;
      st.prompts.push(blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
      const images = blocks.filter((b) => b.type === "image");
      (st.blocks ??= {})[st.prompts.length - 1] = images;
      (st.images ??= {})[st.prompts.length - 1] = images.map((b) => `${b.source.media_type}=${b.source.data}`).join(",");
    }
    writeState(conf, st);
    send(200, { events: body.events });
  });
}

export interface Posted {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

/** Start the stand-in for the sessions in conf; requests lists every request's query, posts the messages and controls the control requests POSTed. */
export async function startFakeSessionsApi(conf: string): Promise<{ url: string; requests: Record<string, string>[]; posts: Posted[]; controls: Posted[]; close: () => Promise<void> }> {
  const requests: Record<string, string>[] = [];
  const posts: Posted[] = [];
  const controls: Posted[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // The account's sessions, newest first: the state's sessionsList, in pages of `limit` after after_id.
    if (url.pathname === "/v1/sessions") {
      const st = readState(conf, {});
      requests.push({ list: "1", ...Object.fromEntries(url.searchParams) });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { message: "bad token" } });
      const all: any[] = st.sessionsList ?? [];
      const after = url.searchParams.get("after_id");
      const from = after ? all.findIndex((x) => x.id === after) + 1 : 0;
      const data = all.slice(from, from + Number(url.searchParams.get("limit") ?? 100));
      return send(200, { data, has_more: from + data.length < all.length, last_id: data.at(-1)?.id ?? null });
    }
    const one = /^\/v1\/sessions\/([A-Za-z0-9_]+)$/.exec(url.pathname);
    if (one) {
      const st = readState(conf, {});
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { message: "bad token" } });
      // repo: the repository the cloud session runs on, as its record lists it.
      const context = st.repo ? { session_context: { sources: [{ git_repository: { url: `https://github.com/${st.repo}`, revision: "main" } }] } } : {};
      return st.title || st.repo ? send(200, { id: one[1], ...(st.title ? { title: st.title } : {}), ...context }) : send(404, { error: { message: "no title" } });
    }
    const m = /^\/v1\/sessions\/([A-Za-z0-9_]+)\/events$/.exec(url.pathname);
    if (!m) return send(404, { error: { message: "no route" } });
    if (req.method === "POST") return post(conf, posts, controls, req, res, send);
    requests.push(Object.fromEntries(url.searchParams));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { message: "bad token" } });
    const { list, status } = events(conf);
    if (status) return send(status, { error: { message: "refused" } });
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const before = url.searchParams.get("before_id");
    const after = url.searchParams.get("after_id");
    const pos = (id: string) => list.findIndex((e) => e.uuid === id);
    let from: number;
    let to: number;
    let more: boolean;
    if (after) {
      from = pos(after) + 1;
      to = Math.min(list.length, from + limit);
      more = to < list.length;
    } else {
      to = before ? Math.max(0, pos(before)) : list.length;
      from = Math.max(0, to - limit);
      more = from > 0;
    }
    const data = list.slice(from, to);
    send(200, { data, has_more: more, first_id: data[0]?.uuid ?? null, last_id: data[data.length - 1]?.uuid ?? null });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, requests, posts, controls, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Sign Claude Code in, in its config folder, as the events endpoint expects. */
export function signIn(conf: string): void {
  fs.writeFileSync(path.join(conf, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: Date.now() + 3600_000 } }));
}
