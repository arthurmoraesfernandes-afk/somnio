import { describe, expect, it } from "vitest";
import { McpServer, structuredFor, type McpHost, type McpTool } from "../src/mcp.js";

const tool = (name: string): McpTool => ({ name, description: name, inputSchema: { type: "object", properties: {} } });

describe("MCP structuredContent", () => {
  const results: Record<string, string> = {
    list_agents: JSON.stringify([{ id: "claude" }, { id: "codex" }], null, 1),
    list_models: JSON.stringify({ agent: "claude", models: [] }),
    list_sessions: JSON.stringify({ sessions: [] }),
    artifact_list: JSON.stringify([]),
    scalar_number: "42",
    scalar_null: "null",
    plain_text: "hello world",
    json_string: JSON.stringify("hi"),
  };
  const host: McpHost<string> = {
    tools: () => Object.keys(results).map(tool),
    call: async (_c, name) => results[name]!,
  };
  const server = new McpServer(host, "test");
  const call = async (name: string): Promise<any> => ((await server.handle("s", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } })) as any).result;

  it("always yields an object (or nothing), never an array or scalar", async () => {
    for (const name of Object.keys(results)) {
      const r = await call(name);
      expect(r.content).toEqual([{ type: "text", text: results[name] }]);
      if (r.structuredContent !== undefined) {
        expect(typeof r.structuredContent).toBe("object");
        expect(Array.isArray(r.structuredContent)).toBe(false);
        expect(r.structuredContent).not.toBeNull();
      }
    }
  });

  it("wraps arrays and scalars, keeps objects, skips non-JSON text", async () => {
    expect((await call("list_agents")).structuredContent).toEqual({ items: [{ id: "claude" }, { id: "codex" }] });
    expect((await call("artifact_list")).structuredContent).toEqual({ items: [] });
    expect((await call("list_models")).structuredContent).toEqual({ agent: "claude", models: [] });
    expect((await call("scalar_number")).structuredContent).toEqual({ value: 42 });
    expect((await call("scalar_null")).structuredContent).toEqual({ value: null });
    expect((await call("json_string")).structuredContent).toEqual({ value: "hi" });
    expect((await call("plain_text")).structuredContent).toBeUndefined();
  });

  it("ignores image-first results", () => {
    expect(structuredFor([{ type: "image", data: "x", mimeType: "image/png" }])).toBeUndefined();
  });
});
