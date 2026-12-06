import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ServerEvent } from "@somnio/protocol";

import { SessionManager } from "../src/sessions.js";
import { Store } from "../src/store.js";

export const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

export function tempStore(): Store {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-test-"));
  const store = new Store(dir);
  // Tests check what the agent receives, so Somnio's own system prompt stays out unless a test turns it on.
  store.saveSettings({ scanHistory: false, systemPrompt: "native" });
  return store;
}

export async function waitFor<T>(fn: () => T | Promise<T | undefined | null | false> | undefined | null | false, timeout = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    let v: T | undefined | null | false;
    try {
      v = await fn();
    } catch {
      v = undefined;
    }
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function recordEvents(m: SessionManager): { event: ServerEvent; data: any }[] {
  const log: { event: ServerEvent; data: any }[] = [];
  m.on("event", (event, data) => log.push({ event, data }));
  return log;
}
