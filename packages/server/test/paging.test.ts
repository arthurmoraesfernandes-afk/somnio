import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { sameFolder, sessionMatches } from "@somnio/protocol";

import { scanHistory } from "../src/history/common.js";
import { codexHistory } from "../src/history/codex.js";
import { SessionManager } from "../src/sessions.js";
import { tempStore } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

const iso = (min: number) => new Date(Date.UTC(2026, 10, 1, 10, min)).toISOString();

/** A Claude history dir: n top-level sessions a minute apart, the given entrypoint for each. */
function history(n: number, entry: (i: number) => string, extra?: (dir: string) => void): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-page-"));
  const dir = path.join(root, "C--proj");
  fs.mkdirSync(dir);
  for (let i = 0; i < n; i++) {
    const rec = (uuid: string, min: number, role: string) =>
      JSON.stringify({ type: role, sessionId: `s${i}`, uuid, entrypoint: entry(i), cwd: "C:\\proj", timestamp: iso(min), message: { role, content: role === "user" ? `prompt ${i}` : [{ type: "text", text: "ok" }] } });
    fs.writeFileSync(path.join(dir, `s${i}.jsonl`), [rec("u", i, "user"), rec("a", i, "assistant")].join("\n") + "\n");
  }
  extra?.(dir);
  return root;
}

function manager(root: string): SessionManager {
  const store = tempStore();
  store.saveSettings({ scanHistory: true });
  store.saveAgent({ ...store.agent("claude")!, historyDir: root });
  for (const a of store.agents()) if (a.id !== "claude") store.saveAgent({ ...a, enabled: false });
  mgr = new SessionManager(store);
  return mgr;
}

