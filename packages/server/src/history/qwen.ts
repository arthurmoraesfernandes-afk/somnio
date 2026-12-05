import fsp from "node:fs/promises";
import path from "node:path";

import type { TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { cleanTitle, listDir, parseJson, readHeadLines, readJsonl, readTailLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";

/**
 * Qwen Code keeps one JSONL per session in <runtime>/projects/<sanitized cwd>/chats/<sessionId>.jsonl,
 * and each subagent's transcript in .../subagents/<sessionId>/agent-<id>.jsonl beside a .meta.json.
 * Records chain through uuid/parentUuid (a rewind starts a new branch); messages use Gemini-style parts.
 */

const isText = (p: any) => typeof p?.text === "string" && p.text && !p.thought;

function userText(r: any): string {
  if (r?.type !== "user" || (r.provenance && r.provenance !== "real_user") || r.isSidechain) return "";
  return (r.message?.parts ?? []).filter(isText).map((p: any) => p.text).join("\n");
}

async function readMeta(file: string): Promise<any> {
  try {
    return JSON.parse(await fsp.readFile(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
  } catch {
    return null;
  }
}

export const qwenHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    for (const proj of await listDir(root)) {
      if (!proj.isDirectory()) continue;
      const pdir = path.join(root, proj.name);
      const chats = path.join(pdir, "chats");
      for (const f of await listDir(chats)) if (f.isFile() && f.name.endsWith(".jsonl")) out.push({ path: path.join(chats, f.name) });
      const subs = path.join(pdir, "subagents");
      for (const s of await listDir(subs)) {
        if (!s.isDirectory()) continue;
        for (const f of await listDir(path.join(subs, s.name))) if (f.isFile() && /^agent-.*\.jsonl$/.test(f.name)) out.push({ path: path.join(subs, s.name, f.name) });
      }
    }
    return out;
  },

  async summarize({ path: file }, agentId): Promise<HistoryEntry | null> {
    const stat = await fsp.stat(file);
    const head = (await readHeadLines(file, 64 * 1024)).map(parseJson).filter(Boolean);
    const tail = (await readTailLines(file, stat.size, 32 * 1024)).map(parseJson).filter(Boolean);
    const first = head.find((r: any) => r.sessionId) ?? tail.find((r: any) => r.sessionId);
    if (!first) return null;
    const sub = path.basename(path.dirname(path.dirname(file))) === "subagents";
    let title = "";
    for (const r of [...head, ...tail]) if (r.type === "system" && r.subtype === "custom_title" && r.systemPayload?.customTitle) title = r.systemPayload.customTitle;
    const prompt = head.map(userText).find(Boolean) ?? "";
    const meta = sub ? await readMeta(file) : null;
    const last = [...tail].reverse().find((r: any) => r.timestamp);
    const nativeId = String(first.sessionId);
    const agent = sub ? (meta?.agentId ?? path.basename(file, ".jsonl").replace(/^agent-/, "")) : "";
    return {
      id: sub ? `h:${agentId}:${nativeId}:${agent}` : `h:${agentId}:${nativeId}`,
      agentId,
      nativeId: sub ? agent : nativeId,
      title: cleanTitle(title || (sub ? meta?.description || meta?.agentType : "") || prompt) || "Untitled",
      cwd: first.cwd ?? "",
      origin: "cli",
      originDetail: first.version ? `qwen ${first.version}` : "qwen",
      kind: sub ? "subagent" : "top",
      parentId: sub ? `h:${agentId}:${path.basename(path.dirname(file))}` : undefined,
      createdAt: Date.parse(first.timestamp ?? "") || stat.birthtimeMs,
      updatedAt: Date.parse(last?.timestamp ?? "") || stat.mtimeMs,
      model: ([...tail].reverse().find((r: any) => r.type === "assistant" && r.model) ?? [...head].reverse().find((r: any) => r.type === "assistant" && r.model))?.model,
      path: file,
    };
  },

  async load(entry) {
    const records: any[] = [];
    for await (const r of readJsonl(entry.path)) records.push(r);
    return qwenItems(records);
  },
};

/** Only the active branch: walk back from the last record through parentUuid. */
function activeBranch(records: any[]): any[] {
  const byUuid = new Map(records.filter((r) => typeof r.uuid === "string").map((r) => [r.uuid, r]));
  const leaf = [...records].reverse().find((r) => typeof r.uuid === "string");
  if (!leaf) return records;
  const keep = new Set<string>();
  for (let cur: any = leaf; cur?.uuid && !keep.has(cur.uuid); cur = typeof cur.parentUuid === "string" ? byUuid.get(cur.parentUuid) : undefined) keep.add(cur.uuid);
  return records.filter((r) => typeof r.uuid !== "string" || keep.has(r.uuid));
}

export function qwenItems(all: any[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, number>();
  for (const r of activeBranch(all)) {
    const at = Date.parse(r.timestamp ?? "") || undefined;
    const parts: any[] = r.message?.parts ?? [];
    if (r.type === "user") {
      const text = userText(r);
      if (text) items.push({ type: "user", id: r.uuid, text, at });
    } else if (r.type === "assistant") {
      parts.forEach((p, i) => {
        const id = `${r.uuid}:${i}`;
        if (p.thought && p.text) items.push({ type: "thinking", id, text: p.text, at });
        else if (isText(p)) items.push({ type: "assistant", id, text: p.text, at });
        else if (p.functionCall) {
          const name = String(p.functionCall.name ?? "tool");
          const { title, kind } = describeTool(name, p.functionCall.args);
          const callId = p.functionCall.id ?? id;
          tools.set(callId, items.length);
          items.push({ type: "tool", id: callId, name, title, kind, input: p.functionCall.args, status: "done", at });
        }
      });
    } else if (r.type === "tool_result") {
      for (const p of parts) {
        const res = p.functionResponse;
        if (!res) continue;
        const idx = tools.get(res.id);
        const tool = idx === undefined ? undefined : (items[idx] as Extract<TranscriptItem, { type: "tool" }>);
        if (!tool) continue;
        const out = res.response?.error ?? res.response?.output ?? res.response;
        tool.output = typeof out === "string" ? out : toolOutputText(out);
        if (res.response?.error) tool.status = "error";
      }
    }
  }
  return items;
}
