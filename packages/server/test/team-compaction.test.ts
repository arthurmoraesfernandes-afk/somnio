import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { GitPullRequest, SessionSummary, TranscriptItem } from "@somnio/protocol";

import { Helpers, type Fetch } from "../src/helper-models.js";
import { startServer, type RunningServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { relayResult } from "../src/drivers/cloud.js";
import { AcpMapper } from "../src/drivers/acp.js";
import { CodexMapper } from "../src/drivers/codex.js";
import { boundedState, MAX_STATE, plainTeamSummary, teamResumeText, type TeamCompactionFacts } from "../src/team-compaction.js";
import { teamBrief } from "../src/teams.js";
import { fixtures, waitFor } from "./helpers.js";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

type Notice = Extract<TranscriptItem, { type: "notice" }>;
const prs = new Map<string, GitPullRequest | null>();

async function setup() {
  prs.clear();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-team-compact-"));
  const store = new Store(dataDir);
  store.saveSettings({ scanHistory: false, systemPrompt: "native" });
  store.saveAgent({ id: "alpha", name: "Alpha", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: {}, enabled: true });
  store.flush();
  server = await startServer({
    dataDir,
    port: 0,
    prLookup: async (t) => ({ pr: prs.get("cwd" in t ? t.cwd : `${t.repo}#${t.branch}`) ?? null }),
  });
  return { m: server.manager, store };
}

const lastAssistant = (items: TranscriptItem[]) => [...items].reverse().find((i) => i.type === "assistant") as Extract<TranscriptItem, { type: "assistant" }> | undefined;
const compaction = (items: TranscriptItem[]) => items.find((i): i is Notice => i.type === "notice" && !!i.compaction);
/** The compaction notice once its Team summary is in. */
const summarized = (items: TranscriptItem[]): Notice | undefined => {
  const n = compaction(items);
  return n?.teamSummary ? n : undefined;
};

/** Sends a prompt and waits for the reply that echoes it, with the session idle again. */
async function say(m: RunningServer["manager"], id: string, text: string): Promise<string> {
  await waitFor(async () => ["idle", "closed"].includes((await m.open(id)).summary.status));
  await m.send(id, text);
  const want = text.startsWith("compact:") ? "Compacted." : text;
  return waitFor(async () => {
    const o = await m.open(id);
    const t = lastAssistant(o.items)?.text;
    return o.summary.status === "idle" && t?.includes(want) ? t : undefined;
  });
}

const pr = (n: number, extra: Partial<GitPullRequest> = {}): GitPullRequest => ({ number: n, title: `PR ${n}`, url: `https://github.com/o/r/pull/${n}`, state: "open", checks: [], summary: "pass", ...extra });

describe("Team compaction", () => {
  it("summarizes a lead's compaction and hands the brief, summary and state file to its next prompt", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    await m.send(lead.id, "Ship the billing page");
    await waitFor(async () => lastAssistant((await m.open(lead.id)).items));
    const thread = await m.startTeamThread(lead.id, { prompt: "Build the invoice table", agentId: "alpha" });
    await waitFor(async () => (await m.open(thread.id)).summary.status === "idle" && lastAssistant((await m.open(thread.id)).items));
    // The thread's report reaches the lead first (it is a prompt of its own).
    await waitFor(async () => lastAssistant((await m.open(lead.id)).items)?.text.includes("somnio-session-event"));
    prs.set(process.cwd(), pr(42, { branch: undefined, review: "approved" }));
    m.teams!.write(lead.id, "memory", "state.md", "Goal: billing page.\nNext: merge #42.");

    // The vendor compacts mid-turn: its marker gets Somnio's Team summary (no helper model: from what Somnio knows).
    await waitFor(async () => (await m.open(lead.id)).summary.status === "idle");
    await m.send(lead.id, "compact:The person wants the billing page.");
    const notice = await waitFor(async () => summarized((await m.open(lead.id)).items));
    expect(notice.detail).toBe("The person wants the billing page.");
    expect(notice.teamSummary).toContain("**Goal**: Ship the billing page");
    expect(notice.teamSummary).toContain("Build the invoice table");

    // The next prompt carries the Team's brief again, the summary and the state file, once.
    const reply = await say(m, lead.id, "next");
    expect(reply).toContain('You lead the Team "Launch"');
    expect(reply).toContain("<somnio-team-compaction>");
    expect(reply).toContain("Build the invoice table");
    expect(reply).toContain("Goal: billing page.\nNext: merge #42.");
    expect(reply.split("Next: merge #42.").length).toBe(2);
    const after = await say(m, lead.id, "again");
    expect(after).not.toContain("somnio-team-compaction");
    expect(after).not.toContain("You lead the Team");

    // A restart: the lead's brief carries its state file.
    await m.close(lead.id);
    const restarted = await say(m, lead.id, "back");
    expect(restarted).toContain("Your state file (state.md), as you last saved it:\nGoal: billing page.");
    expect(restarted).not.toContain("somnio-team-compaction");
  });

  it("has a helper model write a thread's summary; sessions outside a Team get none", async () => {
    const { m, store } = await setup();
    const asked: string[] = [];
    const fetch: Fetch = async (_url, init) => {
      const content: string = JSON.parse(init.body).messages[0].content;
      asked.push(content);
      const text = content.includes("Team of coding agents") ? "**Goal**: the billing page.\n**Next**: open the PR." : "";
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: text } }] }) };
    };
    store.saveSettings({ ...store.settings(), helpers: { enabled: true, preferPlan: false, free: false } });
    m.helpers = new Helpers(() => store.settings().helpers, () => ({ PATH: "", OPENROUTER_API_KEY: "o" }), fetch);
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    const thread = await m.startTeamThread(lead.id, { prompt: "Build the invoice table", agentId: "alpha" });
    await waitFor(async () => (await m.open(thread.id)).summary.status === "idle" && lastAssistant((await m.open(thread.id)).items));
    await waitFor(async () => (await m.open(thread.id)).summary.status === "idle");
    await m.send(thread.id, "compact:Table half done.");
    const notice = await waitFor(async () => summarized((await m.open(thread.id)).items));
    expect(notice.teamSummary).toBe("**Goal**: the billing page.\n**Next**: open the PR.");
    const input = asked.find((a) => a.includes("Team of coding agents"))!;
    expect(input).toContain("<vendor_summary>\nTable half done.");
    expect(input).toContain("a thread (");

    // A thread is told to resume, with no state file of the lead's.
    const reply = await say(m, thread.id, "next");
    expect(reply).toContain("<somnio-team-compaction>");
    expect(reply).toContain("open the PR.");
    expect(reply).not.toContain("state.md");

    const plain = await m.create({ agentId: "alpha", cwd: process.cwd() });
    await waitFor(async () => (await m.open(plain.id)).summary.status === "idle");
    await m.send(plain.id, "compact:solo");
    const solo = await waitFor(async () => compaction((await m.open(plain.id)).items));
    await new Promise((r) => setTimeout(r, 2500));
    expect(compaction((await m.open(plain.id)).items)?.teamSummary).toBeUndefined();
    expect(solo.detail).toBe("solo");
  });
});

