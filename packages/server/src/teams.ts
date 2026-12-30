import fs from "node:fs";
import path from "node:path";

import { SESSION_LINK_FORM, TEAM_PROMPT_IDS, teamPrOwned, teamPrTargets, type GitPullRequest, type SessionSummary, type TeamAgentModel, type TeamArea, type TeamConfig, type TeamFile, type TeamPatch, type TeamPromptId, type TeamPrTarget, type TeamView } from "@somnio/protocol";

import type { McpTool } from "./mcp.js";
import { fillTeamPrompt, TEAM_PROMPT_DEFAULTS, type TeamPromptVars } from "./team-prompts.js";

/**
 * Team mode: Somnio's take on a Claude project. A Team is one top-level session (the lead) plus the
 * sessions nested under it (threads) and their subagents. It keeps standing context every member
 * starts with: instructions, added context, thread defaults, environment, and two shared folders,
 * memory (notes kept across threads, MEMORY.md as the index) and outputs (files for the person).
 *
 * On disk: <dataDir>/teams/<lead id>/team.json, memory/, outputs/.
 */

export const MAX_INSTRUCTIONS = 64 * 1024;
const MAX_FILE = 1024 * 1024;
const MAX_READ = 256 * 1024;
const MAX_LIST = 500;
const ID = /^s_[A-Za-z0-9]{1,40}$/;
export const INDEX_FILE = "MEMORY.md";

const str = (v: unknown, max = 400): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function strList(v: unknown, max = 50): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => str(x, 1000)).filter((x): x is string => !!x))].slice(0, max);
}

/** A Team's own prompts: known ids with text, each at most MAX_INSTRUCTIONS long. */
function promptMap(v: unknown): Partial<Record<TeamPromptId, string>> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Partial<Record<TeamPromptId, string>> = {};
  for (const id of TEAM_PROMPT_IDS) {
    const t = (v as Record<string, unknown>)[id];
    if (typeof t === "string" && t.trim()) out[id] = t.replace(/\r\n/g, "\n").slice(0, MAX_INSTRUCTIONS);
  }
  return Object.keys(out).length ? out : undefined;
}

function envMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof val === "string") out[k] = val;
  }
  return out;
}

const AGENT_ID = /^[\w.-]{1,120}$/;

/** Per-agent models: agent ids with a model or an effort; empty entries dropped. */
export function cleanModels(v: unknown): Record<string, TeamAgentModel> {
  const out: Record<string, TeamAgentModel> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!AGENT_ID.test(k) || !raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const e: TeamAgentModel = {};
    const model = str(r.model);
    const effort = str(r.effort, 60);
    if (model) e.model = model;
    if (effort) e.effort = effort;
    if (e.model || e.effort) out[k] = e;
  }
  return out;
}

/** The Team's per-agent models as one line for briefs ("claude: model opus; codex: model gpt-5, effort high"). */
export function modelsLine(models: Record<string, TeamAgentModel>, name: (agentId: string) => string = (id) => id): string {
  return Object.entries(models)
    .map(([id, m]) => `${name(id)}: ${[m.model && `model ${m.model}`, m.effort && `effort ${m.effort}`].filter(Boolean).join(", ")}`)
    .join("; ");
}

/** An absolute folder (a workspace checkout's team/), else nothing: Team memory stays in Somnio's data folder. */
function memoryFolder(v: unknown): string | undefined {
  const dir = str(v, 1000);
  return dir && path.isAbsolute(dir) && !dir.includes("\0") ? path.normalize(dir) : undefined;
}

