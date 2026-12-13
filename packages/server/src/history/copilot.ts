import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

import type { SessionOrigin, TranscriptItem } from "@somnio/protocol";

import { describeTool } from "../toolinfo.js";
import { addCompaction, CODEX_COMPACTED } from "../compaction.js";
import { cleanTitle, listDir, parseJson, readHeadLines, readTailLines, type HistoryEntry, type HistoryReader } from "./common.js";

/**
 * GitHub Copilot CLI keeps each session in <COPILOT_HOME>/session-state/<id>/: workspace.yaml (cwd,
 * name, client, timestamps) and events.jsonl, the session's event log. A subagent runs inside its
 * parent's log: its events carry an agentId, opened by subagent.started with the task tool's call id.
 */

const HEAD = 64 * 1024;
/** Logs larger than this are not scanned for subagents (their task calls still show in the parent). */
const SUBAGENT_SCAN_MAX = 64 * 1024 * 1024;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const time = (v: unknown): number | undefined => (typeof v === "string" ? Date.parse(v) || undefined : undefined);

/** Top-level scalar keys of a small YAML document (workspace.yaml holds nothing deeper). */
export function yamlScalars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!.trim();
    if (!v || v === "|" || v === ">" || v.startsWith("|") || v.startsWith(">")) continue;
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      const parsed = parseJson(v);
      v = typeof parsed === "string" ? parsed : v.slice(1, -1);
    } else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1).replace(/''/g, "'");
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]!] = v;
  }
  return out;
}

async function readWorkspace(dir: string): Promise<Record<string, string>> {
  try {
    const fh = await fsp.open(path.join(dir, "workspace.yaml"), "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return yamlScalars(buf.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await fh.close();
    }
  } catch {
    return {};
  }
}

/** Session origin from the client that created it (github/cli, github/acp, an SDK host, an editor). */
function copilotOrigin(client: string | undefined, prompted: boolean): SessionOrigin {
  const c = (client ?? "").toLowerCase();
  if (c.includes("somnio")) return "somnio";
  if (c.includes("acp") || c.includes("vscode") || c.includes("jetbrains") || c.includes("zed") || c.includes("ide")) return "ide";
  if (c.includes("sdk") || c.includes("action") || c.includes("agent")) return "sdk";
  if (c.includes("desktop")) return "desktop";
  // A one-shot prompt (copilot -p) runs unattended, like any scripted run.
  if (!c || c.includes("cli")) return prompted ? "sdk" : "cli";
  return "unknown";
}

const userPrompt = (r: any) => (r?.type === "user.message" && !r.agentId && !str(r.data?.source) ? str(r.data?.content) : undefined);
const stamp = (r: any) => time(r?.timestamp);

interface SubInfo {
  agentId: string;
  toolCallId?: string;
  title?: string;
  model?: string;
  createdAt?: number;
  updatedAt?: number;
}

/** Subagents of one log, read line by line without parsing lines that can't concern them. */
async function scanSubagents(file: string): Promise<SubInfo[]> {
  const subs = new Map<string, SubInfo>();
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"agentId"')) continue;
      const r = parseJson(line);
      const id = str(r?.agentId);
      if (!id) continue;
      let s = subs.get(id);
      if (r.type === "subagent.started") {
        s = { ...s, agentId: id, toolCallId: str(r.data?.toolCallId), title: str(r.data?.agentDescription) ?? str(r.data?.agentDisplayName) ?? str(r.data?.agentName), model: str(r.data?.model), createdAt: s?.createdAt ?? stamp(r) };
        subs.set(id, s);
      } else if (s) {
        if (r.type === "user.message" && !s.title) s.title = str(r.data?.content);
        if (r.type === "session.model_change" && str(r.data?.newModel)) s.model = r.data.newModel;
      }
      if (s) s.updatedAt = stamp(r) ?? s.updatedAt;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return [...subs.values()];
}

