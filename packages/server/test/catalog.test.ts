import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { cachedCatalog, clearCatalogCache, fetchCatalog, mergeModels, parseCatalog } from "../src/catalog.js";
import { BUILTIN_AGENTS } from "../src/defaults.js";
import { startServer } from "../src/server.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

// A local stand-in for an OpenAI-style /models endpoint such as OpenRouter's.
let catalogServer: http.Server;
let catalogUrl = "";
let hits = 0;
let failNext = false;
beforeAll(async () => {
  catalogServer = http.createServer((req, res) => {
    hits++;
    if (failNext) {
      failNext = false;
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "vendor/alpha", name: "Alpha", description: "first" }, { id: "fake-large", name: "Large again" }, { id: "vendor/beta" }, { nope: true }] }));
  });
  await new Promise<void>((r) => catalogServer.listen(0, "127.0.0.1", r));
  catalogUrl = `http://127.0.0.1:${(catalogServer.address() as any).port}/models`;
});
afterAll(() => new Promise<void>((r) => catalogServer.close(() => r())));
beforeEach(() => {
  clearCatalogCache();
  hits = 0;
  failNext = false;
});

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

describe("model catalog", () => {
  it("parses OpenAI-style lists with a prefix and merges without duplicates", () => {
    expect(parseCatalog({ data: [{ id: "a/b", name: "AB" }, { id: "a/b" }, { id: "c" }, {}] }, "p/")).toEqual([
      { id: "p/a/b", label: "AB" },
      { id: "p/c", label: "c" },
    ]);
    expect(parseCatalog(["x", "y"]).map((m) => m.id)).toEqual(["x", "y"]);
    expect(parseCatalog({ unexpected: 1 })).toEqual([]);
    expect(mergeModels([{ id: "a", label: "A" }], [{ id: "a", label: "other" }, { id: "b", label: "B" }]).map((m) => m.label)).toEqual(["A", "B"]);
  });

  it("caches fetches and falls back to the last good list when a refresh fails", async () => {
    const first = await fetchCatalog(catalogUrl, "p/");
    expect(first.map((m) => m.id)).toEqual(["p/vendor/alpha", "p/fake-large", "p/vendor/beta"]);
    await fetchCatalog(catalogUrl, "p/");
    expect(hits).toBe(1);
    expect(cachedCatalog(catalogUrl, "p/")).toEqual(first);
    // A different prefix is its own list.
    expect((await fetchCatalog(catalogUrl)).map((m) => m.id)[0]).toBe("vendor/alpha");
    clearCatalogCache();
    failNext = true;
    await expect(fetchCatalog(catalogUrl, "p/")).rejects.toThrow(/503/);
    // A fetch that throws before its first await does not leave a stuck in-flight entry.
    let calls = 0;
    const throwing = (() => {
      calls++;
      throw new TypeError("Invalid URL");
    }) as unknown as typeof fetch;
    await expect(fetchCatalog("not a url", "", throwing)).rejects.toThrow(/Invalid URL/);
    await expect(fetchCatalog("not a url", "", throwing)).rejects.toThrow(/Invalid URL/);
    expect(calls).toBe(2);
  });

  it("ships OpenRouter as its own agent with the live catalog", () => {
    const or = BUILTIN_AGENTS.find((a) => a.id === "openrouter");
    expect(or).toMatchObject({ name: "OpenRouter", driver: "acp", modelsUrl: "https://openrouter.ai/api/v1/models", modelPrefix: "openrouter/" });
    expect(JSON.parse(or!.env.OPENCODE_CONFIG_CONTENT!)).toEqual({ enabled_providers: ["openrouter"] });
  });

  it("adds the catalog to a live session's models and lets a catalog-only model be picked", async () => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true, modelsUrl: catalogUrl });
    mgr = new SessionManager(store);
    const s = await mgr.create({ agentId: "fake", cwd: process.cwd() });
    const ids = async () => (await mgr!.open(s.id)).options.models.map((m) => m.id);
    // The CLI's own models come first; the catalog adds what the CLI does not list.
    await waitFor(async () => (await ids()).includes("vendor/beta") && (await ids()).includes("fake-small"));
    expect(await ids()).toEqual(["fake-small", "fake-large", "vendor/alpha", "vendor/beta"]);
    await mgr.setModel(s.id, "vendor/alpha");
    await waitFor(async () => (await mgr!.open(s.id)).summary.model === "vendor/alpha");
    // Later model lists from the CLI keep the catalog merged in.
    expect(await ids()).toContain("vendor/beta");
  });

  it("serves the catalog through agents.models alongside the CLI's own list and extra models", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-srv-"));
    const srv = await startServer({ dataDir, port: 0 });
    try {
      srv.store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true, modelsUrl: catalogUrl, modelPrefix: "x/", extraModels: ["mine", "x/vendor/beta"] });
      const ws = new WebSocket(`${srv.url.replace("http", "ws")}/ws`);
      const msgs: any[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
      await new Promise((r) => ws.once("open", r));
      ws.send(JSON.stringify({ id: 1, method: "agents.models", params: { id: "fake" } }));
      const reply = await waitFor(() => msgs.find((x) => x.id === 1), 8000);
      expect(reply.result.map((m: any) => m.id)).toEqual(["fake-small", "fake-large", "x/vendor/alpha", "x/fake-large", "x/vendor/beta", "mine"]);
      ws.close();
    } finally {
      await srv.close();
    }
  });
});