/** A config with unknown or malformed fields dropped. */
export function cleanConfig(raw: unknown, id: string, now = Date.now()): TeamConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const t = (r.threads && typeof r.threads === "object" ? r.threads : {}) as Record<string, unknown>;
  const threads: TeamConfig["threads"] = { agentId: str(t.agentId, 120), model: str(t.model), effort: str(t.effort, 60), mode: str(t.mode, 60), cloud: t.cloud === true || undefined };
  for (const k of Object.keys(threads) as (keyof typeof threads)[]) if (threads[k] === undefined) delete threads[k];
  const prompts = promptMap(r.prompts);
  const models = cleanModels(r.models);
  return {
    id,
    // Empty: the Team goes by its lead's title (which helper titles keep short).
    name: str(r.name, 200) ?? "",
    instructions: typeof r.instructions === "string" ? r.instructions.slice(0, MAX_INSTRUCTIONS) : "",
    context: strList(r.context),
    threads,
    ...(Object.keys(models).length ? { models } : {}),
    env: envMap(r.env),
    repos: strList(r.repos).filter((x) => /^[\w.-]+\/[\w.-]+$/.test(x)),
    cloudEnv: str(r.cloudEnv, 200),
    memoryDir: memoryFolder(r.memoryDir),
    ...(prompts ? { prompts } : {}),
    createdAt: typeof r.createdAt === "number" ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : now,
  };
}

/**
 * A path inside an area's folder, or an error. Relative, "/" or "\\" separated, no "..", no
 * absolute or drive paths; the result never leaves the folder (checked after resolving links).
 */
export function areaPath(root: string, rel: string): string {
  const clean = String(rel ?? "").trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!clean || clean.length > 300 || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.split("/").some((p) => p === ".." || p === "." || p === "") || clean.includes("\0")) {
    throw new Error(`Invalid file name ${JSON.stringify(rel)}`);
  }
  const full = path.resolve(root, clean);
  const base = path.resolve(root);
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error(`Invalid file name ${JSON.stringify(rel)}`);
  // A link inside the folder must not lead out of it: the nearest folder that exists is resolved.
  let dir = path.dirname(full);
  let real: string | undefined;
  for (let i = 0; i < 64 && !real; i++) {
    try {
      real = fs.realpathSync(dir);
    } catch {
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  let realBase: string;
  try {
    realBase = fs.realpathSync(base);
  } catch {
    realBase = base;
  }
  if (!real || (real !== realBase && !real.startsWith(realBase + path.sep))) throw new Error(`Invalid file name ${JSON.stringify(rel)}`);
  // The file itself may not be a link: a link (dangling or not) could lead writes out of the folder.
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(full);
  } catch {
    /* a new file */
  }
  if (st?.isSymbolicLink()) throw new Error(`Invalid file name ${JSON.stringify(rel)}`);
  return full;
}

function listFiles(root: string): TeamFile[] {
  const out: TeamFile[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 6 || out.length >= MAX_LIST) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_LIST) return;
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, rel, depth + 1);
      else if (e.isFile()) {
        try {
          const st = fs.statSync(full);
          out.push({ path: rel, size: st.size, mtime: st.mtimeMs });
        } catch {
          /* gone meanwhile */
        }
      }
    }
  };
  walk(root, "", 0);
  return out.sort((a, b) => (a.path === INDEX_FILE ? -1 : b.path === INDEX_FILE ? 1 : a.path.localeCompare(b.path)));
}

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** File names match in any case only where the file system ignores case (Windows, macOS). */
const CASE = process.platform === "win32" || process.platform === "darwin" ? "i" : "";

