import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cachedModels, persistModels } from "../src/catalog.js";
import { execQuiet, probeVersion, resolveCommand } from "../src/proc.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

function historyStore() {
  const store = tempStore();
  store.saveSettings({ scanHistory: true });
  store.saveAgent({ ...store.agent("claude")!, historyDir: path.join(fixtures, "claude") });
  for (const a of store.agents()) if (a.id !== "claude") store.saveAgent({ ...a, enabled: false });
  return store;
}

describe("history cache", () => {
  it("is written one line per file, read back, and left alone when nothing changed", async () => {
    const store = historyStore();
    const file = path.join(store.dataDir, "history-cache.json");
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    await waitFor(() => fs.existsSync(file));
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(JSON.parse(lines[0]!)).toHaveProperty("v");
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines.slice(1)) expect(Array.isArray(JSON.parse(l))).toBe(true);
    const ids = mgr.list().map((s) => s.id).sort();
    await mgr.shutdown();
    // A fresh manager lists the same from the cache, and an unchanged rescan doesn't rewrite it.
    const mtime = fs.statSync(file).mtimeMs;
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    expect(mgr.list().map((s) => s.id).sort()).toEqual(ids);
    await mgr.shutdown();
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });

  it("reads a cache in the old single-object format and rewrites it", async () => {
    const store = historyStore();
    const file = path.join(store.dataDir, "history-cache.json");
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    await mgr.shutdown();
    const rows = fs.readFileSync(file, "utf8").trim().split("\n");
    const head = JSON.parse(rows[0]!) as { v: number };
    const files = Object.fromEntries(rows.slice(1).map((l) => JSON.parse(l) as [string, unknown]));
    fs.writeFileSync(file, JSON.stringify({ v: head.v, files }));
    mgr = new SessionManager(store);
    await mgr.refreshHistory();
    expect(mgr.list().some((s) => s.id === "h:claude:sess-1")).toBe(true);
    await mgr.shutdown();
    expect(fs.readFileSync(file, "utf8").split("\n").length).toBeGreaterThan(2);
  });
});

describe("resolveCommand", () => {
  it("finds a command on PATH and notices it going away", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-path-"));
    const name = process.platform === "win32" ? "somnio-probe-x.cmd" : "somnio-probe-x";
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, "");
    const env = { PATH: dir, PATHEXT: ".CMD;.EXE" };
    expect(resolveCommand("somnio-probe-x", env)?.toLowerCase()).toBe(bin.toLowerCase());
    fs.rmSync(bin);
    expect(resolveCommand("somnio-probe-x", env)).toBeNull();
  });
});

describe("probes", () => {
  it("run a program on a worker thread and hand back its output and exit code", async () => {
    const env = { ...process.env } as Record<string, string>;
    const ok = await execQuiet(process.execPath, ["-e", "console.log('hi'); console.error('e')"], { env, timeout: 10_000 }, true);
    expect(ok).toEqual({ err: null, stdout: "hi\n", stderr: "e\n" });
    const bad = await execQuiet(process.execPath, ["-e", "process.exit(1)"], { env, timeout: 10_000 }, true);
    expect(bad.err?.code).toBe(1);
  });

  it("remember a version until the program or its script changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-ver-"));
    const script = path.join(dir, "v.js");
    fs.writeFileSync(script, "console.log('1.0')");
    const env = { ...process.env } as Record<string, string>;
    expect(await probeVersion(process.execPath, env, [script])).toBe("1.0");
    expect(await probeVersion(process.execPath, env, [script])).toBe("1.0");
    // An upgraded script (a different size) is asked again.
    fs.writeFileSync(script, "console.log('2.0.0')");
    expect(await probeVersion(process.execPath, env, [script])).toBe("2.0.0");
  });
});

describe("model lists", () => {
  it("are kept on disk by digest only", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-models-")), "models-cache.json");
    await persistModels(file);
    const key = `k-${Math.random()}`;
    let loads = 0;
    expect(await cachedModels(key, async () => (loads++, [{ id: "m1", label: "M1" }]))).toEqual([{ id: "m1", label: "M1" }]);
    await waitFor(() => fs.existsSync(file), 5000);
    const saved = fs.readFileSync(file, "utf8");
    // Keys name the agent's env (secrets included): only digests are written.
    expect(saved).not.toContain(key);
    expect(Object.keys(JSON.parse(saved))).toHaveLength(1);
    expect(loads).toBe(1);
  });
});
