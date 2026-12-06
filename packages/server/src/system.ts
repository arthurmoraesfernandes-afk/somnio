import { spawn as crossSpawn } from "cross-spawn";
import fs from "node:fs";
import path from "node:path";

import type { Opener } from "@somnio/protocol";

import { resolveCommand } from "./proc.js";

/** Editors that take a folder or file as their argument, by their CLI launcher. */
const EDITORS: Opener[] = [
  { id: "code", name: "VS Code" },
  { id: "cursor", name: "Cursor" },
  { id: "windsurf", name: "Windsurf" },
  { id: "zed", name: "Zed" },
  { id: "code-insiders", name: "VS Code Insiders" },
  { id: "subl", name: "Sublime Text" },
  { id: "idea", name: "IntelliJ IDEA" },
  { id: "webstorm", name: "WebStorm" },
  { id: "pycharm", name: "PyCharm" },
  { id: "fleet", name: "Fleet" },
];

const LINUX_TERMINALS = ["x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "kitty", "alacritty", "wezterm", "xterm"];

function linuxTerminal(): string | null {
  for (const t of LINUX_TERMINALS) if (resolveCommand(t)) return t;
  return null;
}

/** Where a path can be opened on this machine: the file manager, a terminal, and installed editors. */
export function listOpeners(): Opener[] {
  const out: Opener[] = [{ id: "files", name: process.platform === "darwin" ? "Finder" : process.platform === "win32" ? "Explorer" : "Files" }];
  if (process.platform !== "linux" || linuxTerminal()) out.push({ id: "terminal", name: "Terminal" });
  for (const e of EDITORS) if (resolveCommand(e.id)) out.push(e);
  return out;
}

function detach(command: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = crossSpawn(command, args, { cwd, detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** The command line that opens `target` with `opener`. Unknown opener ids run as a command given the path. */
export function openCommand(target: string, opener: string, platform = process.platform): { command: string; args: string[]; cwd?: string } {
  const dir = isDir(target) ? target : path.dirname(target);
  if (opener === "files") {
    // Separate arguments: explorer.exe misparses a quoted "/select,<path with spaces>" but takes `/select, "<path>"`.
    if (platform === "win32") return { command: "explorer.exe", args: isDir(target) ? [target] : ["/select,", target] };
    if (platform === "darwin") return { command: "open", args: isDir(target) ? [target] : ["-R", target] };
    return { command: "xdg-open", args: [dir] };
  }
  if (opener === "terminal") {
    // The folder goes in as the working directory, never through cmd's parser, where & or ^ in a name would run.
    if (platform === "win32") return resolveCommand("wt") ? { command: "wt", args: ["-d", dir] } : { command: "cmd.exe", args: ["/c", "start", "cmd.exe"], cwd: dir };
    if (platform === "darwin") return { command: "open", args: ["-a", "Terminal", dir] };
    return { command: linuxTerminal() ?? "x-terminal-emulator", args: [], cwd: dir };
  }
  return { command: opener, args: [target] };
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export async function openPath(target: string, opener = "files"): Promise<void> {
  if (!target || !fs.existsSync(target)) throw new Error("Not found");
  const { command, args, cwd } = openCommand(path.resolve(target), opener.trim() || "files");
  await detach(command, args, cwd);
}
