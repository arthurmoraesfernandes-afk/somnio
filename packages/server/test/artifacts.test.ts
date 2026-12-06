import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import type { TranscriptItem } from "@somnio/protocol";

import { ArtifactStore, ArtifactTools, artifactPage, kindOfPath, sniffKind } from "../src/artifacts.js";
import { readImage } from "../src/files.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { fixtures, waitFor } from "./helpers.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-art-"));

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("artifact kinds", () => {
  it("are guessed from content and file names", () => {
    expect(sniffKind("<!DOCTYPE html><html></html>")).toBe("html");
    expect(sniffKind('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')).toBe("svg");
    expect(sniffKind('{"$schema":"https://vega.github.io/schema/vega-lite/v6.json","mark":"bar"}')).toBe("vega-lite");
    expect(sniffKind('{"$schema":"https://vega.github.io/schema/vega/v6.json"}')).toBe("vega");
    expect(sniffKind("flowchart TD\n A --> B")).toBe("mermaid");
    expect(sniffKind('import { useState } from "react";\nexport default function App() { return <div/>; }')).toBe("react");
    expect(sniffKind("# Notes\n\nSome text")).toBe("markdown");
    expect(kindOfPath("/x/page.HTML")).toBe("html");
    expect(kindOfPath("/x/App.tsx")).toBe("react");
    expect(kindOfPath("/x/chart.vl.json")).toBe("vega-lite");
    expect(kindOfPath("/x/data.json")).toBeUndefined();
  });
});

describe("artifact store", () => {
  it("keeps versions on disk and reloads them", async () => {
    const dir = tmp();
    const store = new ArtifactStore(dir);
    const changes: number[] = [];
    store.onChange((l) => changes.push(l.length));
    const a = await store.publish({ title: "Chart", content: "graph TD\nA-->B", sessionId: "s1", agentId: "claude" });
    expect(a).toMatchObject({ kind: "mermaid", version: 1, sessionId: "s1", agentId: "claude" });
    expect(a.id).toMatch(/^art_[a-z0-9]{16}$/);
    const b = await store.publish({ id: a.id, title: "Chart 2", content: "graph TD\nA-->C", sessionId: "s2" });
    expect(b).toMatchObject({ id: a.id, version: 2, title: "Chart 2", sessionId: "s2", createdAt: a.createdAt });
    await expect(store.publish({ id: a.id, title: "x", content: "<svg/>", kind: "svg" })).rejects.toThrow(/mermaid/);
    await expect(store.publish({ id: "art_0000000000000000", title: "x", content: "y" })).rejects.toThrow(/No artifact/);
    await expect(store.publish({ title: " ", content: "y" })).rejects.toThrow(/title/);
    await expect(store.publish({ title: "x", content: "y", kind: "exe" as never })).rejects.toThrow(/Unknown kind/);
    expect(changes).toEqual([1, 1]);

    const again = new ArtifactStore(dir);
    expect((await again.get(a.id)).content).toBe("graph TD\nA-->C");
    const v1 = await again.get(a.id, 1);
    expect(v1.content).toBe("graph TD\nA-->B");
    expect(v1.versions.map((v) => v.sessionId)).toEqual(["s1", "s2"]);
    expect(again.list("s1").map((x) => x.id)).toEqual([a.id]);
    expect(again.list("s3")).toEqual([]);
    await again.delete(a.id);
    expect(again.list()).toEqual([]);
    expect(fs.existsSync(path.join(dir, a.id))).toBe(false);
    await expect(again.delete("../etc")).rejects.toThrow();
  });

  it("numbers concurrent versions of one artifact in order", async () => {
    const store = new ArtifactStore(tmp());
    const a = await store.publish({ title: "A", content: "# 1" });
    const all = await Promise.all([2, 3, 4, 5].map((n) => store.publish({ id: a.id, title: "A", content: `# ${n}` })));
    expect(all.map((m) => m.version)).toEqual([2, 3, 4, 5]);
    expect((await new ArtifactStore(store.dir).get(a.id, 5)).content).toBe("# 5");
  });

  it("wraps non-html kinds in a page that cannot close its script tag early", () => {
    const page = artifactPage({ title: "<T>", kind: "markdown" }, "</script><script>alert(1)</script>");
    expect(page.type).toMatch(/text\/html/);
    expect(page.body).not.toContain("</script><script>alert(1)");
    expect(page.body).toContain("<title>&#60;T></title>");
    expect(artifactPage({ title: "s", kind: "svg" }, "<svg/>").type).toMatch(/image\/svg\+xml/);
    expect(artifactPage({ title: "r", kind: "react" }, "export default () => <b/>").body).toContain("esm.sh");
  });
});