describe("Team compaction edges", () => {
  it("leaves a cancelled compaction alone", async () => {
    const { m } = await setup();
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    await say(m, lead.id, "hello");
    await say(m, lead.id, "compact:CANCEL");
    await new Promise((r) => setTimeout(r, 2500));
    expect(compaction((await m.open(lead.id)).items)).toBeUndefined();
    const reply = await say(m, lead.id, "next");
    expect(reply).not.toContain("You lead the Team");
    expect(reply).not.toContain("somnio-team-compaction");
  });

  it("hands over the helper's summary with a later prompt when the agent resumed before it was in", async () => {
    const { m, store } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch: Fetch = async (_url, init) => {
      const content: string = JSON.parse(init.body).messages[0].content;
      if (!content.includes("Team of coding agents")) return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "" } }] }) };
      await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "**Next**: helper summary." } }] }) };
    };
    store.saveSettings({ ...store.settings(), helpers: { enabled: true, preferPlan: false, free: false } });
    m.helpers = new Helpers(() => store.settings().helpers, () => ({ PATH: "", OPENROUTER_API_KEY: "o" }), fetch);
    const lead = await m.create({ agentId: "alpha", cwd: process.cwd(), team: true, title: "Launch" });
    await say(m, lead.id, "Ship billing");
    await say(m, lead.id, "compact:Halfway.");
    // Sent before the helper answers: the plain summary.
    const first = await say(m, lead.id, "next");
    expect(first).toContain("<somnio-team-compaction>");
    expect(first).toContain("**Goal**: Ship billing");
    expect(first).not.toContain("helper summary");
    release();
    await waitFor(async () => summarized((await m.open(lead.id)).items)?.teamSummary === "**Next**: helper summary.");
    const second = await say(m, lead.id, "then");
    expect(second).toContain("A fuller summary of where the Team stood");
    expect(second).toContain("helper summary.");
    expect(second).not.toContain("You lead the Team");
    expect(await say(m, lead.id, "more")).not.toContain("helper summary");
  });

  it("marks a Codex or ACP compaction as running until it completes", () => {
    const items: TranscriptItem[] = [];
    const ctx = {
      sessionId: "root",
      upsert: (item: TranscriptItem) => {
        const i = items.findIndex((x) => x.id === item.id);
        if (i >= 0) items[i] = item;
        else items.push(item);
      },
      appendText: () => undefined,
      patchSummary: () => undefined,
      getItem: (id: string) => items.find((x) => x.id === id),
      setOptions: () => undefined,
      child: () => ctx,
    };
    const codex = new CodexMapper(ctx as never);
    codex.onNotification("item/started", { item: { type: "contextCompaction", id: "cc1" } });
    expect(items[0]).toMatchObject({ compaction: true, compacting: true });
    codex.onNotification("item/completed", { item: { type: "contextCompaction", id: "cc1" } });
    expect((items[0] as Notice).compacting).toBeUndefined();
    const acp = new AcpMapper(ctx as never);
    acp.onUpdate({ sessionUpdate: "compaction_update", compactionId: "a1", status: "in_progress" });
    acp.onUpdate({ sessionUpdate: "compaction_summary_chunk", compactionId: "a1", content: { type: "text", text: "x" } });
    expect(items[1]).toMatchObject({ compaction: true, compacting: true });
    acp.onUpdate({ sessionUpdate: "compaction_update", compactionId: "a1", status: "completed" });
    expect((items[1] as Notice).compacting).toBeUndefined();
  });

  it("keeps the resume block out of a relay result's user message", () => {
    const r = relayResult("<somnio-result>\nok\n</somnio-result>\n\nhi\n\n<somnio-team>\nbrief\n</somnio-team>\n\n<somnio-team-compaction>\nsecret state\n</somnio-team-compaction>");
    expect(r?.rest).toBe("hi");
  });
});