describe("session list paging", () => {
  it("pages top-level rows newest first and reports facets", async () => {
    const m = manager(history(7, () => "claude-desktop"));
    await m.refreshHistory();
    const p1 = m.page({ origins: ["desktop"], limit: 3 });
    expect(p1.sessions.map((s) => s.nativeId)).toEqual(["s6", "s5", "s4"]);
    expect(p1).toMatchObject({ total: 7, origins: ["desktop"], agents: ["claude"] });
    const p2 = m.page({ origins: ["desktop"], after: p1.next, limit: 3 });
    expect(p2.sessions.map((s) => s.nativeId)).toEqual(["s3", "s2", "s1"]);
    const p3 = m.page({ origins: ["desktop"], after: p2.next, limit: 3 });
    expect(p3.sessions.map((s) => s.nativeId)).toEqual(["s0"]);
    expect(p3.next).toBeUndefined();
  });

  it("narrows the list to one folder", async () => {
    const m = manager(history(3, () => "claude-desktop"));
    await m.refreshHistory();
    expect(m.page({ origins: ["desktop"], cwd: "c:\\PROJ\\" }).total).toBe(3);
    expect(m.page({ origins: ["desktop"], cwd: "C:\\other" }).total).toBe(0);
    expect(sameFolder("/home/a/p/", "/home/a/p")).toBe(true);
    expect(sameFolder("/home/a/P", "/home/a/p")).toBe(false);
    expect(sameFolder("C:/proj", "c:\\proj")).toBe(true);
  });

  it("continues after the last row seen even when an earlier row leaves the list", async () => {
    const m = manager(history(6, () => "claude-desktop"));
    await m.refreshHistory();
    const p1 = m.page({ origins: ["desktop"], limit: 3 });
    await m.update("h:claude:s5", { archived: true });
    expect(m.page({ origins: ["desktop"], after: p1.next, limit: 3 }).sessions.map((s) => s.nativeId)).toEqual(["s2", "s1", "s0"]);
    expect(m.page({ origins: ["desktop"], after: "not json", limit: 1 }).sessions.map((s) => s.nativeId)).toEqual(["s4"]);
  });

  it("finds the last message time behind a final record larger than the tail window", async () => {
    const root = history(1, () => "claude-desktop", (dir) => {
      const big = JSON.stringify({ type: "user", sessionId: "big", uuid: "b", entrypoint: "cli", cwd: "/p", timestamp: iso(30), message: { role: "user", content: "x".repeat(200 * 1024) } });
      const first = JSON.stringify({ type: "user", sessionId: "big", uuid: "a", entrypoint: "cli", cwd: "/p", timestamp: iso(20), message: { role: "user", content: "start" } });
      const f = path.join(dir, "big.jsonl");
      fs.writeFileSync(f, first + "\n" + big + "\n");
      const later = new Date(Date.UTC(2026, 11, 5));
      fs.utimesSync(f, later, later);
    });
    const m = manager(root);
    await m.refreshHistory();
    expect(m.list().find((s) => s.nativeId === "big")!.updatedAt).toBe(Date.parse(iso(30)));
  });

  it("lists only Somnio sessions unless asked for all or a source", async () => {
    const m = manager(history(6, (i) => ["sdk-cli", "cli", "claude-desktop"][i % 3]!));
    await m.refreshHistory();
    expect(m.page({}).sessions).toEqual([]);
    expect(m.page({ origins: ["desktop"] }).sessions.map((s) => s.nativeId)).toEqual(["s5", "s2"]);
    // A picked source shows without the all toggle.
    expect(m.page({ origins: ["cli"] }).sessions.map((s) => s.nativeId)).toEqual(["s4", "s1"]);
    expect(m.page({ all: true }).total).toBe(6);
    expect(m.page({ all: true, origins: ["cli"] }).sessions.map((s) => s.nativeId)).toEqual(["s4", "s1"]);
  });

  it("brings subagents with their parent and keeps the parent of a matching subagent", async () => {
    const m = manager(
      history(3, () => "claude-desktop", (dir) => {
        fs.mkdirSync(path.join(dir, "s0", "subagents"), { recursive: true });
        const r = JSON.stringify({ type: "user", sessionId: "s0", uuid: "x", isSidechain: true, cwd: "C:\\proj", timestamp: iso(1), message: { role: "user", content: "needle task" } });
        fs.writeFileSync(path.join(dir, "s0", "subagents", "agent-1.jsonl"), r + "\n");
      }),
    );
    await m.refreshHistory();
    const all = m.page({ origins: ["desktop"] });
    expect(all.total).toBe(3);
    expect(all.sessions.map((s) => s.id)).toContain("h:claude:s0:agent-1");
    const found = m.page({ origins: ["desktop"], query: "needle" });
    expect(found.sessions.map((s) => s.id)).toEqual(["h:claude:s0", "h:claude:s0:agent-1"]);
    expect(m.page({ origins: ["desktop"], subagents: false }).sessions.some((s) => s.kind === "subagent")).toBe(false);
  });

  it("takes recency from the last message, not from a later touch of the file", async () => {
    const root = history(2, () => "claude-desktop");
    const file = path.join(root, "C--proj", "s0.jsonl");
    const touched = new Date(Date.UTC(2026, 11, 5, 20, 28));
    fs.utimesSync(file, touched, touched);
    const m = manager(root);
    await m.refreshHistory();
    const s0 = m.list().find((s) => s.nativeId === "s0")!;
    expect(s0.updatedAt).toBe(Date.parse(iso(0)));
    expect(m.page({ origins: ["desktop"] }).sessions[0]!.nativeId).toBe("s1");
  });

  it("takes Codex recency from the last record too", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cx-"));
    const dir = path.join(root, "2026", "11", "01");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, "rollout-x.jsonl");
    const meta = { timestamp: iso(0), type: "session_meta", payload: { id: "cx-1", cwd: "/p", originator: "codex_cli_rs", timestamp: iso(0) } };
    const msg = { timestamp: iso(9), type: "event_msg", payload: { type: "user_message", message: "hello" } };
    fs.writeFileSync(f, JSON.stringify(meta) + "\n" + JSON.stringify(msg) + "\n");
    const later = new Date(Date.UTC(2026, 11, 5));
    fs.utimesSync(f, later, later);
    const [e] = await scanHistory(codexHistory, root, "codex");
    expect(e!.updatedAt).toBe(Date.parse(iso(9)));
  });

  it("does not reveal a hidden automated parent through a matching subagent", async () => {
    const m = manager(
      history(2, (i) => (i === 0 ? "sdk-cli" : "claude-desktop"), (dir) => {
        fs.mkdirSync(path.join(dir, "s0", "subagents"), { recursive: true });
        const r = JSON.stringify({ type: "user", sessionId: "s0", uuid: "x", isSidechain: true, cwd: "C:\\proj", timestamp: iso(1), message: { role: "user", content: "needle" } });
        fs.writeFileSync(path.join(dir, "s0", "subagents", "agent-1.jsonl"), r + "\n");
      }),
    );
    await m.refreshHistory();
    expect(m.page({ query: "needle" }).sessions).toEqual([]);
    expect(m.page({ query: "needle", all: true }).sessions.map((s) => s.id)).toEqual(["h:claude:s0", "h:claude:s0:agent-1"]);
  });

  it("a search under the date filter finds a recent parent through an older subagent", async () => {
    const m = manager(
      history(1, () => "claude-desktop", (dir) => {
        fs.mkdirSync(path.join(dir, "s0", "subagents"), { recursive: true });
        const r = JSON.stringify({ type: "user", sessionId: "s0", uuid: "x", isSidechain: true, cwd: "C:\\proj", timestamp: "2020-01-01T00:00:00.000Z", message: { role: "user", content: "needle" } });
        fs.writeFileSync(path.join(dir, "s0", "subagents", "agent-1.jsonl"), r + "\n");
      }),
    );
    await m.refreshHistory();
    const within = Date.now() - Date.parse(iso(0)) + 86_400_000;
    expect(m.page({ query: "needle", all: true, subagents: false, updatedWithin: within }).sessions.map((s) => s.id)).toEqual(["h:claude:s0"]);
  });

  it("a first scan publishes partial results, newest files first", async () => {
    const root = history(5, () => "claude-desktop");
    // File times are the reverse of message order, to show the scan goes by file time.
    for (let i = 0; i < 5; i++) {
      const t = new Date(Date.UTC(2026, 11, 1, 0, 10 - i));
      fs.utimesSync(path.join(root, "C--proj", `s${i}.jsonl`), t, t);
    }
    const m = manager(root);
    m.progressInterval = 0;
    const seen: string[][] = [];
    m.on("event", (event: string) => event === "sessions.invalidated" && seen.push(m.list().map((s) => s.nativeId ?? "")));
    await m.refreshHistory();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.length).toBeLessThan(5);
    // The scan ends with one more invalidation, so clients re-page the full list.
    expect(seen[seen.length - 1]).toHaveLength(5);
    expect(m.list()).toHaveLength(5);
    // One file at a time, the order is exactly newest file first.
    const order: string[] = [];
    const { claudeHistory } = await import("../src/history/claude.js");
    await scanHistory(claudeHistory, root, "claude", new Map(), 1, undefined, (es) => order.push(es[0]!.nativeId));
    expect(order).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    // A later scan swaps its result in at once.
    seen.length = 0;
    await m.refreshHistory();
    expect(seen).toEqual([]);
  });

  it("counts an SDK run that presents itself as the desktop app as automated", async () => {
    const root = history(1, () => "claude-desktop", (dir) => {
      const rec = (o: object, sid = "job") => JSON.stringify({ sessionId: sid, cwd: "/p", entrypoint: "claude-desktop", timestamp: iso(5), ...o });
      fs.writeFileSync(
        path.join(dir, "job.jsonl"),
        [
          JSON.stringify({ type: "session-owner", sessionId: "job" }),
          rec({ type: "user", uuid: "u", turnOrigin: "sdk", message: { role: "user", content: "You are distilling a raw record" } }),
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        path.join(dir, "chat.jsonl"),
        [
          rec({ type: "user", uuid: "m", isMeta: true, turnOrigin: "human", message: { role: "user", content: "meta" } }, "chat"),
          rec({ type: "user", uuid: "v", turnOrigin: "human", message: { role: "user", content: [{ type: "text", text: "<system-reminder>ctx</system-reminder>" }, { type: "text", text: "Fix the build" }] } }, "chat"),
        ].join("\n") + "\n",
      );
    });
    const m = manager(root);
    await m.refreshHistory();
    const byNative = Object.fromEntries(m.list().map((s) => [s.nativeId, s]));
    expect(byNative.job).toMatchObject({ origin: "sdk", originDetail: "claude-desktop · sdk" });
    expect(byNative.chat).toMatchObject({ origin: "desktop", title: "Fix the build" });
    expect(m.page({}).sessions.map((s) => s.nativeId)).not.toContain("job");
    // The transcript keeps the prompt that followed the injected reminder.
    expect((await m.open(byNative.chat!.id)).items.some((i) => i.type === "user" && i.text === "Fix the build")).toBe(true);
  });

  it("turning history off drops rows a running first scan already published", async () => {
    const m = manager(history(5, () => "claude-desktop"));
    m.progressInterval = 0;
    let scanDone = false;
    let removed: string[] | undefined;
    let listAfterHide: unknown[] | undefined;
    let hid = false;
    m.on("event", (event: string, data: any) => {
      if (event !== "sessions.invalidated") return;
      if (hid && !removed) removed = data.removed;
      if (hid || !m.list().length) return;
      hid = true;
      (m as any).store.saveSettings({ scanHistory: false });
      m.hideHistory();
      listAfterHide = m.list();
      expect(scanDone).toBe(false);
    });
    await m.refreshHistory();
    scanDone = true;
    expect(hid).toBe(true);
    expect(listAfterHide).toEqual([]);
    expect(removed!.length).toBeGreaterThan(0);
    expect(m.list()).toEqual([]);
  });

  it("puts sessions started from a claude.ai project behind the all-sessions toggle", async () => {
    const root = history(1, () => "claude-desktop", (dir) => {
      const rec = (o: object, sid: string) => JSON.stringify({ sessionId: sid, cwd: "/p", entrypoint: "claude-desktop", timestamp: iso(5), ...o });
      const prompt = (sid: string) => rec({ type: "user", uuid: `${sid}-u`, turnOrigin: "human", message: { role: "user", content: "hi" } }, sid);
      fs.writeFileSync(path.join(dir, "rc1.jsonl"), [JSON.stringify({ type: "tools-used", sessionId: "rc1" }), rec({ type: "attachment", uuid: "a", projectsSession: true }, "rc1"), prompt("rc1")].join("\n") + "\n");
      fs.writeFileSync(path.join(dir, "rc2.jsonl"), [JSON.stringify({ type: "derived-from", v: 1, sessionId: "rc2", sessions: [{ type: "unknown", id: null, via: "launch" }] }), prompt("rc2")].join("\n") + "\n");
      fs.writeFileSync(path.join(dir, "tab.jsonl"), [JSON.stringify({ type: "bridge-session", sessionId: "tab" }), prompt("tab")].join("\n") + "\n");
      // Markers past the head window: the tail is read too.
      const pad = Array.from({ length: 40 }, (_, i) => rec({ type: "assistant", uuid: `p${i}`, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(2000) }] } }, "SID"));
      fs.writeFileSync(path.join(dir, "tailrc.jsonl"), [prompt("tailrc"), ...pad.map((l) => l.replace(/SID/g, "tailrc")), rec({ type: "attachment", uuid: "z", projectsSession: true }, "tailrc")].join("\n") + "\n");
      fs.writeFileSync(path.join(dir, "tailtab.jsonl"), [JSON.stringify({ type: "derived-from", v: 1, sessionId: "tailtab", sessions: [{ type: "unknown", id: null, via: "launch" }] }), prompt("tailtab"), ...pad.map((l) => l.replace(/SID/g, "tailtab")), JSON.stringify({ type: "bridge-session", sessionId: "tailtab" })].join("\n") + "\n");
      fs.writeFileSync(path.join(dir, "cron.jsonl"), [JSON.stringify({ type: "derived-from", v: 1, sessionId: "cron", sessions: [{ type: "unknown", id: null, via: "launch", started: 1 }] }), prompt("cron")].join("\n") + "\n");
    });
    const m = manager(root);
    await m.refreshHistory();
    const by = Object.fromEntries(m.list().map((s) => [s.nativeId, s]));
    expect(by.rc1).toMatchObject({ origin: "cloud", originDetail: "claude-desktop · project" });
    expect(by.rc2!.origin).toBe("cloud");
    expect(by.tab!.origin).toBe("desktop");
    expect(by.cron!.origin).toBe("desktop");
    expect(by.tailrc!.origin).toBe("cloud");
    expect(by.tailtab!.origin).toBe("desktop");
    expect(m.page({ origins: ["desktop"] }).sessions.map((s) => s.nativeId).sort()).toEqual(["cron", "s0", "tab", "tailtab"]);
  });

  it("judges a branch by the origin of the session it hangs from", () => {
    const m = manager(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-br-")));
    const row = (id: string, origin: string, parentId?: string, extra: object = {}) =>
      ({ id, agentId: "claude", nativeId: id, title: id, cwd: "/p", origin, kind: parentId || id.startsWith("lost") ? "subagent" : "top", parentId, status: "idle", createdAt: 0, updatedAt: 100 - id.length, ...extra }) as any;
    const all = [row("top", "somnio"), row("mid", "unknown", "top"), row("leaf", "unknown", "mid"), row("cli", "cli"), row("clisub", "unknown", "cli"), row("orphan", "unknown", "gone"), row("lost", "unknown")];
    (m as any).list = () => all;
    const ids = (q: object) => m.page(q).sessions.map((s) => s.id);
    expect(ids({})).toEqual(["top", "mid", "leaf"]);
    expect(ids({ origins: ["somnio"] })).toEqual(["top", "mid", "leaf"]);
    expect(ids({ query: "leaf" })).toEqual(["top", "mid", "leaf"]);
    expect(ids({ query: "clisub" })).toEqual([]);
    expect(ids({ all: true, query: "clisub" })).toEqual(["cli", "clisub"]);
    // A branch whose parent is unknown hangs from its own head, judged by that head's origin.
    expect(ids({})).not.toContain("orphan");
    expect(ids({ all: true })).toContain("orphan");
    expect(ids({ all: true })).toContain("lost");
    // A nested session under a host the rules hide lists as its own root, without the host.
    const nested = [row("host", "sdk"), row("kid", "somnio", undefined, { nestedUnder: "host" }), row("kidsub", "unknown", "kid")];
    (m as any).list = () => nested;
    (m as any).listMemo = null;
    expect(m.page({}).sessions.map((s) => s.id)).toEqual(["kid", "kidsub"]);
    expect(m.page({ all: true }).sessions.map((s) => s.id)).toEqual(["host", "kid", "kidsub"]);
    // The deepest supported branch (32 links) keeps its root when only the leaf matches.
    const deep = [row("root", "somnio")];
    for (let i = 1; i <= 32; i++) deep.push(row(`d${i}`, "unknown", i === 1 ? "root" : `d${i - 1}`, { title: i === 32 ? "needle" : `d${i}` }));
    (m as any).list = () => deep;
    (m as any).listMemo = null;
    const found = m.page({ query: "needle" }).sessions.map((s) => s.id);
    expect(found[0]).toBe("root");
    expect(found).toHaveLength(33);
  });

  it("filters by last update, keeping live sessions, orphaned subagents included", () => {
    const now = 10 * 86_400_000;
    const base = { agentId: "claude", title: "t", cwd: "/p", origin: "somnio", kind: "top", status: "idle", createdAt: 0 } as any;
    const day = 86_400_000;
    expect(sessionMatches({ ...base, id: "a", updatedAt: now - 2 * day }, { updatedWithin: 3 * day }, now)).toBe(true);
    expect(sessionMatches({ ...base, id: "b", updatedAt: now - 4 * day }, { updatedWithin: 3 * day }, now)).toBe(false);
    expect(sessionMatches({ ...base, id: "c", updatedAt: now - 40 * day, live: true }, { updatedWithin: day }, now)).toBe(true);
    expect(sessionMatches({ ...base, id: "d", kind: "subagent", parentId: "a", updatedAt: 0 }, { updatedWithin: day }, now)).toBe(false);
    expect(sessionMatches({ ...base, id: "e", updatedAt: 0 }, {}, now)).toBe(true);
  });

  it("matches the same way on client and server", () => {
    const base = { id: "x", agentId: "claude", nativeId: "x", title: "Fix parser", cwd: "/p", origin: "sdk", kind: "top", status: "idle", createdAt: 0, updatedAt: 0 } as any;
    expect(sessionMatches(base, {})).toBe(false);
    expect(sessionMatches({ ...base, live: true }, {})).toBe(true);
    expect(sessionMatches(base, { all: true, query: "PARSER" })).toBe(true);
    expect(sessionMatches({ ...base, origin: "cli", archived: true }, {})).toBe(false);
    expect(sessionMatches({ ...base, origin: "cli" }, {})).toBe(false);
    expect(sessionMatches({ ...base, origin: "desktop" }, {})).toBe(false);
    expect(sessionMatches({ ...base, origin: "somnio" }, {})).toBe(true);
    expect(sessionMatches({ ...base, origin: "desktop" }, { origins: ["desktop"] })).toBe(true);
  });
});