describe("artifact tools", () => {
  it("publish from content or a file, list and read", async () => {
    const store = new ArtifactStore(tmp());
    const tools = new ArtifactTools(store, () => "http://127.0.0.1:9", () => "codex");
    const out = await tools.call("s1", "artifact_publish", { title: "Page", content: "<!doctype html><p>hi</p>" });
    const id = /artifact: (art_[a-z0-9]+)@1/.exec(out)![1]!;
    expect(out).toContain(`http://127.0.0.1:9/a/${id}/`);
    expect(store.meta(id)).toMatchObject({ kind: "html", agentId: "codex", sessionId: "s1" });

    const file = path.join(tmp(), "flow.mmd");
    fs.writeFileSync(file, "sequenceDiagram\nA->>B: hi");
    const out2 = await tools.call("s2", "artifact_publish", { title: "Flow", path: file });
    expect(out2).toContain("(mermaid, version 1)");
    expect(await tools.call("s2", "artifact_list", { mine: true })).toMatch(/mermaid {2}v1 {2}Flow {2}\(this session\)/);
    expect(await tools.call("s1", "artifact_read", { id })).toContain("<p>hi</p>");
    await expect(tools.call("s1", "artifact_publish", { title: "x" })).rejects.toThrow(/content or path/);
  });
});

describe("artifacts over the local server", () => {
  const get = (url: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      http
        .get(url, { headers }, (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        })
        .on("error", reject);
    });

  it("an agent publishes through Somnio's MCP server; the page is served sandboxed", async () => {
    const dataDir = tmp();
    const store = new Store(dataDir);
    store.saveSettings({ scanHistory: false, systemPrompt: "native" });
    store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
    store.flush();
    server = await startServer({ dataDir, port: 0 });
    const m = server.manager;
    const s = await m.create({ agentId: "alpha", cwd: process.cwd() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    await m.send(s.id, `mcp artifact_publish {"title":"Hello","content":"<!doctype html><h1>Hello</h1>"}`);
    const text = await waitFor(async () => {
      const items = (await m.open(s.id)).items as TranscriptItem[];
      const a = [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;
      return a?.text.includes("artifact:") ? a.text : undefined;
    });
    const id = /artifact: (art_[a-z0-9]+)/.exec(text)![1]!;
    const url = /URL: (\S+)/.exec(text)![1]!;
    expect(url).toBe(`${server.url}/a/${id}/`);

    const page = await get(url);
    expect(page.status).toBe(200);
    expect(page.body).toBe("<!doctype html><h1>Hello</h1>");
    expect(page.headers["content-security-policy"]).toMatch(/^sandbox allow-scripts/);
    expect(page.headers["content-security-policy"]).not.toMatch(/allow-same-origin/);
    expect((await get(`${server.url}/a/${id}/1/`)).status).toBe(200);
    expect((await get(`${server.url}/a/${id}/9/`)).status).toBe(404);
    expect((await get(`${server.url}/a/${id}`)).status).toBe(308);
    expect((await get(`${server.url}/a/art_0000000000000000/`)).status).toBe(404);
  });

  it("refuses the RPC socket to sandboxed pages and other sites", async () => {
    server = await startServer({ dataDir: tmp(), port: 0 });
    const open = (origin?: string) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`${server!.url.replace("http", "ws")}/ws`, origin ? { origin } : {});
        ws.on("open", () => {
          ws.close();
          resolve(true);
        });
        ws.on("error", () => resolve(false));
      });
    expect(await open("null")).toBe(false);
    expect(await open("https://example.com")).toBe(false);
    expect(await open(server.url)).toBe(true);
    expect(await open("http://localhost:5317")).toBe(true);
    expect(await open("http://localhost:8080")).toBe(false);
    // A name pointed at this machine (DNS rebinding) is refused even when it matches the Host header.
    const port = new URL(server.url).port;
    const rebound = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${server!.url.replace("http", "ws")}/ws`, { origin: `http://evil.test:${port}`, headers: { host: `evil.test:${port}` } });
      ws.on("open", () => (ws.close(), resolve(true)));
      ws.on("error", () => resolve(false));
    });
    expect(rebound).toBe(false);
    expect(await open()).toBe(true);
  });
});

describe("local images", () => {
  it("are read by extension only, within a size limit", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "a.png"), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(dir, "secret.txt"), "x");
    expect(await readImage("a.png", dir)).toEqual({ mimeType: "image/png", data: "iVBORw==" });
    expect(await readImage(`file://${path.join(dir, "a.png").replace(/\\/g, "/").replace(/^(?=[A-Za-z]:)/, "/")}`)).toMatchObject({ mimeType: "image/png" });
    await expect(readImage("secret.txt", dir)).rejects.toThrow(/Not an image/);
    await expect(readImage("none.png", dir)).rejects.toThrow(/No such file/);
  });
});