describe("Team compaction texts", () => {
  const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({ id: "s_t1", agentId: "alpha", title: "Invoice table", cwd: "/w", createdAt: 0, updatedAt: Date.now(), status: "idle", origin: "somnio", kind: "top", live: true, ...over }) as SessionSummary;
  const facts = (over: Partial<TeamCompactionFacts> = {}): TeamCompactionFacts => ({ name: "Launch", session: summary({ id: "s_lead" }), lead: true, goal: "Ship billing", instructions: "", memoryIndex: "", state: "", threads: [], items: [], ...over });

  it("lists open threads with their pull request, review and CI, and merged work", () => {
    const text = plainTeamSummary(facts({ threads: [{ summary: summary(), pr: pr(7, { draft: true, review: "changes_requested", summary: "fail" }) }, { summary: summary({ id: "s_t2", title: "Old fix" }), pr: pr(3, { state: "merged" }) }] }));
    expect(text).toContain("**Goal**: Ship billing");
    expect(text).toContain("[Invoice table](somnio://session/s_t1)");
    expect(text).toContain("[#7](https://github.com/o/r/pull/7) draft, review changes requested, CI fail");
    expect(text).toContain("**Merged**\n- Old fix: [#3]");
  });

  it("bounds the plain summary", () => {
    const threads = Array.from({ length: 30 }, (_, k) => ({ summary: summary({ id: `s_t${k}`, title: "T".repeat(5000) }) }));
    const text = plainTeamSummary(facts({ threads }));
    expect(text.length).toBeLessThan(6100);
  });

  it("bounds the state file and asks a lead without one to write it", () => {
    expect(boundedState("x".repeat(MAX_STATE + 500)).length).toBeLessThan(MAX_STATE + 10);
    expect(boundedState("  \n")).toBe("");
    expect(teamResumeText("S", "", true)).toContain("write one now");
    expect(teamResumeText("S", "", false)).not.toContain("state.md");
  });

  it("tells the lead to keep its state file and gives it back in the brief", () => {
    const config = { id: "s_lead", name: "Launch", instructions: "", context: [], threads: {}, env: {}, repos: [], createdAt: 0, updatedAt: 0 };
    const dirs = { memory: "/m", outputs: "/o" };
    const lead = teamBrief({ config, session: summary({ id: "s_lead", team: "s_lead" }), dirs, index: "", tool: (n) => n, state: "Next: merge #42." });
    expect(lead).toContain("Keep your state in state.md in Team memory");
    expect(lead).toContain("Your state file (state.md), as you last saved it:\nNext: merge #42.");
    expect(teamBrief({ config, session: summary({ id: "s_lead", team: "s_lead" }), dirs, index: "", tool: (n) => n })).not.toContain("as you last saved it");
    const thread = teamBrief({ config, session: summary({ team: "s_lead", nestedUnder: "s_lead" }), dirs, index: "", tool: (n) => n, state: "Next: merge #42." });
    expect(thread).not.toContain("merge #42");
  });
});