/** Whether the index names this memory file (as its own word). */
export function indexNames(index: string, rel: string): boolean {
  return new RegExp(`(^|[^\\w./-])${escapeRe(rel)}(?![\\w/-])`, `m${CASE}`).test(index);
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export class TeamStore {
  readonly root: string;
  private cache = new Map<string, TeamConfig>();

  constructor(dataDir: string, private readonly onChange: (id: string) => void = () => undefined) {
    this.root = path.join(dataDir, "teams");
  }

  private dir(id: string): string {
    if (!ID.test(id)) throw new Error(`Invalid team ${id}`);
    return path.join(this.root, id);
  }

  /** Memory lives in the Team's own memoryDir when it has one (a workspace checkout's team/), else beside team.json. */
  dirs(id: string): Record<TeamArea, string> {
    const d = this.dir(id);
    const own = this.has(id) ? this.get(id).memoryDir : undefined;
    return { memory: own ?? path.join(d, "memory"), outputs: path.join(d, "outputs") };
  }

  /**
   * Refuse an edit made from a folder the Team's area has since left (a migration moved its memory):
   * the file there is another one, and the draft would overwrite it. No dir: no check.
   */
  sameDir(id: string, area: TeamArea, dir: string | undefined): void {
    if (dir === undefined) return;
    const now = this.dirs(id)[checkArea(area)];
    if (path.resolve(dir) !== path.resolve(now)) throw Object.assign(new Error(`Team ${area} moved to ${now}: open the file again`), { bare: true });
  }

  /** The folder Team memory lives in when the Team keeps none of its own. */
  defaultMemoryDir(id: string): string {
    return path.join(this.dir(id), "memory");
  }

  has(id: string): boolean {
    return ID.test(id) && fs.existsSync(path.join(this.dir(id), "team.json"));
  }

  /** Make a Team's files for a new lead session. */
  create(id: string, name = ""): TeamConfig {
    const now = Date.now();
    const config = cleanConfig({ name }, id, now);
    const dirs = this.dirs(id);
    fs.mkdirSync(dirs.memory, { recursive: true });
    fs.mkdirSync(dirs.outputs, { recursive: true });
    const index = path.join(dirs.memory, INDEX_FILE);
    if (!fs.existsSync(index)) writeAtomic(index, `# ${config.name || "Team memory"}\n`);
    this.save(config);
    return config;
  }

  /** The Team's config; a lead whose files went missing gets fresh ones. */
  get(id: string): TeamConfig {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const file = path.join(this.dir(id), "team.json");
    let config: TeamConfig;
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      // Never made (or its folder went): a fresh Team.
      return this.create(id);
    }
    try {
      config = cleanConfig(JSON.parse(text), id);
    } catch {
      // Unreadable: kept aside, so nothing the person wrote is lost, and the Team starts over.
      try {
        fs.renameSync(file, `${file}.broken-${Date.now()}`);
      } catch {
        /* left as it is */
      }
      return this.create(id);
    }
    this.cache.set(id, config);
    return config;
  }

  private save(config: TeamConfig): void {
    writeAtomic(path.join(this.dir(config.id), "team.json"), `${JSON.stringify(config, null, 2)}\n`);
    this.cache.set(config.id, config);
    this.onChange(config.id);
  }

  update(id: string, patch: TeamPatch): TeamConfig {
    const cur = this.get(id);
    // Prompts merge one by one, so edits of different prompts (two windows, the lead) never undo each other.
    const prompts: Record<string, string | null | undefined> = { ...cur.prompts };
    for (const [k, v] of Object.entries(patch.prompts ?? {})) prompts[k] = v;
    const next = cleanConfig({ ...cur, ...patch, prompts, threads: patch.threads ? patch.threads : cur.threads, id, createdAt: cur.createdAt, updatedAt: Date.now() }, id);
    this.save(next);
    return next;
  }

  view(id: string): TeamView {
    const config = this.get(id);
    const dirs = this.dirs(id);
    return { config, dirs, memory: listFiles(dirs.memory), outputs: listFiles(dirs.outputs) };
  }

  read(id: string, area: TeamArea, rel: string): { text: string; truncated?: boolean; binary?: boolean } {
    this.get(id);
    const file = areaPath(this.dirs(id)[checkArea(area)], rel);
    let fd: number;
    try {
      fd = fs.openSync(file, "r");
    } catch {
      throw new Error(`No file ${rel}`);
    }
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, MAX_READ));
      fs.readSync(fd, buf, 0, buf.length, 0);
      if (buf.includes(0)) return { text: "", binary: true };
      return { text: buf.toString("utf8"), truncated: size > MAX_READ || undefined };
    } finally {
      fs.closeSync(fd);
    }
  }

  write(id: string, area: TeamArea, rel: string, text: string, append = false): string {
    this.get(id);
    if (typeof text !== "string") throw new Error("text must be a string");
    const root = this.dirs(id)[checkArea(area)];
    // A memory folder the Team names (a workspace's team/) may not be there yet: the first file makes it.
    fs.mkdirSync(root, { recursive: true });
    const file = areaPath(root, rel);
    let next = text;
    if (append) {
      try {
        const was = fs.readFileSync(file, "utf8");
        next = was ? `${was.replace(/\n*$/, "\n")}${text}` : text;
      } catch {
        /* new file */
      }
    }
    if (Buffer.byteLength(next) > MAX_FILE) throw new Error("Files are limited to 1 MB");
    const isNew = !fs.existsSync(file);
    writeAtomic(file, next);
    if (area === "memory" && isNew) this.indexAdd(id, path.relative(this.dirs(id).memory, file).split(path.sep).join("/"));
    this.onChange(id);
    return file;
  }

  /** A new memory file gets a line in the index, unless the index already names it. */
  private indexAdd(id: string, rel: string): void {
    if (rel.toLowerCase() === INDEX_FILE.toLowerCase()) return;
    const index = path.join(this.dirs(id).memory, INDEX_FILE);
    let was = "";
    try {
      was = fs.readFileSync(index, "utf8");
    } catch {
      /* made below */
    }
    if (indexNames(was, rel)) return;
    writeAtomic(index, `${was ? was.replace(/\n*$/, "\n") : ""}- ${rel}\n`);
  }

  /** A deleted memory file's own index lines ("- name" or "- name: …") go with it; other text naming it stays. */
  private indexDrop(id: string, rel: string): void {
    const index = path.join(this.dirs(id).memory, INDEX_FILE);
    let was: string;
    try {
      was = fs.readFileSync(index, "utf8");
    } catch {
      return;
    }
    // The name, then nothing, a colon, or a spaced dash: a sibling such as rules-old.md is another file.
    const own = new RegExp(`^\\s*[-*]\\s+(\\[)?\\x60?${escapeRe(rel)}\\x60?(\\]\\([^)]*\\))?(\\s*:.*|\\s+[-\u2013\u2014](\\s.*)?)?\\s*$`, CASE);
    const lines = was.split("\n");
    const kept = lines.filter((l) => !own.test(l));
    if (kept.length !== lines.length) writeAtomic(index, kept.join("\n"));
  }

  /** Memory files the index does not name, so readers learn they exist. */
  unindexed(id: string): string[] {
    const memory = listFiles(this.dirs(id).memory).map((f) => f.path).filter((p) => p !== INDEX_FILE);
    let index = "";
    try {
      index = fs.readFileSync(path.join(this.dirs(id).memory, INDEX_FILE), "utf8");
    } catch {
      /* none: every file is missing from it */
    }
    return memory.filter((p) => !indexNames(index, p));
  }

  remove(id: string, area: TeamArea, rel: string): void {
    this.get(id);
    const root = this.dirs(id)[checkArea(area)];
    const file = areaPath(root, rel);
    if (area === "memory" && path.relative(root, file).toLowerCase() === INDEX_FILE.toLowerCase()) throw new Error(`${INDEX_FILE} is the index and stays`);
    try {
      fs.unlinkSync(file);
    } catch {
      throw new Error(`No file ${rel}`);
    }
    if (area === "memory") this.indexDrop(id, path.relative(root, file).split(path.sep).join("/"));
    this.onChange(id);
  }

  /** The memory index, clipped (for briefs), followed by the memory files it does not name. */
  index(id: string, max = 8000): string {
    let t = "";
    try {
      t = fs.readFileSync(path.join(this.dirs(id).memory, INDEX_FILE), "utf8");
      if (t.length > max) t = `${t.slice(0, max)}\n…`;
    } catch {
      /* no index */
    }
    return t + unindexedNote(this.unindexed(id));
  }

  /** Forget a Team whose lead was deleted. */
  delete(id: string): void {
    this.cache.delete(id);
    if (!ID.test(id)) return;
    fs.rmSync(this.dir(id), { recursive: true, force: true });
    this.onChange(id);
  }
}

