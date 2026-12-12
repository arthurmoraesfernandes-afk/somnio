import { randomBytes } from "node:crypto";
import type http from "node:http";

/**
 * Somnio's own MCP server, offered to every session Somnio starts, whatever the vendor. It is how
 * sessions nest (an agent starts another session, of any vendor, under itself) and how sessions
 * message each other. Every CLI speaks MCP, so one server serves them all.
 *
 * Transport: streamable HTTP in its plain JSON form (POST one JSON-RPC message, get one JSON
 * answer back; no server-initiated stream). CLIs that only launch stdio servers run a tiny bridge
 * script that forwards each line to the same endpoint. A bearer token names the calling session.
 */

export const MCP_SERVER_NAME = "somnio";
export const MCP_PATH = "/mcp";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A tool result part: text, or an image (base64). */
export type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A set of tools: the session manager's, the built-in browser's. A string result is one text part. */
export interface McpHost<R extends string | McpContent[] = string | McpContent[]> {
  /** callerId: the session asking, for tools that depend on who calls. */
  tools(callerId?: string): McpTool[];
  call(callerId: string, name: string, args: Record<string, unknown>): Promise<R>;
  /** Added to the server's instructions. */
  instructions?: string;
}

/** How a driver adds Somnio's server to its CLI. */
export interface McpEndpoint {
  name: string;
  url: string;
  headers: Record<string, string>;
  /** The same server as a stdio command, for CLIs without HTTP MCP support. */
  stdio: { command: string; args: string[]; env: Record<string, string> };
}

/**
 * Forwards stdio JSON-RPC lines to the HTTP endpoint. Passed inline (`node -e`), so nothing on disk
 * can be swapped for it. No dependencies: runs on any Node, or Electron as Node.
 */
export const BRIDGE = `"use strict";
const url = process.env.SOMNIO_MCP_URL;
const token = process.env.SOMNIO_MCP_TOKEN;
const MAX = 8 * 1024 * 1024;
let buf = "";
let skipping = false;
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const fail = (id, message) => { if (id !== undefined && id !== null) out({ jsonrpc: "2.0", id, error: { code: -32000, message } }); };
async function forward(line) {
  let id;
  try { id = JSON.parse(line).id; } catch { return; }
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token }, body: line });
    const text = (await res.text()).trim();
    if (!text) { if (!res.ok) fail(id, "Somnio answered " + res.status); return; }
    let msg;
    try { msg = JSON.parse(text); } catch { return fail(id, "Somnio answered " + res.status); }
    // Errors Somnio raises before it reads the request (an expired token) carry no id: answer the request itself.
    if (msg && typeof msg === "object" && !Array.isArray(msg) && msg.error && (msg.id === null || msg.id === undefined)) msg.id = id;
    if (msg && msg.id !== undefined && msg.id !== null) out(msg);
  } catch (e) {
    fail(id, "Somnio is not reachable: " + (e && e.message ? e.message : String(e)));
  }
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const raw = buf.slice(0, i);
    buf = buf.slice(i + 1);
    // The tail of a frame that was too large is dropped up to its newline.
    if (skipping) { skipping = false; continue; }
    if (Buffer.byteLength(raw) > MAX) continue;
    const line = raw.trim();
    if (line) void forward(line);
  }
  if (Buffer.byteLength(buf) > MAX) { buf = ""; skipping = true; }
});
`;

/**
 * Forwards stdio JSON-RPC lines to any streamable-HTTP MCP server (a library server, for CLIs that
 * only launch stdio ones). Keeps the server's Mcp-Session-Id and reads JSON or event-stream answers.
 * Headers come as JSON in SOMNIO_MCP_HEADERS.
 */
export const REMOTE_BRIDGE = `"use strict";
const url = process.env.SOMNIO_MCP_URL;
let headers = {};
try { headers = JSON.parse(process.env.SOMNIO_MCP_HEADERS || "{}"); } catch {}
let session;
let buf = "";
let chain = Promise.resolve();
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const fail = (id, message) => { if (id !== undefined && id !== null) out({ jsonrpc: "2.0", id, error: { code: -32000, message } }); };
async function forward(line) {
  let id;
  try { id = JSON.parse(line).id; } catch { return; }
  try {
    const h = { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (session) h["mcp-session-id"] = session;
    const res = await fetch(url, { method: "POST", headers: h, body: line });
    const sid = res.headers.get("mcp-session-id");
    if (sid) session = sid;
    const type = res.headers.get("content-type") || "";
    const text = await res.text();
    if (!res.ok && !text.trim()) return fail(id, "Server answered " + res.status);
    const msgs = [];
    if (type.includes("text/event-stream")) {
      for (const block of text.split(/\\r?\\n\\r?\\n/)) {
        const data = block.split(/\\r?\\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\\n");
        if (data.trim()) { try { msgs.push(JSON.parse(data)); } catch {} }
      }
    } else if (text.trim()) {
      try { msgs.push(JSON.parse(text)); } catch { return fail(id, "Server answered " + res.status); }
    }
    for (const m of msgs.flat()) out(m);
  } catch (e) {
    fail(id, "Server not reachable: " + (e && e.message ? e.message : String(e)));
  }
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    // In order, so initialize settles the session before later requests go out.
    if (line) chain = chain.then(() => forward(line));
  }
});
`;

