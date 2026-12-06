import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

describe("styles.css", () => {
  it("closes every block, so a merge that drops a brace cannot swallow the rules after it", () => {
    const css = fs.readFileSync(path.join(__dirname, "../src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
      // Braces inside quoted values (content: "{") are not blocks.
      .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, "\"\"");
    let depth = 0;
    let line = 1;
    for (const ch of css) {
      if (ch === "\n") line++;
      else if (ch === "{") depth++;
      else if (ch === "}") depth--;
      // Plain rules nest only inside @media/@keyframes/@supports, so depth never passes 2.
      expect(depth, `line ${line}`).toBeGreaterThanOrEqual(0);
      expect(depth, `line ${line}`).toBeLessThanOrEqual(2);
    }
    expect(depth).toBe(0);
  });
});
