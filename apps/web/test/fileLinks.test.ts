import { describe, expect, it } from "vitest";

import { looksLikeFile } from "../src/fileLinks";

describe("file links in replies", () => {
  it("links paths and file names with known extensions only", () => {
    for (const t of ["src/server.ts", "package.json", "C:\\proj\\a.tsx", "./x.py:12", "~/notes/todo.md", "apps/web/src/App.tsx:3:9"]) expect(looksLikeFile(t)).toBe(true);
    for (const t of ["Math.min", "let", "https://x.com/a.ts", "a b.ts", "v1.2.3", "e.g", "obj.method()"]) expect(looksLikeFile(t)).toBe(false);
  });
});
