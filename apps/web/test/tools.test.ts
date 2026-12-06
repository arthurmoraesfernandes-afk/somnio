import { describe, expect, it } from "vitest";

import { diffRows, diffStat, displayTitle, formatUsd, inputDiffs, mentionTokens, parsePatch, relativeTo } from "../src/tools";

describe("tool display helpers", () => {
  it("reads edits from tool inputs", () => {
    expect(inputDiffs({ file_path: "/a.ts", old_string: "x", new_string: "y" })).toEqual([{ path: "/a.ts", oldText: "x", newText: "y" }]);
    expect(inputDiffs({ file_path: "/a.ts", edits: [{ old_string: "a", new_string: "b" }, { bad: 1 }] })).toEqual([{ path: "/a.ts", oldText: "a", newText: "b" }]);
    expect(inputDiffs({ file_path: "/n.ts", content: "new\n" })).toEqual([{ path: "/n.ts", newText: "new\n" }]);
    expect(inputDiffs({ command: "ls" })).toEqual([]);
    expect(inputDiffs("text")).toEqual([]);
  });

  it("keeps shared lines as context and counts only changes", () => {
    const d = { path: "f", oldText: "a\nb\nc\n", newText: "a\nB\nb2\nc\n" };
    expect(diffRows(d).map((r) => r.kind + r.text)).toEqual(["ctxa", "delb", "addB", "addb2", "ctxc"]);
    expect(diffStat([d])).toEqual({ add: 2, del: 1 });
    expect(diffStat([{ path: "n", newText: "x\ny\n" }])).toEqual({ add: 2, del: 0 });
  });

  it("shows paths inside the session folder relative to it", () => {
    expect(relativeTo("Read /home/u/p/src/a.ts", "/home/u/p")).toBe("Read src/a.ts");
    expect(relativeTo("Read /home/u/px/a.ts", "/home/u/p")).toBe("Read /home/u/px/a.ts");
    expect(relativeTo("Edit C:\\proj\\src\\a.ts", "C:\\proj\\")).toBe("Edit src\\a.ts");
    expect(relativeTo("ls /", "/")).toBe("ls /");
  });
});

describe("unified diffs", () => {
  it("reads hunks with line numbers", () => {
    const patch = "diff --git a/a b/a\nindex 1..2 100644\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@ fn\n one\n-two\n+TWO\n three\n\\ No newline at end of file\n";
    expect(parsePatch(patch)).toEqual([
      { kind: "hunk", text: "@@ -1,3 +1,3 @@ fn" },
      { kind: "ctx", text: "one", old: 1, new: 1 },
      { kind: "del", text: "two", old: 2 },
      { kind: "add", text: "TWO", new: 2 },
      { kind: "ctx", text: "three", old: 3, new: 3 },
    ]);
  });
  it("ignores headers and empty patches", () => {
    expect(parsePatch("")).toEqual([]);
    expect(parsePatch("--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+new\n")).toEqual([{ kind: "hunk", text: "@@ -0,0 +1 @@" }, { kind: "add", text: "new", new: 1 }]);
  });
});

describe("displayTitle", () => {
  it("shortens paths in a session title", () => {
    expect(displayTitle("In /home/a/proj, add tests", "/home/a", "/home/a")).toBe("In proj, add tests");
    expect(displayTitle("Look at /home/a/x/y.ts", "/srv/app", "/home/a")).toBe("Look at ~/x/y.ts");
    expect(displayTitle("Fix C:\\Users\\v\\app\\a.ts", "C:\\Users\\v\\app", "C:\\Users\\v")).toBe("Fix a.ts");
    expect(displayTitle("Plain title", undefined, "")).toBe("Plain title");
  });
});

describe("path prefixes", () => {
  it("only replaces a folder where a path starts", () => {
    expect(displayTitle("See /var/lib/app/data and /app/x", undefined, "/app")).toBe("See /var/lib/app/data and ~/x");
    expect(relativeTo("/srv/app/a.ts vs /srv/app2/b.ts vs x/srv/app/c", "/srv/app")).toBe("a.ts vs /srv/app2/b.ts vs x/srv/app/c");
    expect(relativeTo("Read `/srv/app/a.ts`", "/srv/app/")).toBe("Read `a.ts`");
  });
});

describe("mentionTokens", () => {
  it("turns dropped paths into @-mentions", () => {
    expect(mentionTokens(["/srv/app/src/a.ts", "/tmp/my notes.md"], "/srv/app")).toBe('@src/a.ts @"/tmp/my notes.md"');
    expect(mentionTokens(["C:\\Users\\v\\app\\b.ts"], "C:\\Users\\v\\app")).toBe("@b.ts");
  });
});

describe("formatUsd", () => {
  it("shows a tenth of a cent below a dollar and cents above", () => {
    expect(formatUsd(0.0943)).toBe("$0.094");
    expect(formatUsd(2.5)).toBe("$2.50");
    expect(formatUsd(0.0004)).toBe("<$0.001");
    expect(formatUsd(0)).toBe("$0");
  });
});