/** The line naming memory files the index misses ("" when it names them all). */
export function unindexedNote(files: string[]): string {
  return files.length ? `\n\nAlso in Team memory, not listed in ${INDEX_FILE}: ${files.join(", ")}` : "";
}

function checkArea(area: TeamArea): TeamArea {
  if (area !== "memory" && area !== "outputs") throw new Error(`Unknown area ${area}`);
  return area;
}

// ---------------------------------------------------------------------------
// The brief every member starts with
// ---------------------------------------------------------------------------

export interface BriefContext {
  config: TeamConfig;
  session: SessionSummary;
  dirs: Record<TeamArea, string>;
  index: string;
  /** The lead's title, the Team's name when it has none of its own. */
  leadTitle?: string;
  /** Passive Memory is on, so its tools answer. */
  passiveMemory?: boolean;
  /** How the CLI names a Somnio tool. */
  tool: (name: string) => string;
  /** An agent's display name, for the per-agent models line (its id when absent). */
  agentName?: (agentId: string) => string;
  /** The Team prompt templates Harness keeps (TeamPromptStore.texts); the defaults when absent. The Team's own (config.prompts) win. */
  prompts?: Record<TeamPromptId, string>;
}

/**
 * What a member of a Team is told with the first prompt of each process: who it is in the Team,
 * the person's standing instructions, the context they added, where memory and output files live.
 * A lead only routes and merges: every piece of work goes to a thread, which owns it until it is
 * reviewed, green and ready to merge.
 * A cloud session runs on the vendor's machines, out of reach of these folders: it reaches Somnio's
 * session, Team memory and output tools through <somnio-request> blocks in its replies (see inbox.ts),
 * which the brief spells out for every vendor.
 * The texts are templates the person can edit in Harness (team-prompts.ts).
 */
