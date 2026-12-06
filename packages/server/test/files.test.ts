import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { listFiles, readFile, READ_LIMIT, score, searchFiles, walk } from "../src/files.js";

describe("file mentions", () => {
  it("ranks basename hits first, lists folders, and skips heavy folders", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-files-"));
    try {
      for (const f of ["src/app.ts", "src/components/AppShell.tsx", "docs/apple.md", "node_modules/x/app.js", "README.md"]) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), "");
      }
      const hits = await searchFiles(root, "app");
      expect(hits[0]).toBe("src/app.ts");
      expect(hits).toContain("src/components/AppShell.tsx");
      expect(hits.some((h) => h.startsWith("node_modules"))).toBe(false);
      expect(await searchFiles(root, "comp")).toContain("src/components/");
      expect(await searchFiles(root, "sapts")).toContain("src/app.ts"); // subsequence
      expect(score("README.md", "zz")).toBe(-Infinity);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds the walk, never follows links, scopes folder queries and shares a running walk", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-files-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-out-"));
    try {
      for (const f of ["src/comp/Button.tsx", "src/comp/Card.tsx", "lib/comp.ts", "a/b/c/d.txt"]) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), "");
      }
      fs.writeFileSync(path.join(outside, "secret.txt"), "");
      fs.symlinkSync(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
      const all = await walk(root);
      expect(all.some((p) => p.includes("secret"))).toBe(false);
      // Every entry read counts against the budget, so the walk stops early.
      expect((await walk(root, 3)).length).toBeLessThanOrEqual(3);
      // A folder part looks inside that folder; Windows separators work too.
      const scoped = await searchFiles(root, "src\\comp/");
      expect([...scoped].sort()).toEqual(["src/comp/Button.tsx", "src/comp/Card.tsx"]);
      expect(await searchFiles(root, "src/comp/ca")).toEqual(["src/comp/Card.tsx"]);
      // Overlapping requests for one folder share one walk.
      const other = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-files-"));
      try {
        fs.writeFileSync(path.join(other, "x.txt"), "");
        const first = listFiles(other);
        expect(listFiles(other)).toBe(first);
        expect(await first).toEqual(["x.txt"]);
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reads files for the viewer: relative to cwd, line suffixes, size cap, binary", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-read-"));
    try {
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(READ_LIMIT + 10));
      fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 0, 2]));
      expect(await readFile("src/a.ts", root)).toMatchObject({ path: path.join(root, "src", "a.ts"), content: "export const a = 1;\n", truncated: false, binary: false });
      expect((await readFile("src/a.ts:12:3", root)).path).toBe(path.join(root, "src", "a.ts"));
      const big = await readFile(path.join(root, "big.txt"));
      expect(big.truncated).toBe(true);
      expect(big.content.length).toBe(READ_LIMIT);
      expect(await readFile("bin.dat", root)).toMatchObject({ binary: true, content: "" });
      await expect(readFile("missing.ts", root)).rejects.toThrow(/No such file/);
      await expect(readFile("src", root)).rejects.toThrow(/Not a file/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
