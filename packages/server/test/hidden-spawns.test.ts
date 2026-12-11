import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// On Windows a console program started without windowsHide opens a terminal window on the user's screen.
// Only opening a file or a terminal on purpose (files.ts, system.ts) may show one.
const SHOWN_ON_PURPOSE = new Set(["files.ts", "system.ts"]);

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
}

describe("child processes", () => {
  it("start hidden on Windows", () => {
    const root = path.resolve(__dirname, "../../..");
    const files = [...sources(path.join(root, "packages/server/src")), ...sources(path.join(root, "apps/desktop/src"))];
    const bare: string[] = [];
    for (const file of files) {
      if (SHOWN_ON_PURPOSE.has(path.basename(file))) continue;
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/(?<![.\w])(?:execFile|spawn|execFileSync|spawnSync|exec)\(/g)) {
        const call = text.slice(m.index!, m.index! + 400);
        if (/^exec\(/.test(call) && !/child_process/.test(text)) continue;
        if (/^spawn\(file: string/.test(call)) continue;
        if (!/windowsHide/.test(call)) bare.push(`${path.relative(root, file)}:${text.slice(0, m.index).split("\n").length}`);
      }
    }
    expect(bare).toEqual([]);
  });
});