export const copilotHistory: HistoryReader = {
  async files(root) {
    const out = [];
    for (const d of await listDir(root)) {
      if (!d.isDirectory() || d.name.startsWith(".")) continue;
      const dir = path.join(root, d.name);
      out.push({ path: path.join(dir, "events.jsonl"), sidecars: [path.join(dir, "workspace.yaml")] });
    }
    return out;
  },

  async summarize(file, agentId) {
    return (await this.summarizeAll!(file, agentId))[0] ?? null;
  },

  async summarizeAll({ path: file }, agentId): Promise<HistoryEntry[]> {
    const stat = await fsp.stat(file);
    const dir = path.dirname(file);
    const ws = await readWorkspace(dir);
    const head = (await readHeadLines(file, HEAD)).map(parseJson).filter(isObj);
    const tail = (await readTailLines(file, stat.size, 32 * 1024)).map(parseJson).filter(isObj);
    const start = head.find((r) => r.type === "session.start")?.data ?? {};
    const native = str(ws.id) ?? str(start.sessionId) ?? path.basename(dir);
    const top = head.filter((r) => !r.agentId);
    const prompted = top.some((r) => r.type === "system.message" && typeof r.data?.content === "string" && r.data.content.includes("non-interactive mode"));
    const client = str(ws.client_name);
    const lastTime = (rs: any[]) => [...rs].reverse().map(stamp).find(Boolean);
    const lastModel = (rs: any[]) =>
      [...rs].reverse().map((r) => (r.agentId ? undefined : str(r.data?.newModel) ?? str(r.data?.selectedModel) ?? (r.type === "assistant.message" ? str(r.data?.model) : undefined))).find(Boolean);
    const name = ws.user_named === "true" ? str(ws.name) : undefined;
    const entry: HistoryEntry = {
      id: `h:${agentId}:${native}`,
      agentId,
      nativeId: native,
      title: cleanTitle(name || top.map(userPrompt).find(Boolean) || str(ws.name) || str(ws.summary) || "") || "Untitled",
      cwd: str(ws.cwd) ?? str(start.context?.cwd) ?? "",
      origin: copilotOrigin(client, prompted),
      originDetail: ["copilot", client, str(start.copilotVersion)].filter(Boolean).join(" "),
      kind: "top",
      createdAt: time(ws.created_at) ?? time(start.startTime) ?? stamp(head[0]) ?? stat.birthtimeMs,
      updatedAt: lastTime(tail) ?? (stat.size <= HEAD ? lastTime(head) : undefined) ?? time(ws.updated_at) ?? stat.mtimeMs,
      model: lastModel(tail) ?? lastModel(head),
      path: file,
    };
    const subs = stat.size <= SUBAGENT_SCAN_MAX ? await scanSubagents(file) : [];
    return [
      entry,
      ...subs.map((s): HistoryEntry => ({
        id: `h:${agentId}:${native}:${s.agentId}`,
        agentId,
        nativeId: s.agentId,
        title: cleanTitle(s.title ?? "") || "Subagent",
        cwd: entry.cwd,
        origin: entry.origin,
        originDetail: entry.originDetail,
        kind: "subagent",
        parentId: entry.id,
        createdAt: s.createdAt ?? entry.createdAt,
        updatedAt: s.updatedAt ?? s.createdAt ?? entry.updatedAt,
        model: s.model,
        path: file,
      })),
    ];
  },

  async load(entry) {
    const text = await fsp.readFile(entry.path, "utf8");
    const records: any[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      const r = parseJson(line);
      if (isObj(r)) records.push(r);
    }
    const sub = entry.kind === "subagent" ? entry.nativeId : undefined;
    const session = entry.kind === "subagent" ? entry.parentId?.split(":").slice(2).join(":") : entry.nativeId;
    return copilotItems(records, sub, entry.agentId, session);
  },
};

function describe(name: string, input: unknown): { title: string; kind: string } {
  try {
    if (name === "create") return describeTool("write", input);
    return describeTool(name, input);
  } catch {
    return { title: name, kind: "other" };
  }
}

