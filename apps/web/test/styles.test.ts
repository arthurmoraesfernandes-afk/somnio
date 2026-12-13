import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

describe("styles.css", () => {
  it("closes every block, so a merge that drops a brace cannot swallow the rules after it", () => {
    // Comments and quoted values in one pass (a quoted "/*" is not a comment, a commented quote is not a string),
    // keeping newlines so a failure names the right line.
    const css = fs
      .readFileSync(path.join(__dirname, "../src/styles.css"), "utf8")
      .replace(/\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n]|\\(?:\r\n|[\s\S]))*'/g, (m) => m.replace(/[^\n]/g, " "));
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

  it("keeps every view below the window buttons unless it owns the titlebar row", () => {
    const css = fs.readFileSync(path.join(__dirname, "../src/styles.css"), "utf8");
    for (const p of ["win32", "linux"])
      expect(css).toMatch(new RegExp(`:root\\[data-platform="${p}"\\] \\.main > :not\\(\\.owns-titlebar\\)[^{]*\\{\\s*padding-top: var\\(--wco-h\\)`));
    // A view that owns the titlebar must pad its own header: these are the ones known to.
    const src = (f: string) => fs.readFileSync(path.join(__dirname, "../src", f), "utf8");
    const owners = ["components/SessionView.tsx", "components/NewSession.tsx", "App.tsx"];
    const all = ["App.tsx", ...fs.readdirSync(path.join(__dirname, "../src/components")).map((f) => `components/${f}`)].filter((f) => /\.tsx$/.test(f));
    expect(all.filter((f) => src(f).includes("owns-titlebar")).sort()).toEqual(owners.sort());
  });
  it("keeps message actions in their own row, so they never cover the calls or messages after them", () => {
    const css = fs.readFileSync(path.join(__dirname, "../src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].filter(([, sel]) => /\.msg-actions(?![\w-])/.test(sel!));
    expect(rules.length).toBeGreaterThan(0);
    for (const [, sel, body] of rules) {
      expect(body, sel!.trim()).not.toMatch(/position:\s*(absolute|fixed)/);
      expect(body, sel!.trim()).not.toMatch(/(^|[;\s])(top|bottom):\s*-/);
    }
    // Nor does a row after them get pulled up over them.
    expect(css).not.toMatch(/\.msg-actions\)\s*\+\s*\.result\s*\{[^}]*margin-top:\s*-/);
  });
});