/**
 * structuredContent must be a JSON object (MCP spec). Gemini CLI's client fills it in itself by
 * parsing the first text part as JSON, which fails validation when that is an array or a scalar. So
 * Somnio sets it first: objects as they are, anything else wrapped ({items} for arrays, {value}
 * otherwise). The text stays unchanged.
 */
export function structuredFor(content: McpContent[]): Record<string, unknown> | undefined {
  const first = content[0];
  if (!first || first.type !== "text") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) return { items: parsed };
  if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  return { value: parsed };
}

export class McpServer {
  /** Bearer token -> calling session id. Tokens live as long as one driver run. */
  private tokens = new Map<string, string>();
  url = "";

  private readonly hosts: McpHost[];

  constructor(host: McpHost | McpHost[], private readonly version: string) {
    this.hosts = Array.isArray(host) ? host : [host];
  }

  /** Adds a set of tools, e.g. the desktop app's browser. */
  addHost(host: McpHost): void {
    this.hosts.push(host);
  }

  private tools(callerId?: string): McpTool[] {
    return this.hosts.flatMap((h) => h.tools(callerId));
  }

  /** A fresh endpoint for one driver run of a session; undefined until the HTTP server listens. */
  issue(sessionId: string): { endpoint: McpEndpoint; token: string } | undefined {
    if (!this.url) return undefined;
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, sessionId);
    return {
      token,
      endpoint: {
        name: MCP_SERVER_NAME,
        url: this.url,
        headers: { Authorization: `Bearer ${token}` },
        stdio: {
          command: process.execPath,
          args: ["-e", BRIDGE],
          // ELECTRON_RUN_AS_NODE lets the desktop app's own binary run the bridge as plain Node
          // (the desktop build keeps Electron's RunAsNode fuse at its default, enabled).
          env: { SOMNIO_MCP_URL: this.url, SOMNIO_MCP_TOKEN: token, ELECTRON_RUN_AS_NODE: "1" },
        },
      },
    };
  }

  /** The session a run token names (Somnio's git gateway uses the same tokens). */
  callerOf(token: string): string | undefined {
    return token ? this.tokens.get(token) : undefined;
  }

  revoke(token: string | undefined): void {
    if (token) this.tokens.delete(token);
  }

  /** Handle a request on MCP_PATH. */
  async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Browsers send Origin: no web page may drive sessions through this endpoint.
    if (req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    const auth = req.headers.authorization ?? "";
    const callerId = this.tokens.get(auth.replace(/^Bearer\s+/i, ""));
    if (!callerId) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unknown or expired session token" } }));
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    if (req.method !== "POST") {
      // No server-initiated stream: every answer comes back on its own POST.
      res.writeHead(405, { allow: "POST, DELETE" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 8 * 1024 * 1024) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    // Decoded once, so a character split across chunks stays whole.
    const body = Buffer.concat(chunks).toString("utf8");
    let msg: any;
    try {
      msg = JSON.parse(body);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    // One message per POST (MCP dropped JSON-RPC batching).
    if (Array.isArray(msg)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batches are not supported" } }));
      return;
    }
    // The run may have ended while the body arrived.
    if (this.tokens.get(auth.replace(/^Bearer\s+/i, "")) !== callerId) {
      res.writeHead(401).end();
      return;
    }
    const answer = await this.handle(callerId, msg);
    if (answer === undefined) {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  }

  /** One JSON-RPC message; undefined for notifications. Exported shape for tests. */
  async handle(callerId: string, m: any): Promise<unknown> {
    if (!m || typeof m !== "object" || typeof m.method !== "string") {
      return m && m.id !== undefined ? { jsonrpc: "2.0", id: m.id, error: { code: -32600, message: "Invalid request" } } : undefined;
    }
    const isRequest = m.id !== undefined && m.id !== null;
    if (!isRequest) return undefined;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });
    switch (m.method) {
      case "initialize": {
        const asked = m.params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, title: "Somnio", version: this.version },
          instructions: [
            "Somnio runs coding agents of every vendor side by side. These tools start nested sessions (any agent, under this session) and message other sessions. A message from another session arrives as a user turn wrapped in <somnio-message>; answer it with send_message.",
            ...this.hosts.map((h) => h.instructions).filter(Boolean),
          ].join(" "),
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: this.tools(callerId) });
      case "tools/call": {
        const name = m.params?.name;
        const args = m.params?.arguments && typeof m.params.arguments === "object" ? m.params.arguments : {};
        const host = this.hosts.find((h) => h.tools(callerId).some((t) => t.name === name));
        if (!host) return fail(-32602, `Unknown tool ${String(name)}`);
        try {
          const result = await host.call(callerId, name, args);
          const content: McpContent[] = typeof result === "string" ? [{ type: "text", text: result }] : result;
          const structured = structuredFor(content);
          return ok(structured ? { content, structuredContent: structured } : { content });
        } catch (e) {
          return ok({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
        }
      }
      case "resources/list":
        return ok({ resources: [] });
      case "prompts/list":
        return ok({ prompts: [] });
      default:
        return fail(-32601, `Method not found: ${m.method}`);
    }
  }
}

/** A remote library server as a stdio command, for CLIs that can't reach HTTP MCP servers themselves. */
export function remoteBridge(url: string, headers: Record<string, string>): { command: string; args: string[]; env: Record<string, string> } {
  return { command: process.execPath, args: ["-e", REMOTE_BRIDGE], env: { SOMNIO_MCP_URL: url, SOMNIO_MCP_HEADERS: JSON.stringify(headers), ELECTRON_RUN_AS_NODE: "1" } };
}
