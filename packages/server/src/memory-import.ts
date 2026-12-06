import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { MemoryKind, MemoryRecord } from "@somnio/protocol";

import { redact, type PassiveMemory } from "./memory.js";

/**
 * Imports a memctl store into Passive Memory. memctl keeps one Markdown note per record under
 * `<store>/bm-projects/<hash>/memctl/<session>/<seq>-<type>-<title>.md`, YAML front matter first.
 * Distilled records, consolidated facts and legacy claude-mem observations come over; raw turn
 * captures, session bookkeeping and retired records don't. Ids are stable, so importing again only
 * adds what's new.
 */

const MAX_FILES = 200_000;

/** Front matter as memctl (and Basic Memory's own rewrites) write it: flat scalars, string lists, one level of nesting. */
export function frontMatter(text: string): { fm: Record<string, unknown>; body: string } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fm: {}, body: text };
  const fm: Record<string, unknown> = {};
  let list: string | null = null;
  for (const line of m[1]!.split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && list) {
      (fm[list] as unknown[]).push(scalar(item[1]!));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, k, v] = kv;
    if (v === "" || v === "[]") {
      fm[k!] = [];
      list = v === "" ? k! : null;
    } else {
      fm[k!] = scalar(v!);
      list = null;
    }
  }
  return { fm, body: m[2] ?? "" };
}

function scalar(v: string): unknown {
  const s = v.trim();
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s === "null" || s === "~") return null;
  if (s === "true" || s === "false") return s === "true";
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/** memctl's record types that carry knowledge, and the kind each becomes. */
const TYPES: Record<string, MemoryKind | "fact-level"> = {
  distilled: "context",
  fact: "fact-level",
  decision: "decision",
  bugfix: "incident",
  discovery: "fact",
  feature: "context",
  change: "context",
  refactor: "context",
};
const CATEGORY: Record<string, MemoryKind> = {
  preference: "preference",
  "environment-fact": "fact",
  "project-fact": "fact",
  decision: "decision",
  "workflow-procedure": "procedure",
  "incident-lesson": "incident",
};

const text = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? redact(v.trim()).slice(0, n) : undefined);
const list = (v: unknown, k: number): string[] | undefined => {
  const out = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => redact(x).slice(0, 300)).slice(0, k) : [];
  return out.length ? out : undefined;
};

/** One note as a record, or null when it isn't knowledge (or is retired). */
export function noteToRecord(file: string, content: string): MemoryRecord | null {
  const { fm, body } = frontMatter(content);
  const type = typeof fm.type === "string" ? fm.type : "";
  const mapped = TYPES[type];
  if (!mapped) return null;
  const status = typeof fm.status === "string" ? fm.status : "";
  if (["superseded", "retracted", "archived"].includes(status) || fm.superseded_by) return null;
  const project = text(fm.project, 1000);
  if (!project || project === "(unknown)") return null;
  const firstLine = body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"));
  const claim = text(fm.claim, 800) ?? text(firstLine, 800);
  const title = text(fm.record_title, 120) ?? text(fm.title, 120) ?? (claim ? claim.slice(0, 80) : undefined);
  if (!title || !claim) return null;
  const ts = typeof fm.ts === "number" ? fm.ts : fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  const category = typeof fm.category === "string" ? CATEGORY[fm.category] : undefined;
  const confidence = typeof fm.confidence === "number" && Number.isFinite(fm.confidence) ? Math.min(1, Math.max(0, fm.confidence)) : 0.6;
  const id = `memctl:${text(fm.permalink, 300) ?? path.basename(file, ".md")}:${text(fm.session_id, 80) ?? ""}:${fm.seq ?? ""}`;
  return {
    id,
    project,
    level: mapped === "fact-level" ? "fact" : "observation",
    kind: category ?? (mapped === "fact-level" ? "fact" : mapped),
    title,
    claim,
    why: text(fm.why, 800),
    howToApply: text(fm.how_to_apply, 800),
    facts: list(fm.facts, 10),
    files: list(fm.files, 12),
    confidence,
    status: "active",
    createdAt: ts,
    updatedAt: ts,
    sessionId: text(fm.session_id, 120),
    engine: "import:memctl",
    // Already settled in memctl: searchable, but not fed to consolidation again (tens of thousands of notes).
    consolidatedAt: ts,
  };
}

export function defaultMemctlPath(): string {
  return path.join(os.homedir(), ".memctl");
}

/** Walk a memctl store and add every knowledge note not imported yet. Bounded: memctl stores hold tens of thousands of notes. */
export async function importMemctl(memory: PassiveMemory, root = defaultMemctlPath()): Promise<{ imported: number; skipped: number }> {
  const base = fs.existsSync(path.join(root, "bm-projects")) ? path.join(root, "bm-projects") : root;
  if (!fs.existsSync(base)) throw new Error(`No memctl store at ${root}`);
  const files: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (files.length >= MAX_FILES || depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".md")) files.push(p);
    }
  };
  await walk(base, 0);
  let imported = 0;
  let skipped = 0;
  const batch: MemoryRecord[] = [];
  for (const f of files) {
    let rec: MemoryRecord | null = null;
    try {
      rec = noteToRecord(f, await fs.promises.readFile(f, "utf8"));
    } catch {
      rec = null;
    }
    if (!rec || memory.store.get(rec.id)) {
      skipped++;
      continue;
    }
    batch.push(rec);
    imported++;
    if (batch.length >= 500) memory.store.put(...batch.splice(0));
  }
  memory.store.put(...batch);
  memory.refresh();
  return { imported, skipped };
}
