import type fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { SessionOrigin, TranscriptItem } from "@somnio/protocol";

import { isNarrationSignature } from "../drivers/narration.js";
import { describeTool, isCopyPlaceholder, toolOutputText } from "../toolinfo.js";
import { cleanTitle, lastRecordTime, lastTimestamp, listDir, parseJson, pool, readHeadLines, readJsonl, readTailLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";

/** Map Claude Code's `entrypoint` marker to a Somnio origin. */
export function claudeOrigin(entrypoint: string | undefined): SessionOrigin {
  if (!entrypoint) return "unknown";
  const e = entrypoint.toLowerCase();
  if (e === "cli") return "cli";
  if (e.includes("desktop")) return "desktop";
  if (e.includes("vscode") || e.includes("jetbrains") || e.includes("ide") || e.includes("zed") || e.includes("cursor")) return "ide";
  if (e.startsWith("sdk") || e.includes("headless") || e.includes("print") || e.includes("github-action")) return "sdk";
  if (e.includes("remote") || e.includes("web") || e.includes("cloud") || e.includes("claude-ai") || e.includes("mobile")) return "cloud";
  return "unknown";
}

function userText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter((c: any) => c?.type === "text").map((c: any) => c.text as string);
  return texts.length ? texts.join("\n") : null;
}

/**
 * Whether a session was driven by a program rather than a person, when its records say so. Newer
 * CLIs mark each turn's origin (turnOrigin); an SDK run also opens with a session-owner record.
 * The entrypoint can't tell: an SDK host may present itself as the desktop app.
 */
export function claudeAutomated(records: any[]): boolean {
  let sdk = false;
  for (const r of records) {
    const o = typeof r?.turnOrigin === "string" ? r.turnOrigin : typeof r?.turnOrigin?.type === "string" ? r.turnOrigin.type : undefined;
    if (!o) continue;
    if (o === "human" || o === "peer") return false;
    if (o === "sdk" || o === "scheduled") sdk = true;
  }
  return sdk || records[0]?.type === "session-owner";
}

/**
 * Whether a session was started from a claude.ai project (Remote Control from the web), not by the
 * user in the desktop app: its records carry projectsSession, or it was launched (derived-from via
 * "launch", no scheduled-task start) with no desktop bridge-session.
 */
export function claudeFromProject(records: any[]): boolean {
  if (records.some((r) => r?.projectsSession === true)) return true;
  const launched = records.some((r) => r?.type === "derived-from" && Array.isArray(r.sessions) && r.sessions.some((x: any) => x?.via === "launch" && !x.started));
  return launched && !records.some((r) => r?.type === "bridge-session");
}

/** Turn command wrapper markup into what the user typed. */
function displayUserText(text: string): string | null {
  // Reminders injected ahead of the prompt are not what the user typed; the prompt after them is.
  // Only leading ones go, so a reminder quoted inside a prompt stays.
  text = text.replace(/^(\s*<system-reminder>[\s\S]*?<\/system-reminder>)+\s*/, "");
  if (!text) return null;
  const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) {
    const args = text.match(/<command-args>([^<]*)<\/command-args>/)?.[1] ?? "";
    return `${cmd[1]} ${args}`.trim();
  }
  if (/^<(local-command-stdout|local-command-stderr|system-reminder|command-message)/.test(text.trim())) return null;
  if (text.startsWith("Caveat: The messages below were generated")) return null;
  return text;
}

function isTitleCandidate(rec: any): string | null {
  if (rec?.type !== "user" || rec.isMeta || rec.isCompactSummary) return null;
  const t = userText(rec.message?.content);
  if (!t) return null;
  const shown = displayUserText(t);
  if (!shown || shown.startsWith("/")) return null;
  return shown;
}

