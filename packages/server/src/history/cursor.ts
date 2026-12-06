import fsp from "node:fs/promises";
import path from "node:path";

import type { TranscriptItem } from "@somnio/protocol";

import { describeTool, toolOutputText } from "../toolinfo.js";
import { cleanTitle, listDir, parseJson, readHeadLines, type HistoryEntry, type HistoryFile, type HistoryReader } from "./common.js";
import { withDb } from "./sqlite.js";

/**
 * Cursor (the editor's agent and cursor-agent alike) writes each conversation's transcript to
 * <CURSOR_DATA_DIR or ~/.cursor>/projects/<workspace slug>/agent-transcripts/<id>/<id>.jsonl, with
 * subagents beside it in <id>/subagents/<child>.jsonl (older builds: agent-transcripts/<id>.jsonl).
 * Lines are {role, message: {content: [text | tool_use]}}, plus turn_ended and metadata records; they
 * carry no timestamps. cursor-agent also keeps <config dir>/chats/<md5(cwd)>/<id>/store.db, whose
 * meta row names the chat, its model and its creation time.
 */

const HEAD = 64 * 1024;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Cursor's workspace slug: every run of characters other than letters and digits becomes one "-". */
export const cursorSlug = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");

const slugCwds = new Map<string, Promise<string | undefined>>();

/**
 * The folder a workspace slug was made from, found by walking the disk along the slug (the slug drops
 * separators, so the walk tries each entry whose own slug starts the rest). Cached per slug.
 */
export function resolveSlug(slug: string): Promise<string | undefined> {
  let hit = slugCwds.get(slug);
  if (!hit) {
    hit = walkSlug(slug).catch(() => undefined);
    slugCwds.set(slug, hit);
  }
  return hit;
}

async function walkSlug(slug: string): Promise<string | undefined> {
  const drive = /^([A-Za-z])-(.*)$/.exec(slug);
  const starts = process.platform === "win32" ? (drive ? [{ dir: `${drive[1]!.toUpperCase()}:\\`, rest: drive[2]! }] : []) : [{ dir: "/", rest: slug }];
  let budget = 400;
  const visit = async (dir: string, rest: string, depth: number): Promise<string | undefined> => {
    if (!rest) return dir;
    if (depth > 24 || --budget < 0) return undefined;
    for (const e of await listDir(dir)) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const s = cursorSlug(e.name);
      if (!s) continue;
      if (rest === s) return path.join(dir, e.name);
      if (rest.startsWith(`${s}-`)) {
        const found = await visit(path.join(dir, e.name), rest.slice(s.length + 1), depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };
  for (const s of starts) {
    const found = await visit(s.dir, s.rest, 0);
    if (found) return found;
  }
  return undefined;
}

/** cursor-agent's chat stores by chat id (directory reads only). */
async function chatStores(chatsDir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const h of await listDir(chatsDir)) {
    if (!h.isDirectory()) continue;
    for (const c of await listDir(path.join(chatsDir, h.name))) if (c.isDirectory()) out.set(c.name, path.join(chatsDir, h.name, c.name, "store.db"));
  }
  return out;
}

/** The store's metadata (meta key "0": hex-encoded JSON). */
async function chatMeta(store: string): Promise<Record<string, any>> {
  try {
    await fsp.stat(store);
    return await withDb(store, (db) => {
      const row = db.prepare("SELECT value FROM meta WHERE key = '0'").get();
      const hex = typeof row?.value === "string" ? row.value : "";
      const text = /^[0-9a-f]+$/i.test(hex) ? Buffer.from(hex, "hex").toString("utf8") : hex;
      const v = parseJson(text);
      return isObj(v) ? v : {};
    });
  } catch {
    return {};
  }
}

/** User text without Cursor's wrapper tags. */
function userText(text: string): string {
  return text.replace(/<\/?user_query>/g, "").trim();
}

function lineText(r: any): string {
  const content = r?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text)
    .join("\n");
}

