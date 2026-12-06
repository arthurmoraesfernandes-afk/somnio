import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { codexModeToPolicy, presetFor } from "../src/drivers/codex.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

let mgr: SessionManager | undefined;
afterEach(async () => {
  await mgr?.shutdown();
  mgr = undefined;
});

describe("Codex driver", () => {
  it("runs a turn with approvals, streaming, subagent threads and live settings", async () => {
    const store = tempStore();
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")], env: {}, enabled: true });
    mgr = new SessionManager(store);
    const s = await mgr.create({ agentId: "codex", cwd: process.cwd(), mode: "full-access" });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    // Models and skills load asynchronously after the thread starts.
    await waitFor(async () => (await mgr!.open(s.id)).options.models.length > 0);
    const o = await mgr.open(s.id);
    expect(o.summary.nativeId).toBe("thread-1");
    expect(o.options.models[0]?.id).toBe("gpt-fake");
    expect(o.options.efforts.map((e) => e.id)).toEqual(["low", "high"]);
    await mgr.setEffort(s.id, "high");
    await mgr.setModel(s.id, "gpt-other");
    // A sandbox picked mid-session goes with the turn; until then turns inherit the thread's own policy.
    await mgr.setConfig(s.id, "sandbox", "danger-full-access");
    await mgr.send(s.id, "hi");
    const perm = (await waitFor(async () => (await mgr!.open(s.id)).items.find((i) => i.type === "permission"))) as any;
    mgr.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "acceptForSession" });
    await waitFor(async () => (await mgr!.open(s.id)).items.some((i) => i.type === "result"));
    const items = (await mgr.open(s.id)).items;
    expect(items.find((i) => i.type === "tool")).toMatchObject({ status: "done", output: "decision=acceptForSession sandbox=dangerFullAccess approval=never" });
    expect(items.find((i) => i.type === "assistant")).toMatchObject({ text: "Hello gpt-other/high" });
    // Somnio's echo is the only copy of the message; Codex's own userMessage item doesn't add a second.
    expect(items.filter((i) => i.type === "user").map((i) => (i as any).text)).toEqual(["hi"]);
    // The window holds the last request's tokens; the meter's breakdown is fitted to that total.
    expect((await mgr.open(s.id)).summary.context).toEqual({ used: 4321, max: 272000 });
    expect(await mgr.context(s.id)).toMatchObject({ used: 4321, max: 272000, estimated: true });
    const children = mgr.list().filter((x) => x.parentId === s.id);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ kind: "subagent", nativeId: "sub-1" });
    expect((await mgr.open(children[0]!.id)).items[0]).toMatchObject({ type: "assistant", text: "sub says hi" });
  });

  it("keeps the effort picked at create over the config default the thread reports", async () => {
    const store = tempStore();
    store.saveAgent({ id: "codex", name: "Codex", driver: "codex", command: process.execPath, args: [path.join(fixtures, "fake-codex.mjs")], env: { FAKE_CODEX_EFFORT: "xhigh" }, enabled: true });
    mgr = new SessionManager(store);
    const s = await mgr.create({ agentId: "codex", cwd: process.cwd(), mode: "full-access", effort: "low" });
    await waitFor(async () => (await mgr!.open(s.id)).summary.status === "idle");
    expect((await mgr.open(s.id)).summary.effort).toBe("low");
    // The picks come back for the next new session of this agent, after a restart too.
    expect(store.settings().lastPicks?.codex).toEqual({ mode: "full-access", effort: "low" });
    await mgr.send(s.id, "hi");
    const perm = (await waitFor(async () => (await mgr!.open(s.id)).items.find((i) => i.type === "permission"))) as any;
    mgr.respond(s.id, perm.request.requestId, { kind: "permission", optionId: "accept" });
    const reply = await waitFor(async () => (await mgr!.open(s.id)).items.find((i) => i.type === "assistant" && (i as any).text.includes("/")));
    expect((reply as any).text).toBe("Hello gpt-fake/low");
  });

  it("maps presets both ways and accepts free text", () => {
    expect(codexModeToPolicy("full-access")).toEqual({ approval: "never", sandbox: "danger-full-access" });
    expect(codexModeToPolicy("on-request:read-only")).toEqual({ approval: "on-request", sandbox: "read-only" });
    expect(presetFor("on-request", "workspace-write")).toBe("auto");
    expect(presetFor("never", "read-only")).toBe("never:read-only");
  });
});