export function teamBrief(b: BriefContext): string {
  const { config, session: s } = b;
  // The Team's own prompts win over the ones Harness keeps for every Team.
  const t = { ...(b.prompts ?? TEAM_PROMPT_DEFAULTS), ...config.prompts };
  const cloud = !!s.cloud;
  const d = config.threads;
  const vars: TeamPromptVars = {
    values: {
      name: config.name || b.leadTitle || "Team",
      lead: s.nestedUnder ?? config.id,
      defaults: [d.agentId && `agent ${d.agentId}`, d.model && `model ${d.model}`, d.effort && `effort ${d.effort}`, d.mode && `permission mode ${d.mode}`, d.cloud && "on the vendor's cloud"].filter(Boolean).join(", "),
      index: INDEX_FILE,
      memoryDir: b.dirs.memory,
      outputsDir: b.dirs.outputs,
      context: config.context.map((c) => `- ${c}`).join("\n"),
      instructions: config.instructions.trim(),
      memoryIndex: b.index.trim(),
      sessionLink: SESSION_LINK_FORM,
      models: modelsLine(config.models ?? {}, b.agentName),
    },
    flags: { cloud, local: !cloud, passiveMemory: !!b.passiveMemory },
    // In a request block a tool goes by its plain name.
    tool: cloud ? (n: string) => n : b.tool,
  };
  vars.values.relay = cloud ? fillTeamPrompt(t.relay, vars) : "";
  const own = fillTeamPrompt(s.id === config.id ? t.lead : t.thread, vars);
  const shared = fillTeamPrompt(t.shared, vars);
  return `<somnio-team>\n${[own, shared].filter(Boolean).join("\n\n")}\n</somnio-team>`;
}

// ---------------------------------------------------------------------------
// Tools: offered to members of a Team only
// ---------------------------------------------------------------------------

export const TEAM_TOOLS: McpTool[] = [
  {
    name: "team_info",
    description: "This Team's instructions, thread defaults, context, memory and output files, and its threads with their state; each session has a ready-made Markdown `link` to paste into replies.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "team_memory_read",
    description: "Read a Team memory file (default MEMORY.md, the index, followed by any files it does not list). A path that doesn't exist lists the files.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "File name inside Team memory, e.g. MEMORY.md or decisions.md" } } },
  },
  {
    name: "team_memory_write",
    description: "Write (or append to) a Team memory file every thread of this Team reads. Keep one file per subject; a new file gets a line in MEMORY.md, the index, which you can then describe.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" }, append: { type: "boolean", description: "Add to the end instead of replacing" } },
      required: ["path", "content"],
    },
  },
  {
    name: "team_memory_delete",
    description: "Delete a Team memory file that is wrong or obsolete; its own line in MEMORY.md goes with it (MEMORY.md stays).",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "team_output_write",
    description: "Save a file for the person in the Team's output folder (shown in the Team pane). Returns its absolute path.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  },
  {
    name: "team_update",
    description: "Lead only: change the Team's standing instructions, name, thread defaults or per-agent models when the person asks to. Thread defaults are what new threads start with; an empty string clears one. Mode \"auto\" means each CLI's own auto-approve mode where it has one.",
    inputSchema: {
      type: "object",
      properties: {
        instructions: { type: "string" },
        name: { type: "string" },
        agent: { type: "string", description: "Default agent for new threads" },
        model: { type: "string" },
        effort: { type: "string" },
        mode: { type: "string", description: "Default permission mode, e.g. auto" },
        cloud: { type: "boolean", description: "Start threads on the vendor's cloud" },
        models: {
          type: "object",
          description: "Per agent id: the model and effort its sessions in this Team start with when none is named, e.g. {\"claude\": {\"model\": \"opus\"}}. Merged into the current ones; an empty string clears a field, null clears the agent.",
          additionalProperties: { type: ["object", "null"], properties: { model: { type: "string" }, effort: { type: "string" } } },
        },
      },
    },
  },
  {
    name: "team_resolve_thread",
    description: "Lead only: mark a thread resolved once nothing is left to do in it (or reopen it with resolved false).",
    inputSchema: { type: "object", properties: { session_id: { type: "string" }, resolved: { type: "boolean" } }, required: ["session_id"] },
  },
];