export const cursorHistory: HistoryReader = {
  async files(root) {
    const out: HistoryFile[] = [];
    const stores = await chatStores(path.join(path.dirname(root), "chats"));
    const side = (id: string) => (stores.has(id) ? [stores.get(id)!] : undefined);
    for (const proj of await listDir(root)) {
      if (!proj.isDirectory()) continue;
      const dir = path.join(root, proj.name, "agent-transcripts");
      for (const e of await listDir(dir)) {
        if (e.isFile() && e.name.endsWith(".jsonl")) {
          const id = e.name.slice(0, -6);
          out.push({ path: path.join(dir, e.name), sidecars: side(id) });
        } else if (e.isDirectory()) {
          const main = path.join(dir, e.name, `${e.name}.jsonl`);
          if (await fsp.stat(main).then((s) => s.isFile(), () => false)) out.push({ path: main, sidecars: side(e.name) });
          for (const c of await listDir(path.join(dir, e.name, "subagents"))) {
            if (c.isFile() && c.name.endsWith(".jsonl")) out.push({ path: path.join(dir, e.name, "subagents", c.name), parentNative: e.name });
          }
        }
      }
    }
    return out;
  },

  async summarize({ path: file, parentNative, sidecars }, agentId): Promise<HistoryEntry | null> {
    const stat = await fsp.stat(file);
    const native = path.basename(file, ".jsonl");
    // .../projects/<slug>/agent-transcripts/[<id>/[subagents/]]<file>
    const rel = file.split(/[\\/]/);
    const at = rel.lastIndexOf("agent-transcripts");
    const slug = at > 0 ? rel[at - 1]! : "";
    const head = (await readHeadLines(file, HEAD)).map(parseJson).filter(isObj);
    const overview = str(head.find((r) => r.type === "metadata")?.metadata?.overview);
    const prompt = head.filter((r) => r.role === "user").map((r) => userText(lineText(r))).find(Boolean);
    const store = sidecars?.find((p) => path.basename(p) === "store.db");
    const meta = store ? await chatMeta(store) : {};
    const sub = !!parentNative;
    const created = typeof meta.createdAt === "number" && meta.createdAt > 0 ? meta.createdAt : undefined;
    return {
      id: sub ? `h:${agentId}:${parentNative}:${native}` : `h:${agentId}:${native}`,
      agentId,
      nativeId: native,
      title: cleanTitle(str(meta.name) || overview || prompt || "") || "Untitled",
      cwd: (await resolveSlug(slug)) ?? "",
      // Chats with a cursor-agent store came from the CLI; the rest from the editor's agent.
      origin: store ? "cli" : "ide",
      originDetail: store ? "cursor-agent" : "cursor",
      kind: sub ? "subagent" : "top",
      parentId: sub ? `h:${agentId}:${parentNative}` : undefined,
      createdAt: created ?? stat.birthtimeMs ?? stat.mtimeMs,
      updatedAt: stat.mtimeMs,
      model: str(meta.lastUsedModel) ?? str(meta.model),
      path: file,
    };
  },

  async load(entry) {
    const text = await fsp.readFile(entry.path, "utf8");
    const records: any[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      const r = parseJson(line);
      if (isObj(r)) records.push(r);
    }
    // Subagents of this conversation, for linking its task calls.
    const sdir = path.join(path.dirname(entry.path), "subagents");
    const found: { id: string; born: number }[] = [];
    if (entry.kind === "top")
      for (const c of await listDir(sdir)) {
        if (!c.isFile() || !c.name.endsWith(".jsonl")) continue;
        const st = await fsp.stat(path.join(sdir, c.name)).catch(() => null);
        found.push({ id: c.name.slice(0, -6), born: st ? st.birthtimeMs || st.mtimeMs : 0 });
      }
    const children = found.sort((a, b) => a.born - b.born).map((c) => c.id);
    return cursorItems(records, entry.kind === "top" ? `h:${entry.agentId}:${entry.nativeId}` : undefined, children);
  },
};

function describe(name: string, input: unknown): { title: string; kind: string } {
  const n = name.toLowerCase();
  try {
    if (n === "shell" || n === "run_terminal_cmd") return describeTool("bash", input);
    if (n === "strreplace" || n === "search_replace") return describeTool("edit", input);
    if (n === "readfile") return describeTool("read", input);
    if (n === "writefile") return describeTool("write", input);
    return describeTool(name, input);
  } catch {
    return { title: name, kind: "other" };
  }
}

/**
 * Transcript items from Cursor's agent transcript. Tool calls carry no results or ids there: they
 * show as finished calls. `parent` and `children` (oldest first) link task calls to subagent
 * sessions in order, only when there are exactly as many of each: a guess is never shown as a link.
 */
export function cursorItems(records: any[], parent?: string, children: string[] = []): TranscriptItem[] {
  const isTask = (b: any) => b?.type === "tool_use" && (describe(str(b.name) ?? "", b.input).kind === "agent" || /^(task|subagent|spawn_?agent)$/i.test(str(b.name) ?? ""));
  const taskCount = records.reduce((n, r) => n + (r.role === "assistant" && Array.isArray(r.message?.content) ? r.message.content.filter(isTask).length : 0), 0);
  const link = !!parent && taskCount > 0 && taskCount === children.length;
  const items: TranscriptItem[] = [];
  const tools = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  let child = 0;
  records.forEach((r, line) => {
    if (r.type === "turn_ended") {
      if (r.status === "error" || (r.status === "aborted" && str(r.error))) items.push({ type: "notice", id: `notice:${line + 1}`, level: r.status === "error" ? "error" : "warning", text: str(r.error) ?? "Turn ended with an error", at: undefined });
      return;
    }
    if (r.role !== "user" && r.role !== "assistant") return;
    const content = r.message?.content;
    const blocks: any[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    let texts: string[] = [];
    const flush = () => {
      const text = (r.role === "user" ? userText(texts.join("\n")) : texts.join("\n")).trim();
      texts = [];
      if (text) items.push({ type: r.role, id: `${r.role}:${line + 1}:${items.length}`, text });
    };
    blocks.forEach((b, i) => {
      if (!isObj(b)) return;
      if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
      else if (b.type === "tool_use") {
        flush();
        const name = str(b.name) ?? "tool";
        const d = describe(name, b.input);
        const agent = r.role === "assistant" && isTask(b);
        const childId = agent && link && children[child] ? `${parent}:${children[child++]}` : undefined;
        const tool: Extract<TranscriptItem, { type: "tool" }> = { type: "tool", id: str(b.id) ?? `tool:${line + 1}:${i}`, name, title: d.title, kind: agent ? "agent" : d.kind, input: b.input, status: "done", childSessionId: childId };
        tools.set(tool.id, tool);
        items.push(tool);
      } else if (b.type === "tool_result" && str(b.tool_use_id)) {
        const tool = tools.get(b.tool_use_id);
        if (tool) {
          tool.output = toolOutputText(b.content);
          if (b.is_error === true) tool.status = "error";
        }
      }
    });
    flush();
  });
  return items;
}