function resultText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  if (!isObj(result)) return undefined;
  if (typeof result.content === "string") return result.content.replace(/\n?<shellId: [^>]*>\s*$/, "");
  if (typeof result.message === "string") return result.message;
  return undefined;
}

/**
 * Transcript items from Copilot's events.jsonl. `agent` selects one subagent's events; without it the
 * main agent's. A task call that started a subagent links to that subagent's history session.
 */
export function copilotItems(records: any[], agent?: string, agentId = "copilot", session?: string): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, number>();
  const children = new Map<string, string>();
  for (const r of records) if (r.type === "subagent.started" && str(r.agentId) && str(r.data?.toolCallId)) children.set(r.data.toolCallId, r.agentId);
  const upsert = (id: string, patch: Partial<Extract<TranscriptItem, { type: "tool" }>>, at?: number) => {
    const idx = tools.get(id);
    const prev = idx === undefined ? undefined : (items[idx] as Extract<TranscriptItem, { type: "tool" }>);
    const name = patch.name ?? prev?.name ?? "tool";
    const input = patch.input ?? prev?.input;
    const described = describe(name, input ?? {});
    const child = children.get(id);
    const item: Extract<TranscriptItem, { type: "tool" }> = {
      type: "tool",
      id,
      name,
      title: patch.title ?? prev?.title ?? described.title,
      kind: child ? "agent" : (prev?.kind ?? described.kind),
      input,
      output: patch.output ?? prev?.output,
      status: patch.status ?? prev?.status ?? "running",
      diff: prev?.diff,
      childSessionId: child && session ? `h:${agentId}:${session}:${child}` : undefined,
      at: prev?.at ?? at,
    };
    if (idx === undefined) {
      tools.set(id, items.length);
      items.push(item);
    } else items[idx] = item;
  };
  records.forEach((r, line) => {
    if ((str(r.agentId) ?? undefined) !== agent) return;
    const d = isObj(r.data) ? r.data : {};
    const at = stamp(r);
    switch (r.type) {
      case "user.message": {
        const text = str(d.content);
        if (text) items.push({ type: "user", id: str(d.messageId) ?? `user:${line + 1}`, text, at });
        return;
      }
      case "assistant.message": {
        const thinking = str(d.reasoningText);
        if (thinking) items.push({ type: "thinking", id: `thinking:${line + 1}`, text: thinking, at });
        const text = str(d.content)?.trim();
        if (text) items.push({ type: "assistant", id: str(d.messageId) ?? `assistant:${line + 1}`, text, at });
        for (const t of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
          if (!isObj(t) || !str(t.toolCallId)) continue;
          upsert(t.toolCallId, { name: str(t.name), input: t.arguments, title: undefined }, at);
        }
        return;
      }
      case "tool.execution_start":
        if (str(d.toolCallId)) upsert(d.toolCallId, { name: str(d.toolName), input: d.arguments }, at);
        return;
      case "tool.execution_complete": {
        if (!str(d.toolCallId)) return;
        const out = resultText(d.result) ?? resultText(d.error) ?? (typeof d.error === "string" ? d.error : undefined);
        upsert(d.toolCallId, { output: out, status: d.success === false ? "error" : "done" }, at);
        return;
      }
      case "session.compaction_complete":
        if (d.success !== false) addCompaction(items, { id: `compact:${line + 1}`, text: CODEX_COMPACTED, at, summary: str(d.summaryContent) });
        return;
      case "session.error":
      case "session.warning": {
        const text = str(d.message) ?? str(d.error);
        if (text) items.push({ type: "notice", id: `notice:${line + 1}`, level: r.type === "session.error" ? "error" : "warning", text, at });
        return;
      }
    }
  });
  // A log that ended mid-tool shows the call as stopped, never spinning.
  for (const it of items) if (it.type === "tool" && (it.status === "pending" || it.status === "running")) it.status = "error";
  return items;
}
