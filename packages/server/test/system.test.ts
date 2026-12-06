import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { listOpeners, openCommand } from "../src/system.js";

describe("open in", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-open-"));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "x");

  it("always offers the file manager", () => {
    expect(listOpeners()[0]?.id).toBe("files");
  });

  it("reveals files and opens folders in the file manager", () => {
    expect(openCommand(dir, "files", "win32")).toEqual({ command: "explorer.exe", args: [dir] });
    expect(openCommand(file, "files", "win32")).toEqual({ command: "explorer.exe", args: ["/select,", file] });
    expect(openCommand(file, "files", "darwin")).toEqual({ command: "open", args: ["-R", file] });
    expect(openCommand(file, "files", "linux")).toEqual({ command: "xdg-open", args: [dir] });
  });

  it("opens a terminal in the folder", () => {
    expect(openCommand(file, "terminal", "darwin")).toEqual({ command: "open", args: ["-a", "Terminal", dir] });
    expect(openCommand(dir, "terminal", "linux").cwd).toBe(dir);
    // Without Windows Terminal the folder is the working directory, never part of cmd's command line.
    const win = openCommand(dir, "terminal", "win32");
    if (win.command === "cmd.exe") expect(win).toEqual({ command: "cmd.exe", args: ["/c", "start", "cmd.exe"], cwd: dir });
  });

  it("runs editors and typed commands with the path", () => {
    expect(openCommand(dir, "code")).toEqual({ command: "code", args: [dir] });
    expect(openCommand(file, "nvim-qt")).toEqual({ command: "nvim-qt", args: [file] });
  });
});
