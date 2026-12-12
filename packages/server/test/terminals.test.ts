import os from "node:os";

import { describe, expect, it } from "vitest";

import { defaultShell, disarmPidKill, TerminalManager } from "../src/terminals.js";

describe("terminals", () => {
  it("picks the user's shell", () => {
    const sh = defaultShell();
    expect(sh.file).toBeTruthy();
    if (process.platform !== "win32") expect(defaultShell({ SHELL: "/bin/sh" }).file).toBe("/bin/sh");
  });

  it("runs a shell, keeps its scrollback and reports its exit", async () => {
    const events: { event: string; data: any }[] = [];
    const tm = new TerminalManager((event, data) => events.push({ event, data }));
    const env: Record<string, string> = { ...(process.env as Record<string, string>), SOMNIO_T: "somnio-ok" };
    if (process.platform !== "win32") env.SHELL = "/bin/sh";
    const t = await tm.create({ owner: "s1", cwd: os.tmpdir(), cols: 100, rows: 30, env });
    expect(tm.list("s1").map((i) => i.id)).toEqual([t.id]);
    expect(tm.list("other")).toEqual([]);
    tm.write(t.id, process.platform === "win32" ? "echo $env:SOMNIO_T\r" : "echo $SOMNIO_T\r");
    const seen = () => events.some((e) => e.event === "terminal.data" && e.data.id === t.id && String(e.data.data).includes("somnio-ok"));
    for (let i = 0; i < 150 && !seen(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(seen()).toBe(true);
    expect(tm.attach(t.id).buffer).toContain("somnio-ok");
    tm.resize(t.id, 120, 40);
    tm.close(t.id);
    for (let i = 0; i < 100 && !events.some((e) => e.event === "terminal.exit"); i++) await new Promise((r) => setTimeout(r, 100));
    expect(events.find((e) => e.event === "terminal.exit")?.data.id).toBe(t.id);
    expect(tm.list()).toEqual([]);
    expect(() => tm.write(t.id, "x")).toThrow(/closed/);
  });

  it("never ends a Windows terminal's processes by pid, which may by then belong to another process", async () => {
    const listed = [4242, 4343];
    const fake = { _agent: { _getConsoleProcessList: () => Promise.resolve(listed) } };
    disarmPidKill(fake, "linux");
    expect(await fake._agent._getConsoleProcessList()).toEqual(listed);
    disarmPidKill(fake, "win32");
    expect(await fake._agent._getConsoleProcessList()).toEqual([]);
    expect(() => disarmPidKill({}, "win32")).not.toThrow();
    expect(() => disarmPidKill(null, "win32")).not.toThrow();
  });
});
