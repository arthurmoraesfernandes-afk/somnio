// Codex sessions load with the permission mode they run with, and pass one only when someone picked
// it; Codex cloud threads take no effort or mode pick, and reach Somnio's tools through their replies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { approvalName, rolloutMode, sandboxModeOf } from "../src/drivers/codex.js";
import { cloudPolling } from "../src/drivers/cloud.js";
import { codexHistory } from "../src/history/codex.js";
import { McpServer } from "../src/mcp.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

const fakeCodex = path.join(fixtures, "fake-codex.mjs");
const fakeCloud = path.join(fixtures, "fake-cloud.mjs");
cloudPolling.scale = 0.01;

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

/** A manager with a fake Codex whose config gives `env`, and the thread/turn requests it got. */
function codex(env: Record<string, string> = {}) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cxlog-")), "log.jsonl");
  const store = tempStore();
  store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCodex], env: { FAKE_CODEX_LOG: log, ...env }, enabled: true });
  const m = (mgr = new SessionManager(store));
  const requests = (method: string) =>
    fs.existsSync(log)
      ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.method === method)
      : [];
  return { m, requests };
}

const idle = (m: SessionManager, id: string) => waitFor(async () => (await m.open(id)).summary.status === "idle" && (await m.open(id)).summary.live);

/** A turn the fake answers without asking for approval (it reuses its item ids, so its start is what's counted). */
async function turn(m: SessionManager, id: string, requests: (method: string) => unknown[]) {
  const before = requests("turn/start").length;
  await m.send(id, "instructions");
  await waitFor(() => requests("turn/start").length > before);
  await idle(m, id);
}

describe("Codex permission mode", () => {
  it("shows the mode Codex's config gives and passes none on resume when nothing was picked", async () => {
    const { m, requests } = codex({ FAKE_CODEX_APPROVAL: '"never"', FAKE_CODEX_SANDBOX: "dangerFullAccess" });
    const s = await m.create({ agentId: "codex", cwd: process.cwd() });
    await idle(m, s.id);
    expect((await m.open(s.id)).summary).toMatchObject({ mode: "full-access", modeSet: false });
    await turn(m, s.id, requests);
    await m.close(s.id);
    await m.resume(s.id);
    await idle(m, s.id);
    await turn(m, s.id, requests);
    // The mode Codex reported is shown, never sent back as if picked: not on start, resume or any turn.
    expect(requests("thread/start")).toEqual([{ method: "thread/start" }]);
    expect(requests("thread/resume")).toEqual([{ method: "thread/resume" }]);
    expect(requests("turn/start")).toEqual([{ method: "turn/start" }, { method: "turn/start" }]);
    expect((await m.open(s.id)).summary.mode).toBe("full-access");
  });

  it("passes a picked mode on start and resume, and one picked later from then on", async () => {
    const { m, requests } = codex();
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), mode: "read-only" });
    await idle(m, s.id);
    expect((await m.open(s.id)).summary).toMatchObject({ mode: "read-only", modeSet: true });
    await m.close(s.id);
    await m.resume(s.id);
    await idle(m, s.id);
    expect(requests("thread/resume")).toEqual([{ method: "thread/resume", approvalPolicy: "on-request", sandbox: "read-only" }]);

    const t = await m.create({ agentId: "codex", cwd: process.cwd() });
    await idle(m, t.id);
    await m.setMode(t.id, "never-sandboxed");
    expect((await m.open(t.id)).summary).toMatchObject({ mode: "never-sandboxed", modeSet: true });
    await turn(m, t.id, requests);
    expect(requests("turn/start").at(-1)).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "workspaceWrite" } });
    await m.close(t.id);
    await m.resume(t.id);
    await idle(m, t.id);
    expect(requests("thread/resume").at(-1)).toEqual({ method: "thread/resume", approvalPolicy: "never", sandbox: "workspace-write" });
  });

  it("a setting that changes the approval policy counts as a pick of the mode", async () => {
    const { m, requests } = codex();
    const s = await m.create({ agentId: "codex", cwd: process.cwd() });
    await idle(m, s.id);
    expect((await m.open(s.id)).summary.modeSet).toBe(false);
    await m.setConfig(s.id, "approval", "untrusted");
    expect((await m.open(s.id)).summary).toMatchObject({ mode: "untrusted", modeSet: true });
    await turn(m, s.id, requests);
    expect(requests("turn/start").at(-1)).toEqual({ method: "turn/start", approvalPolicy: "untrusted" });
  });

  it("names a granular approval policy and an external sandbox, and sends neither back", async () => {
    const granular = { granular: { sandbox_approval: true, rules: true, skill_approval: false, request_permissions: true, mcp_elicitations: true } };
    const { m, requests } = codex({ FAKE_CODEX_APPROVAL: JSON.stringify(granular), FAKE_CODEX_SANDBOX: "externalSandbox" });
    const s = await m.create({ agentId: "codex", cwd: process.cwd() });
    await idle(m, s.id);
    expect((await m.open(s.id)).summary.mode).toBe("granular:external-sandbox");
    expect((await m.open(s.id)).options.config).toEqual(expect.arrayContaining([expect.objectContaining({ id: "approval", value: "granular" }), expect.objectContaining({ id: "sandbox", value: "external-sandbox" })]));
    await turn(m, s.id, requests);
    expect(requests("turn/start")).toEqual([{ method: "turn/start" }]);
  });

  it("reads the policy names Codex reports and its rollouts record", () => {
    expect(approvalName("on-request")).toBe("on-request");
    expect(approvalName({ granular: {} })).toBe("granular");
    expect(approvalName(null)).toBeUndefined();
    expect(sandboxModeOf("externalSandbox")).toBe("external-sandbox");
    expect(sandboxModeOf("danger-full-access")).toBe("danger-full-access");
    expect(rolloutMode({ approval_policy: "never", sandbox_policy: { type: "danger-full-access" } })).toBe("full-access");
    expect(rolloutMode({ approval_policy: "on-request", sandbox_policy: { type: "read-only" } })).toBe("read-only");
    expect(rolloutMode({ model: "x" })).toBeUndefined();
  });

  it("a history session shows the mode its last turn ran with, and resuming it passes none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cxhist-"));
    const file = path.join(dir, "rollout-2026-12-01T10-00-00-0000.jsonl");
    const rec = (type: string, payload: unknown) => JSON.stringify({ timestamp: "2026-12-01T10:00:00.000Z", type, payload });
    const lines = [
      rec("session_meta", { id: "th-hist", cwd: process.cwd(), timestamp: "2026-12-01T10:00:00.000Z", source: "cli", originator: "codex_cli_rs" }),
      rec("turn_context", { model: "gpt-x", approval_policy: "on-request", sandbox_policy: { type: "workspace-write" } }),
      rec("event_msg", { type: "user_message", message: "first" }),
      // Padding past the head read, so the last turn context is found from the file's end.
      ...Array.from({ length: 400 }, (_, i) => rec("event_msg", { type: "agent_message", message: `${i} ${"x".repeat(200)}` })),
      rec("turn_context", { model: "gpt-x", approval_policy: "never", sandbox_policy: { type: "danger-full-access" } }),
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const entry = await codexHistory.summarize({ path: file }, "codex");
    expect(entry).toMatchObject({ nativeId: "th-hist", model: "gpt-x", mode: "full-access" });
  });
});

