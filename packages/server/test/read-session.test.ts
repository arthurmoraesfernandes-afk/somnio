import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptItem } from "@somnio/protocol";

import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-read-"));
  const store = new Store(dataDir);
  store.saveSettings({ scanHistory: false, systemPrompt: "native" });
  store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.flush();
  server = await startServer({ dataDir, port: 0 });
  return server.manager;
}

const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;

/** A report of `n` characters with numbered findings, so a missing part shows. */
const report = (n: number) => Array.from({ length: Math.ceil(n / 20) }, (_, i) => `finding ${String(i).padStart(10, "0")}. `).join("").slice(0, n);

describe("read_session", () => {
  it("returns a long final report whole, and pages one past a page with item and offset", async () => {
    const m = await setup();
    const reader = await m.create({ agentId: "alpha", cwd: process.cwd() });
    const s = await m.create({ agentId: "alpha", cwd: process.cwd(), prompt: report(9000) });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && !!lastAssistant((await m.open(s.id)).items));
    const mid = lastAssistant((await m.open(s.id)).items)!.text;
    expect(mid.length).toBeGreaterThan(8000);
    // Over the old 4000-character clip, under a page: all of it, with no clip note.
    const whole = await m.mcpHost.call(reader.id, "read_session", { session_id: s.id });
    expect(whole).toContain(mid);
    expect(whole).not.toContain(`of ${mid.length} characters`);
    // The long prompt before it is a preview that says how to read the rest.
    expect(whole).toMatch(/\[user\]\nfinding[^]*\(clipped at 2000 of 9000 characters; read_session with item \d+ and offset 2000 returns the rest\)/);

    await m.send(s.id, report(50000));
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle" && lastAssistant((await m.open(s.id)).items)!.text.length > 41000);
    const o = await m.open(s.id);
    const big = lastAssistant(o.items)!.text;
    const index = o.items.lastIndexOf(lastAssistant(o.items)!);
    const first = await m.mcpHost.call(reader.id, "read_session", { session_id: s.id });
    expect(first).toContain(big.slice(0, 20000));
    expect(first).toContain(`(clipped at 20000 of ${big.length} characters; read_session with item ${index} and offset 20000 returns the rest)`);
    // The earlier, older report is a preview that says the same.
    expect(first).toContain(`of ${mid.length} characters; read_session with item`);

    // Paging returns the rest, part by part, and says what is left.
    let got = big.slice(0, 20000);
    let offset = 20000;
    for (let guard = 0; offset < big.length && guard < 10; guard++) {
      const page = await m.mcpHost.call(reader.id, "read_session", { session_id: s.id, item: index, offset });
      const body = page.slice(page.indexOf(`[item ${index}, assistant: characters ${offset} to `));
      const header = body.slice(0, body.indexOf("\n"));
      const to = Number(/to (\d+) of/.exec(header)![1]);
      got += body.slice(header.length + 1, header.length + 1 + (to - offset));
      if (to < big.length) expect(body).toContain(`(${big.length - to} more characters; read_session with item ${index} and offset ${to} returns the next part)`);
      else expect(body).not.toContain("more characters");
      offset = to;
    }
    expect(got).toBe(big);
    await expect(m.mcpHost.call(reader.id, "read_session", { session_id: s.id, item: 99999 })).rejects.toThrow(/No item 99999/);
  });

  it("points a nested session's turn-end preview at read_session", async () => {
    const m = await setup();
    const parent = await m.create({ agentId: "alpha", cwd: process.cwd() });
    await waitFor(async () => (await m.open(parent.id)).summary.status === "idle");
    const res = JSON.parse(await m.mcpHost.call(parent.id, "start_session", { agent: "alpha", prompt: report(3000) }));
    await waitFor(async () => (await m.open(parent.id)).items.some((i) => i.type === "user" && i.text.includes("first 400 of")));
    const note = (await m.open(parent.id)).items.find((i) => i.type === "user" && i.text.includes("first 400 of")) as { text: string };
    expect(note.text).toMatch(new RegExp(`first 400 of \\d+ characters; read_session with session_id "${res.session_id}" returns all of it`));
  });
});
