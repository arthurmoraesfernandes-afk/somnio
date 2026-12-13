import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { claudeHistory, claudeOrigin } from "../src/history/claude.js";
import { codexHistory, codexOrigin } from "../src/history/codex.js";
import { geminiHistory } from "../src/history/gemini.js";
import { pool, scanHistory } from "../src/history/common.js";

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

describe("claude history", () => {
  it("separates desktop, cli and subagent sessions and nests subagents", async () => {
    const entries = await scanHistory(claudeHistory, path.join(fx, "claude"), "claude");
    const byId = Object.fromEntries(entries.map((e) => [e.id, e]));
    expect(byId["h:claude:sess-1"]).toMatchObject({ origin: "desktop", kind: "top", title: "Parser refactor", cwd: "C:\\proj", model: "claude-opus-5-5" });
    expect(byId["h:claude:sess-2"]).toMatchObject({ origin: "cli", kind: "top", title: "hello from terminal" });
    expect(byId["h:claude:sess-3"]).toMatchObject({ origin: "desktop", title: "late marker" });
    expect(byId["h:claude:sess-1:agent-abc123"]).toMatchObject({ kind: "subagent", parentId: "h:claude:sess-1", origin: "desktop" });
  });

  it("parses the transcript and links the subagent tool to its child session", async () => {
    const entries = await scanHistory(claudeHistory, path.join(fx, "claude"), "claude");
    const items = await claudeHistory.load(entries.find((e) => e.id === "h:claude:sess-1")!);
    expect(items.map((i) => i.type)).toEqual(["user", "thinking", "assistant", "tool", "user"]);
    const tool = items.find((i) => i.type === "tool") as any;
    expect(tool).toMatchObject({ kind: "agent", status: "done", output: "Found parser.ts", childSessionId: "h:claude:sess-1:agent-abc123" });
    expect((items[4] as any).text).toBe("/compact");
  });

  it("maps entrypoints", () => {
    expect(claudeOrigin("cli")).toBe("cli");
    expect(claudeOrigin("claude-desktop")).toBe("desktop");
    expect(claudeOrigin("claude-vscode")).toBe("ide");
    expect(claudeOrigin("sdk-ts")).toBe("sdk");
    expect(claudeOrigin("remote_projects")).toBe("cloud");
    expect(claudeOrigin(undefined)).toBe("unknown");
  });
});

describe("codex history", () => {
  it("reads rollouts, origins and subagent parents", async () => {
    const entries = await scanHistory(codexHistory, path.join(fx, "codex"), "codex");
    const byNative = Object.fromEntries(entries.map((e) => [e.nativeId, e]));
    expect(byNative["00000000-0000-4000-8000-000000000010"]).toMatchObject({ origin: "cli", kind: "top", title: "List the files in the repo." });
    expect(byNative["sub-thread-1"]).toMatchObject({ kind: "subagent", parentId: "h:codex:00000000-0000-4000-8000-000000000010" });
    expect(byNative["desk-thread-1"]).toMatchObject({ origin: "desktop" });
    const items = await codexHistory.load(byNative["00000000-0000-4000-8000-000000000010"]!);
    expect(items.map((i) => i.type)).toEqual(["user", "thinking", "tool", "assistant"]);
    expect(items[2]).toMatchObject({ title: "ls -la", output: "README.md and package.json" });
  });

  it("classifies sources", () => {
    expect(codexOrigin("vscode", "codex_vscode").origin).toBe("ide");
    expect(codexOrigin("exec", "codex_exec").origin).toBe("sdk");
    expect(codexOrigin("cli", "codex_cli_rs").origin).toBe("cli");
    expect(codexOrigin("vscode", "somnio").origin).toBe("somnio");
    expect(codexOrigin("vscode", "Codex Desktop").origin).toBe("desktop");
  });
});

describe("gemini history", () => {
  it("applies $set patches, replaced ids and the project root", async () => {
    const entries = await scanHistory(geminiHistory, path.join(fx, "gemini"), "gemini");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ cwd: "C:/Example/gemini-project-alpha", origin: "cli", kind: "top", model: "gemini-2.5-pro" });
    const items = await geminiHistory.load(entries[0]!);
    expect(items.map((i) => i.type)).toEqual(["user", "assistant", "assistant"]);
    expect((items[0] as any).text).toContain("edited");
  });

  it("leaves out a session that holds only Gemini's setup context (written by every ACP start)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-gem-"));
    const chats = path.join(root, "p", "chats");
    fs.mkdirSync(chats, { recursive: true });
    const head = (id: string) => JSON.stringify({ sessionId: id, startTime: "2026-12-05T23:32:15.533Z", lastUpdated: "2026-12-05T23:32:15.533Z", kind: "main" });
    const seed = JSON.stringify({ id: "s", type: "user", content: [{ text: "<session_context>\nThis is the Gemini CLI." }] });
    fs.writeFileSync(path.join(chats, "session-a.jsonl"), [head("empty"), seed].join("\n") + "\n");
    fs.writeFileSync(path.join(chats, "session-b.jsonl"), [head("real"), seed, JSON.stringify({ id: "u", type: "user", content: [{ text: "hello" }] })].join("\n") + "\n");
    const entries = await scanHistory(geminiHistory, root, "gemini");
    expect(entries.map((e) => e.nativeId)).toEqual(["real"]);
  });
});

describe("large histories", () => {
  it("scans thousands of files with bounded concurrency and reuses the cache", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-big-"));
    // Written in parallel: one file after another, Windows (and its scanner) takes seconds over 3000 of them.
    const files: [string, string][] = [];
    for (let p = 0; p < 20; p++) {
      const dir = path.join(root, `proj-${p}`);
      fs.mkdirSync(dir);
      for (let i = 0; i < 150; i++) files.push([path.join(dir, `s-${p}-${i}.jsonl`), JSON.stringify({ type: "user", sessionId: `s-${p}-${i}`, entrypoint: "cli", cwd: "/x", timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: `hello ${i}` } }) + "\n"]);
    }
    await pool(files, 32, ([file, text]) => fs.promises.writeFile(file, text));
    const cache = new Map();
    const first = await scanHistory(claudeHistory, root, "claude", cache, 32);
    expect(first).toHaveLength(3000);
    let reads = 0;
    const counting = { ...claudeHistory, summarize: (f: any, a: string) => (reads++, claudeHistory.summarize(f, a)) };
    const second = await scanHistory(counting, root, "claude", cache, 32);
    expect(second).toHaveLength(3000);
    expect(reads).toBe(0);
    // Not awaited: removing 3000 files is no part of the scan.
    fs.rm(root, { recursive: true, force: true }, () => undefined);
  });
});