describe("transcript paging", () => {
  it("opens with the newest items and pages older ones by anchor", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-tx-"));
    const dir = path.join(root, "C--proj");
    fs.mkdirSync(dir);
    const lines: string[] = [];
    for (let i = 0; i < 25; i++) lines.push(JSON.stringify({ type: "user", sessionId: "long", uuid: `u${i}`, entrypoint: "cli", cwd: "/p", timestamp: iso(i), message: { role: "user", content: `msg ${i}` } }));
    fs.writeFileSync(path.join(dir, "long.jsonl"), lines.join("\n") + "\n");
    const m = manager(root);
    await m.refreshHistory();
    const all = (await m.open("h:claude:long")).items;
    expect(all.length).toBe(25);
    const first = await m.open("h:claude:long", 10);
    expect(first.more).toBe(true);
    expect(first.items).toEqual(all.slice(-10));
    const older = await m.olderItems("h:claude:long", first.items[0]!.id, 10);
    expect(older).toEqual({ items: all.slice(5, 15), more: true });
    const oldest = await m.olderItems("h:claude:long", older.items[0]!.id, 10);
    expect(oldest).toEqual({ items: all.slice(0, 5), more: false });
    expect(await m.olderItems("h:claude:long", "missing", 10)).toEqual({ items: [], more: false, stale: true });
    expect((await m.open("h:claude:long", 100)).more).toBeUndefined();
  });
});
