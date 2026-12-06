/** Display helpers for tool calls, shared by tool rows and permission cards. */

export interface FileDiff {
  path: string;
  oldText?: string;
  newText: string;
}

const str = (v: unknown): v is string => typeof v === "string";

/**
 * File edits read from a tool's input, for agents that send the edit only as arguments: one
 * old/new pair (Claude Edit, Gemini replace), a list of pairs (MultiEdit) or whole new content
 * (Write, write_file). Anything else yields nothing.
 */
export function inputDiffs(input: unknown): FileDiff[] {
  if (!input || typeof input !== "object") return [];
  const i = input as Record<string, unknown>;
  const path = [i.file_path, i.path, i.filePath, i.absolute_path].find(str);
  if (!path) return [];
  if (str(i.old_string) && str(i.new_string)) return [{ path, oldText: i.old_string, newText: i.new_string }];
  if (Array.isArray(i.edits)) {
    const out = i.edits
      .filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && str((e as any).old_string) && str((e as any).new_string))
      .map((e) => ({ path, oldText: e.old_string as string, newText: e.new_string as string }));
    return out;
  }
  if (str(i.content)) return [{ path, newText: i.content }];
  return [];
}

export interface DiffRow {
  kind: "ctx" | "del" | "add";
  text: string;
}

/** Lines both sides share at the start and end are context; the middle is removed, then added. */
export function diffRows(d: FileDiff): DiffRow[] {
  // A final newline ends the last line; it does not start an empty one.
  const lines = (t: string) => t.replace(/\n$/, "").split("\n");
  const oldLines = !d.oldText ? [] : lines(d.oldText);
  const newLines = d.newText === "" ? [] : lines(d.newText);
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++;
  let tail = 0;
  while (tail < oldLines.length - head && tail < newLines.length - head && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]) tail++;
  return [
    ...oldLines.slice(0, head).map((text) => ({ kind: "ctx" as const, text })),
    ...oldLines.slice(head, oldLines.length - tail).map((text) => ({ kind: "del" as const, text })),
    ...newLines.slice(head, newLines.length - tail).map((text) => ({ kind: "add" as const, text })),
    ...newLines.slice(newLines.length - tail).map((text) => ({ kind: "ctx" as const, text })),
  ];
}

/** Lines added and removed across diffs. */
export function diffStat(diffs: FileDiff[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const d of diffs) {
    for (const r of diffRows(d)) {
      if (r.kind === "add") add++;
      else if (r.kind === "del") del++;
    }
  }
  return { add, del };
}

/** A path, or a line that names one, shown relative to the session's folder when it lies inside it. */
export function relativeTo(text: string, cwd: string | undefined): string {
  const base = cwd?.replace(/[\\/]+$/, "");
  return base ? replacePrefix(text, base, "") : text;
}

/** Replaces `base` followed by a path separator, only where it starts a path (not inside a longer one). */
function replacePrefix(text: string, base: string, by: string): string {
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w.~\\-/\\\\])${escaped}([\\\\/])`, "g"), by ? `${by}$1` : "");
}

/** A session title for display: paths under the session's folder become relative, other paths under home start with ~. */
export function displayTitle(title: string, cwd: string | undefined, home: string | undefined): string {
  const out = relativeTo(title, cwd);
  const base = home?.replace(/[\\/]+$/, "");
  return base ? replacePrefix(out, base, "~") : out;
}

export interface PatchRow {
  kind: "ctx" | "del" | "add" | "hunk";
  text: string;
  /** Line numbers on the old and new side (absent where the row has none). */
  old?: number;
  new?: number;
}

/** Rows of a unified diff (`git diff` output); file headers are dropped, hunk headers kept. */
export function parsePatch(patch: string): PatchRow[] {
  const rows: PatchRow[] = [];
  let o = 0;
  let n = 0;
  let inHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      inHunk = true;
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("+")) rows.push({ kind: "add", text: line.slice(1), new: n++ });
    else if (line.startsWith("-")) rows.push({ kind: "del", text: line.slice(1), old: o++ });
    else if (line.startsWith(" ")) rows.push({ kind: "ctx", text: line.slice(1), old: o++, new: n++ });
    // "\ No newline at end of file" and the trailing empty line carry no content.
  }
  return rows;
}

/** Composer tokens for dropped files: paths inside the session folder become relative, spaces get quotes. */
export function mentionTokens(paths: string[], cwd: string | undefined): string {
  return paths
    .map((abs) => {
      const rel = relativeTo(abs, cwd).replace(/\\/g, "/");
      return `@${/\s/.test(rel) ? `"${rel}"` : rel}`;
    })
    .join(" ");
}

/** An estimated price: cents for amounts of a dollar or more, a tenth of a cent below that. */
export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd < 0.001) return "<$0.001";
  return `$${usd.toFixed(3)}`;
}
