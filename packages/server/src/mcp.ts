import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";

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

/** What the tools can do; implemented by the session manager. */
export interface McpHost {
  tools(): McpTool[];
  call(callerId: string, name: string, args: Record<string, unknown>): Promise<string>;
}

/** How a driver adds Somnio's server to its CLI. */
export interface McpEndpoint {
  name: string;
  url: string;
  headers: Record<string, string>;
  /** The same server as a stdio command, for CLIs without HTTP MCP support. */
  stdio: { command: string; args: string[]; env: Record<string, string> };
}

/** Forwards stdio JSON-RPC lines to the HTTP endpoint. No dependencies: runs on any Node, or Electron as Node. */
const BRIDGE = `"use strict";
const url = process.env.SOMNIO_MCP_URL;
const token = process.env.SOMNIO_MCP_TOKEN;
let buf = "";
let open = 0;
let ended = false;
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const done = () => { if (ended && open === 0) process.exit(0); };
async function forward(line) {
  let id;
  try { id = JSON.parse(line).id; } catch { return; }
  open++;
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token }, body: line });
    const text = (await res.text()).trim();
    if (text) process.stdout.write(text.replace(/\\r?\\n/g, " ") + "\\n");
    else if (!res.ok && id !== undefined && id !== null) out({ jsonrpc: "2.0", id, error: { code: -32000, message: "Somnio answered " + res.status } });
  } catch (e) {
    if (id !== undefined && id !== null) out({ jsonrpc: "2.0", id, error: { code: -32000, message: "Somnio is not reachable: " + (e && e.message ? e.message : String(e)) } });
  } finally { open--; done(); }
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) void forward(line);
  }
});
process.stdin.on("end", () => { ended = true; done(); });
`;

export class McpServer {
  /** Bearer token -> calling session id. Tokens live as long as one driver run. */
  private tokens = new Map<string, string>();
  private bridgePath?: string;
  url = "";

  constructor(
    private readonly host: McpHost,
    private readonly dataDir: string,
    private readonly version: string,
  ) {}

  /** Write the stdio bridge once per data folder (rewritten when it changed). */
  private bridge(): string {
    if (this.bridgePath) return this.bridgePath;
    const file = path.join(this.dataDir, "mcp-bridge.cjs");
    try {
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== BRIDGE) {
        fs.mkdirSync(this.dataDir, { recursive: true });
        fs.writeFileSync(file, BRIDGE);
      }
    } catch {
      /* the HTTP form still works */
    }
    this.bridgePath = file;
    return file;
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
          args: [this.bridge()],
          // ELECTRON_RUN_AS_NODE lets the desktop app's own binary run the bridge as plain Node.
          env: { SOMNIO_MCP_URL: this.url, SOMNIO_MCP_TOKEN: token, ELECTRON_RUN_AS_NODE: "1" },
        },
      },
    };
  }

  revoke(token: string | undefined): void {
    if (token) this.tokens.delete(token);
  }

  /** Handle a request on MCP_PATH. */
  async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8 * 1024 * 1024) {
        res.writeHead(413).end();
        return;
      }
    }
    let msg: any;
    try {
      msg = JSON.parse(body);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    const batch = Array.isArray(msg);
    const answers = (await Promise.all((batch ? msg : [msg]).map((m: any) => this.handle(callerId, m)))).filter((a) => a !== undefined);
    if (!answers.length) {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(batch ? answers : answers[0]));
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
          instructions:
            "Somnio runs coding agents of every vendor side by side. These tools start nested sessions (any agent, under this session) and message other sessions. A message from another session arrives as a user turn wrapped in <somnio-message>; answer it with send_message.",
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: this.host.tools() });
      case "tools/call": {
        const name = m.params?.name;
        const args = m.params?.arguments && typeof m.params.arguments === "object" ? m.params.arguments : {};
        if (!this.host.tools().some((t) => t.name === name)) return fail(-32602, `Unknown tool ${String(name)}`);
        try {
          const text = await this.host.call(callerId, name, args);
          return ok({ content: [{ type: "text", text }] });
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