describe("Codex cloud", () => {
  function cloud() {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "somnio-cxcloud-")), "prompts.jsonl");
    const store = tempStore();
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [fakeCloud], env: { FAKE_CODEX_LOG: log }, enabled: true });
    const m = (mgr = new SessionManager(store));
    m.mcp = new McpServer(m.mcpHost, "1");
    const prompts = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string) : []);
    return { m, prompts };
  }

  it("leaves out an effort or mode picked for a thread, whose cloud sets them itself", async () => {
    const { m } = cloud();
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: "hello", effort: "high", mode: "full-access", cloud: {} });
    const reply = await waitFor(async () => (await m.open(s.id)).items.find((i) => i.type === "assistant") as { text: string } | undefined);
    // The CLI refuses a reasoning effort override with --cloud: none is passed, so the turn runs.
    expect(reply.text).toContain("echo:hello");
    expect(reply.text).not.toContain("model_reasoning_effort");
    const o = await m.open(s.id);
    expect(o.summary.effort).toBeUndefined();
    expect(o.summary.mode).toBeUndefined();
    expect(o.options.fixed).toEqual(["model", "mode", "effort"]);
    await expect(m.setEffort(s.id, "low")).rejects.toThrow(/Codex cloud sets the effort/);
    await expect(m.setMode(s.id, "auto")).rejects.toThrow(/Codex cloud sets the permission mode/);
  });

  it("runs the <somnio-request> blocks of a cloud thread's replies as Somnio's tools and sends the results", async () => {
    const { m, prompts } = cloud();
    const block = `<somnio-request>${JSON.stringify({ tool: "list_agents", arguments: {} })}</somnio-request>`;
    const s = await m.create({ agentId: "codex", cwd: process.cwd(), prompt: `SAY:Asking.\n${block}`, cloud: {} });
    // The first prompt tells the thread how to reach Somnio (without Claude's folder route).
    const first = await waitFor(() => prompts()[0]);
    expect(first).toContain("<somnio-note>");
    expect(first).not.toContain("list_computer_folders");
    // The answer goes back to the thread as its next prompt.
    const result = await waitFor(() => prompts().find((p) => p.startsWith("<somnio-result>")), 20_000);
    expect(result).toMatch(/^<somnio-result>\n(?:\[answers [^\]]+\]\n\n)?\[1\] list_agents\n/);
    expect(result).toContain("codex");
    const items = (await m.open(s.id)).items;
    expect(items.find((i) => i.type === "assistant" && (i as { text: string }).text === "Asking.")).toBeTruthy();
    expect(items.find((i) => i.type === "tool" && i.name === "mcp__somnio__list_agents")).toMatchObject({ status: "done" });
    // Run once: the reply to the result has no requests, so nothing more goes out.
    await waitFor(async () => (await m.open(s.id)).items.filter((i) => i.type === "assistant").length >= 2);
    await new Promise((r) => setTimeout(r, 300));
    expect(prompts().filter((p) => p.startsWith("<somnio-result>"))).toHaveLength(1);
  });
});