async function summarize(file: string, agentId: string, parentNative?: string, known?: fs.Stats): Promise<HistoryEntry | null> {
  // The scan has just stat'ed it: one stat per file, not two.
  let stat = known;
  if (!stat) {
    try {
      stat = await fsp.stat(file);
    } catch {
      return null;
    }
  }
  if (stat.size === 0) return null;
  let head = (await readHeadLines(file, 48 * 1024, stat.size)).map(parseJson).filter(Boolean);
  // Large early records (attachments, pasted files) can push the markers past the first read.
  if (stat.size > 48 * 1024 && !head.some((r: any) => r.entrypoint) ) head = (await readHeadLines(file, 768 * 1024)).map(parseJson).filter(Boolean);
  const tail = (await readTailLines(file, stat.size, 64 * 1024)).map(parseJson).filter(Boolean);
  let sessionId: string | undefined;
  let entrypoint: string | undefined;
  let cwd = "";
  let title: string | undefined;
  let customTitle: string | undefined;
  let createdAt: number | undefined;
  let sidechain = false;
  let model: string | undefined;
  let agentName: string | undefined;
  for (const r of [...head, ...tail]) {
    if (r.type === "custom-title" && r.customTitle) customTitle = r.customTitle;
    if (r.type === "ai-title" && r.aiTitle && !customTitle) customTitle = r.aiTitle;
    if (r.type === "summary" && r.summary && !title) title = r.summary;
    if (r.type === "agent-name" && r.agentName) agentName = r.agentName;
  }
  for (const r of head) {
    sessionId ??= r.sessionId;
    entrypoint ??= r.entrypoint;
    if (!cwd && r.cwd) cwd = r.cwd;
    if (r.isSidechain) sidechain = true;
    if (!createdAt && r.timestamp) createdAt = Date.parse(r.timestamp);
    if (!model && r.type === "assistant" && r.message?.model && r.message.model !== "<synthetic>") model = r.message.model;
    if (!title) {
      const t = isTitleCandidate(r);
      if (t) title = t;
    }
  }
  const automated = claudeAutomated([...head, ...tail]);
  const fromProject = !automated && claudeFromProject([...head, ...tail]);
  const base = path.basename(file, ".jsonl");
  const isSub = !!parentNative || sidechain;
  const nativeId = isSub ? base : sessionId ?? base;
  if (!sessionId && !head.length) return null;
  const parent = parentNative ?? (sidechain ? sessionId : undefined);
  return {
    id: isSub ? `h:${agentId}:${parent}:${base}` : `h:${agentId}:${nativeId}`,
    agentId,
    nativeId: isSub ? parent ?? nativeId : nativeId,
    title: cleanTitle(customTitle ?? agentName ?? title ?? "Untitled"),
    cwd,
    origin: automated ? "sdk" : fromProject ? "cloud" : claudeOrigin(entrypoint),
    originDetail: automated && entrypoint && claudeOrigin(entrypoint) !== "sdk" ? `${entrypoint} · sdk` : fromProject ? `${entrypoint ?? "claude"} · project` : entrypoint,
    kind: isSub ? "subagent" : "top",
    parentId: isSub && parent ? `h:${agentId}:${parent}` : undefined,
    createdAt: createdAt ?? stat.birthtimeMs ?? stat.mtimeMs,
    // The last message's time, not the file's: other tools touch transcripts in bulk without adding to them.
    updatedAt: lastTimestamp(tail) ?? (stat.size <= 48 * 1024 ? lastTimestamp(head) : await lastRecordTime(file, stat.size)) ?? stat.mtimeMs,
    model,
    path: file,
  };
}

export const claudeHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    await pool(await listDir(root), 16, async (proj) => {
      if (!proj.isDirectory()) return;
      const pdir = path.join(root, proj.name);
      for (const e of await listDir(pdir)) {
        if (e.isFile() && e.name.endsWith(".jsonl")) out.push({ path: path.join(pdir, e.name) });
        else if (e.isDirectory()) {
          const subdir = path.join(pdir, e.name, "subagents");
          for (const s of await listDir(subdir)) if (s.isFile() && s.name.endsWith(".jsonl")) out.push({ path: path.join(subdir, s.name), parentNative: e.name });
        }
      }
    });
    return out;
  },

  summarize(file, agentId, st) {
    return summarize(file.path, agentId, file.parentNative, st);
  },

  async load(entry) {
    return parseClaudeTranscript(readJsonl(entry.path), entry);
  },
};

