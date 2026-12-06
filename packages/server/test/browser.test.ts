import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { addressToUrl, normalizeUrl, type TranscriptItem } from "@somnio/protocol";

import { BrowserTools, type BrowserHost, type BrowserTab } from "../src/browser.js";
import { McpServer } from "../src/mcp.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { fixtures, waitFor } from "./helpers.js";

/** A browser that records what the tools ask of it; page scripts answer by function name. */
class FakeBrowser implements BrowserHost {
  list: BrowserTab[] = [];
  revealed: string[] = [];
  log: string[] = [];
  page: Record<string, (arg: any) => unknown> = {};
  private n = 0;
  tabs() {
    return this.list.map((t) => ({ ...t }));
  }
  async create(owner: string | undefined, url?: string) {
    const id = `t${++this.n}`;
    this.list.push({ id, owner, url: url ?? "about:blank", title: "" });
    return id;
  }
  close(id: string) {
    this.list = this.list.filter((t) => t.id !== id);
  }
  reveal(id: string) {
    this.revealed.push(id);
  }
  setOwner(id: string, owner: string | undefined) {
    this.list.find((t) => t.id === id)!.owner = owner;
  }
  async navigate(id: string, to: string) {
    this.log.push(`navigate ${id} ${to}`);
    const t = this.list.find((x) => x.id === id)!;
    t.url = to;
    t.title = `Title of ${to}`;
  }
  async settle() {}
  async evaluate(id: string, code: string, main?: boolean) {
    if (main) return { ran: code, id };
    const name = /\(function (\w+)/.exec(code)?.[1] ?? "?";
    const arg = JSON.parse(code.slice(code.lastIndexOf(")(") + 2, -1));
    this.log.push(`page ${id} ${name} ${JSON.stringify(arg)}`);
    return this.page[name]?.(arg);
  }
  async click(id: string, x: number, y: number, o: { button: string; count: number }) {
    this.log.push(`click ${id} ${x},${y} ${o.button} ${o.count}`);
  }
  async insertText(id: string, text: string) {
    this.log.push(`insert ${id} ${text}`);
  }
  async press(id: string, key: string, mods: string[]) {
    this.log.push(`press ${id} ${[...mods, key].join("+")}`);
  }
  async screenshot() {
    return { data: "iVBORw0KGgo=", width: 800, height: 600 };
  }
}

describe("browser tools", () => {
  it("gives each session its own tab and shows the pane when used", async () => {
    const host = new FakeBrowser();
    const tools = new BrowserTools(host);
    expect(await tools.call("s1", "browser_navigate", { url: "example.com" })).toBe("Opened Title of https://example.com — https://example.com");
    await tools.call("s2", "browser_navigate", { url: "localhost:5173/x" });
    await tools.call("s1", "browser_navigate", { url: "back" });
    expect(host.log).toEqual(["navigate t1 https://example.com", "navigate t2 http://localhost:5173/x", "navigate t1 back"]);
    expect(host.list.map((t) => [t.id, t.owner])).toEqual([
      ["t1", "s1"],
      ["t2", "s2"],
    ]);
    expect(host.revealed).toEqual(["t1", "t2", "t1"]);

    // A closed tab is replaced by a new one on the next call.
    host.close("t1");
    await tools.call("s1", "browser_snapshot", {});
    expect(host.list.map((t) => t.id)).toEqual(["t2", "t3"]);

    // A blank tab the user opened is taken rather than adding another.
    const blank = await host.create(undefined);
    await tools.call("s3", "browser_snapshot", {});
    expect(host.list.find((t) => t.id === blank)!.owner).toBe("s3");

    // A session can pick another tab (the user's) to work in.
    const userTab = await host.create(undefined, "https://user.example");
    const listed = JSON.parse((await tools.call("s1", "browser_tabs", {})) as string);
    expect(listed.find((t: any) => t.id === userTab).owner).toBe("user");
    expect(listed.find((t: any) => t.id === "t2").owner).toBe("another session");
    expect(listed.find((t: any) => t.id === blank).owner).toBe("another session");
    expect(listed.find((t: any) => t.id === "t3")).toMatchObject({ current: true, owner: "you" });
    await tools.call("s1", "browser_tabs", { action: "select", tab_id: userTab });
    expect(host.list.find((t) => t.id === userTab)!.owner).toBe("s1");
    await tools.call("s1", "browser_press", { key: "Control+Shift+K" });
    expect(host.log.at(-1)).toBe(`press ${userTab} control+shift+K`);
  });

  it("clicks with real input where the element is, and from script when something covers it", async () => {
    const host = new FakeBrowser();
    const tools = new BrowserTools(host);
    host.page.locate = (a) => (a.ref === "e1" ? { x: 10, y: 20, hit: true, label: "Sign in" } : { x: 5, y: 5, hit: false, label: "Buy", covered: "div#cookie" });
    host.page.scriptClick = () => true;
    expect(await tools.call("s", "browser_click", { ref: "e1" })).toMatch(/^Clicked "Sign in"\. Now at /);
    expect(await tools.call("s", "browser_click", { ref: "e2" })).toMatch(/covered by div#cookie, clicked from script/);
    await tools.call("s", "browser_click", { x: 3, y: 4, double: true });
    expect(host.log.filter((l) => l.startsWith("click") || l.includes("scriptClick"))).toEqual([
      "click t1 10,20 left 1",
      'page t1 scriptClick {"ref":"e2"}',
      "click t1 3,4 left 2",
    ]);
    host.page.locate = () => ({ error: "Unknown ref e9: take a new browser_snapshot" });
    await expect(tools.call("s", "browser_click", { ref: "e9" })).rejects.toThrow(/Unknown ref e9/);
  });

  it("types into a field, replacing its content, and submits", async () => {
    const host = new FakeBrowser();
    const tools = new BrowserTools(host);
    host.page.focusField = (a) => ({ ok: true, label: `q clear=${a.clear}` });
    expect(await tools.call("s", "browser_type", { ref: "e3", text: "somnio", submit: true })).toMatch(/^Typed into q clear=true and pressed Enter/);
    await tools.call("s", "browser_type", { text: " more" });
    expect(host.log.filter((l) => !l.startsWith("page"))).toEqual(["insert t1 somnio", "press t1 Enter", "insert t1  more"]);
    expect(host.log.filter((l) => l.startsWith("page")).at(-1)).toContain('"clear":false');
  });

  it("returns screenshots as image content over MCP", async () => {
    const host = new FakeBrowser();
    const mcp = new McpServer([{ tools: () => [], call: async () => "" }], "1");
    mcp.addHost(new BrowserTools(host));
    const list = (await mcp.handle("s", { jsonrpc: "2.0", id: 1, method: "tools/list" })) as any;
    expect(list.result.tools.map((t: any) => t.name)).toContain("browser_screenshot");
    const init = (await mcp.handle("s", { jsonrpc: "2.0", id: 2, method: "initialize", params: {} })) as any;
    expect(init.result.instructions).toContain("browser_*");
    const shot = (await mcp.handle("s", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_screenshot", arguments: {} } })) as any;
    expect(shot.result.content[0]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(shot.result.content[1].text).toMatch(/800x600; browser_click x\/y use these pixels/);
    const js = (await mcp.handle("s", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_evaluate", arguments: { script: "1+1" } } })) as any;
    expect(JSON.parse(js.result.content[0].text)).toEqual({ ran: "1+1", id: "t1" });
  });

  it("reads addresses like a browser bar", () => {
    expect(normalizeUrl("example.com/a")).toBe("https://example.com/a");
    expect(normalizeUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeUrl("http://x.dev")).toBe("http://x.dev");
    expect(normalizeUrl("about:blank")).toBe("about:blank");
    expect(addressToUrl("docs.somnio.dev?x=1")).toBe("https://docs.somnio.dev?x=1");
    expect(addressToUrl("localhost:5173")).toBe("http://localhost:5173");
    expect(addressToUrl("how do refs work")).toBe("https://www.google.com/search?q=how%20do%20refs%20work");
    expect(addressToUrl("file:///tmp/a.html")).toBe("file:///tmp/a.html");
  });
});

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("browser tools in sessions", () => {
  it("reach any agent through Somnio's MCP server when the desktop app provides a browser", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-browser-"));
    const store = new Store(dataDir);
    store.saveSettings({ scanHistory: false, systemPrompt: "native" });
    store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.flush();
    const host = new FakeBrowser();
    server = await startServer({ dataDir, port: 0, browser: host });
    const m = server.manager;
    const a = await m.create({ agentId: "alpha", cwd: process.cwd() });
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    const last = async () => ([...(await m.open(a.id)).items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined)?.text;
    await m.send(a.id, `mcp browser_navigate {"url":"example.org"}`);
    expect(await waitFor(async () => ((await last())?.startsWith("Opened") ? await last() : undefined))).toBe("Opened Title of https://example.org — https://example.org");
    expect(host.list[0].owner).toBe(a.id);
    // The reply can arrive before the turn ends; a second send while it runs is refused as busy.
    await waitFor(async () => (await m.open(a.id)).summary.status === "idle");
    await m.send(a.id, `mcp browser_screenshot {}`);
    expect(await waitFor(async () => ((await last())?.startsWith("[image") ? await last() : undefined))).toMatch(/^\[image image\/png 12\]/);
  });
});