/** How long a looked-up pull request is reused: open ones change, merged and closed ones don't, and a failed lookup isn't hammered. */
const PR_TTL = { open: 45_000, settled: 10 * 60_000, none: 60_000, failed: 5 * 60_000 };
/** Most threads looked up per call (newest first) and at once. */
const PR_MAX = 40;
const PR_PARALLEL = 4;

export type PrLookup = (target: TeamPrTarget) => Promise<{ pr: GitPullRequest | null } | null>;

/**
 * The pull requests of Teams' threads: looked up per branch or checkout (see teamPrTargets),
 * bounded, cached and shared between threads and callers.
 */
export class ThreadPrs {
  private cache = new Map<string, { pr: GitPullRequest | null; until: number }>();
  private pending = new Map<string, Promise<void>>();

  constructor(
    private lookup: PrLookup,
    private now: () => number = Date.now,
    /** Whether two folders are in one checkout (the server compares checkout roots). */
    private sameCheckout?: (a: string, b: string) => boolean,
  ) {}

  private key(t: TeamPrTarget): string {
    return "cwd" in t ? `cwd:${t.cwd}` : `gh:${t.repo}#${t.branch}`;
  }

  private refresh(t: TeamPrTarget): Promise<void> {
    const key = this.key(t);
    let p = this.pending.get(key);
    if (!p) {
      p = this.lookup(t)
        .catch(() => null)
        .then((r) => {
          const pr = r?.pr ?? null;
          const ttl = !r ? PR_TTL.failed : !pr ? PR_TTL.none : pr.state === "open" ? PR_TTL.open : PR_TTL.settled;
          this.cache.set(key, { pr, until: this.now() + ttl });
          this.pending.delete(key);
        });
      this.pending.set(key, p);
    }
    return p;
  }

  /** What is already known, without looking anything up. */
  peek(threads: SessionSummary[], others: SessionSummary[] = []): Record<string, GitPullRequest> {
    const out: Record<string, GitPullRequest> = {};
    for (const [id, t] of Object.entries(teamPrTargets(threads, others, this.sameCheckout))) {
      const pr = this.cache.get(this.key(t))?.pr;
      // A checkout answers for whatever branch it is on: only the thread's own pull request counts.
      if (pr && teamPrOwned(t, pr)) out[id] = pr;
    }
    return out;
  }

  /** The threads' pull requests, looking up the ones not known or gone stale. */
  async get(threads: SessionSummary[], others: SessionSummary[] = []): Promise<Record<string, GitPullRequest>> {
    const targets = teamPrTargets(threads, others, this.sameCheckout);
    const newest = [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
    const due = new Map<string, TeamPrTarget>();
    for (const s of newest) {
      const t = targets[s.id];
      if (!t || due.size >= PR_MAX) continue;
      const hit = this.cache.get(this.key(t));
      if (!hit || hit.until <= this.now()) due.set(this.key(t), t);
    }
    const queue = [...due.values()];
    await Promise.all(
      Array.from({ length: Math.min(PR_PARALLEL, queue.length) }, async () => {
        for (let t = queue.shift(); t; t = queue.shift()) await this.refresh(t);
      }),
    );
    if (this.cache.size > 2000) this.cache.clear();
    return this.peek(threads, others);
  }
}