/**
 * live: the records are a copy of a conversation that may still be running elsewhere (a cloud session),
 * so every call without a result stays running. Otherwise only a call whose result is a copy's filler
 * does (it shows as a call that never finished); the rest of a finished transcript's calls are done.
 */
export async function parseClaudeTranscript(records: AsyncIterable<any> | Iterable<any>, entry?: Pick<HistoryEntry, "agentId" | "nativeId" | "kind">, live = false): Promise<TranscriptItem[]> {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  const unknown = new Set<string>();
  for await (const r of records as AsyncIterable<any>) {
    const at = r.timestamp ? Date.parse(r.timestamp) : undefined;
    if (r.type === "user") {
      const content = r.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type !== "tool_result") continue;
          const tool = tools.get(block.tool_use_id);
          if (!tool) continue;
          if (isCopyPlaceholder(block)) {
            // Never over a real result.
            if (tool.status === "running") unknown.add(tool.id);
            continue;
          }
          unknown.delete(tool.id);
          tool.status = block.is_error ? "error" : "done";
          tool.output = toolOutputText(block.content);
          const agentIdOfChild = r.toolUseResult?.agentId;
          if (tool.kind === "agent" && agentIdOfChild && entry) {
            tool.childSessionId = `h:${entry.agentId}:${entry.nativeId}:agent-${agentIdOfChild}`;
          }
        }
      }
      if (r.isMeta || r.isCompactSummary) {
        if (r.isCompactSummary) items.push({ type: "notice", id: r.uuid, level: "info", text: "Conversation compacted", at });
        continue;
      }
      const images = Array.isArray(content)
        ? content.filter((c: any) => c?.type === "image" && c.source?.type === "base64").map((c: any) => ({ mediaType: c.source.media_type, data: c.source.data }))
        : [];
      const text = userText(content);
      // A message of images alone is a message too.
      const shown = text == null ? null : displayUserText(text);
      if (!shown && !(images.length && !text?.trim())) continue;
      items.push({ type: "user", id: r.uuid, text: shown ?? "", images: images.length ? images : undefined, at });
    } else if (r.type === "assistant") {
      const content: any[] = Array.isArray(r.message?.content) ? r.message.content : [];
      content.forEach((block, i) => {
        const id = `${r.uuid}:${i}`;
        if (block.type === "text" && block.text) items.push({ type: "assistant", id, text: block.text, at });
        // A progress update between tool calls is a thinking block the server tags as narration: reply text.
        else if (block.type === "thinking" && block.thinking) items.push({ type: isNarrationSignature(block.signature) ? "assistant" : "thinking", id, text: block.thinking, at });
        else if (block.type === "tool_use") {
          const { title, kind } = describeTool(block.name, block.input);
          const tool: Extract<TranscriptItem, { type: "tool" }> = { type: "tool", id: block.id, name: block.name, title, kind, input: block.input, status: "running", at };
          tools.set(block.id, tool);
          items.push(tool);
          if (block.name === "TodoWrite" && Array.isArray(block.input?.todos)) {
            const existing = items.findIndex((x) => x.type === "plan");
            const plan: TranscriptItem = { type: "plan", id: "plan", entries: block.input.todos.map((t: any) => ({ content: t.content, status: t.status })), at };
            if (existing >= 0) items.splice(existing, 1);
            items.push(plan);
          }
        }
      });
    } else if (r.type === "system" && r.subtype === "compact_boundary") {
      items.push({ type: "notice", id: r.uuid, level: "info", text: "Conversation compacted", at });
    }
  }
  if (!live) for (const t of tools.values()) if (t.status === "running" && !unknown.has(t.id)) t.status = "done";
  return items;
}

export { parseJson };
