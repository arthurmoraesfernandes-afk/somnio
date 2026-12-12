import fs from "node:fs";
import path from "node:path";

import { SESSION_LINK_FORM, teamPrOwned, teamPrTargets, type GitPullRequest, type SessionSummary, type TeamArea, type TeamConfig, type TeamFile, type TeamPatch, type TeamPrTarget, type TeamView } from "@somnio/protocol";

import type { McpTool } from "./mcp.js";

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

function envMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof val === "string") out[k] = val;
  }
  return out;
}

/** A config with unknown or malformed fields dropped. */
export function cleanConfig(raw: unknown, id: string, now = Date.now()): TeamConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const t = (r.threads && typeof r.threads === "object" ? r.threads : {}) as Record<string, unknown>;
  const threads: TeamConfig["threads"] = { agentId: str(t.agentId, 120), model: str(t.model), effort: str(t.effort, 60), mode: str(t.mode, 60), cloud: t.cloud === true || undefined };
  for (const k of Object.keys(threads) as (keyof typeof threads)[]) if (threads[k] === undefined) delete threads[k];
  return {
    id,
    // Empty: the Team goes by its lead's title (which helper titles keep short).
    name: str(r.name, 200) ?? "",
    instructions: typeof r.instructions === "string" ? r.instructions.slice(0, MAX_INSTRUCTIONS) : "",
    context: strList(r.context),
    threads,
    env: envMap(r.env),
    repos: strList(r.repos).filter((x) => /^[\w.-]+\/[\w.-]+$/.test(x)),
    cloudEnv: str(r.cloudEnv, 200),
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

  dirs(id: string): Record<TeamArea, string> {
    const d = this.dir(id);
    return { memory: path.join(d, "memory"), outputs: path.join(d, "outputs") };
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
    const next = cleanConfig({ ...cur, ...patch, threads: patch.threads ? patch.threads : cur.threads, id, createdAt: cur.createdAt, updatedAt: Date.now() }, id);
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
    const file = areaPath(this.dirs(id)[checkArea(area)], rel);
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
}

/**
 * What a member of a Team is told with the first prompt of each process: who it is in the Team,
 * the person's standing instructions, the context they added, where memory and output files live.
 * A lead only routes and merges: every piece of work goes to a thread, which owns it until it is
 * reviewed, green and ready to merge.
 * A cloud session runs on the vendor's machines, out of reach of these folders: it reaches Somnio's
 * session, Team memory and output tools through <somnio-request> blocks in its replies (see inbox.ts),
 * which the brief spells out for every vendor.
 */
export function teamBrief(b: BriefContext): string {
  const { config, session: s } = b;
  const name = config.name || b.leadTitle || "Team";
  const lead = s.id === config.id;
  const cloud = !!s.cloud;
  // In a request block a tool goes by its plain name.
  const tool = cloud ? (n: string) => n : b.tool;
  const relay =
    'This session runs on the vendor\'s cloud. Somnio\'s tools reach it through your replies: end a reply with one or more blocks <somnio-request>{"tool":"<tool>","arguments":{...}}</somnio-request> and end your turn. Somnio runs them on the person\'s computer and sends the results as your next message. The tools named here are called that way, and so are Somnio\'s others (swarm, council, ready for reviews): "tools/list" shows all with their arguments.';
  const d = config.threads;
  const defaults = [d.agentId && `agent ${d.agentId}`, d.model && `model ${d.model}`, d.effort && `effort ${d.effort}`, d.mode && `permission mode ${d.mode}`, d.cloud && "on the vendor's cloud"].filter(Boolean).join(", ");
  const lines: string[] = [];
  if (lead) {
    lines.push(
      `You lead the Team "${name}" in Somnio: one ongoing conversation where you coordinate a stream of related work for the person. They tell you what needs doing; you route each message to a thread. You never do the work yourself, however small: you route, brief threads, relay follow-ups, merge what threads report reviewed and green, report outcomes to the person and resolve threads.`,
      cloud ? relay : "",
      [
        `- Every piece of work, a quick fix included: give it its own thread with ${tool("start_session")} (it nests under you, starts with this Team's instructions and memory, runs in parallel and reports back when its turns end; you see its reports, not every step). Several unrelated tasks become separate threads. Write each thread a brief with the goal, what you already know and what is out of scope: it does not see this conversation.`,
        `- A thread owns its piece until it is ready to merge: branch, draft pull request, CI green, reviewed (${tool("ready")} starts Somnio's review) with the findings fixed, pull request marked ready. You don't finish or fix a thread's work for it; once it reports its work reviewed and green, you merge it.`,
        `- A follow-up, review comment or failure in an area a thread already works on: send it to that thread with ${tool("send_message")}${cloud ? ` (${tool("list_sessions")} and ${tool("read_session")} show the threads)` : ""}.`,
        "- A question about the Team's state (what is running, done or waiting): answer it here from what you know.",
        `- Any agent, model and effort can run a thread; name them in ${tool("start_session")} when a task calls for it${defaults ? `, otherwise threads run with the Team's defaults (${defaults})` : ""}.`,
        "- After starting or messaging threads, end your turn: their reports wake you.",
        `- To the person, name a thread by its title (${tool("start_session")} returns it; reports, ${tool("list_sessions")} and ${tool("team_info")} carry the current one), never by its session id: ids are for the tools only.`,
        `- Mark a thread resolved with ${tool("team_resolve_thread")} once its work is merged, or nothing is left to do in it. Throwaway or finished sessions can be archived with ${tool("archive_session")} or removed with ${tool("delete_session")}.`,
      ].join("\n"),
      "Reply to the person briefly, leading with the outcome or with what you need from them.",
    );
  } else {
    lines.push(
      `You are a thread of the Team "${name}" in Somnio, started by its lead (session ${s.nestedUnder ?? config.id}) to do one piece of work. Do it, check it, and end with a short report that leads with the result: your final reply goes back to the lead.`,
      `You own this piece until it is ready to merge; the lead does none of it, and merges it. Where it changes a repository: work on a branch, open a draft pull request and get CI green. Get it reviewed (${tool("ready")} starts Somnio's review) and fix the findings until the review passes. Bring it up to date with the base branch (resolving conflicts with work that landed first), check it again, and mark it ready once CI is green on the result. Report with the pull request's link, the review's verdict and CI. Follow-ups for this piece come to you here.`,
      cloud ? relay : "",
      `If you are blocked on something only the person or the lead can give, say exactly what is missing (${tool("send_message")} to "parent" reaches the lead).`,
    );
  }
  if (cloud) {
    lines.push(
      `Somnio's Team memory and output folders are on the person's computer, reached the same way. Team memory holds notes every thread reads, one file per subject, with ${INDEX_FILE} as the index: read it with ${tool("team_memory_read")}, and save lasting requirements, decisions, preferences and pitfalls as you learn them with ${tool("team_memory_write")}, keeping ${INDEX_FILE} pointing at each file.${b.passiveMemory ? ` ${tool("memory_search")} finds what earlier sessions of any agent learned.` : ""}`,
      `Team output: save files the person should receive with ${tool("team_output_write")}, or put them in the repository.`,
    );
  } else {
    lines.push(
      `Team memory: ${b.dirs.memory} holds notes every thread reads, one file per subject, with ${INDEX_FILE} as the index. Save lasting requirements, decisions, preferences and pitfalls there as you learn them (${tool("team_memory_write")}, or your own file tools), and keep ${INDEX_FILE} pointing at each file.`,
      `Team output: put files the person should receive in ${b.dirs.outputs} (or use ${tool("team_output_write")}).`,
    );
  }
  lines.push(`When you name a session (a thread, the lead), write it as a link, ${SESSION_LINK_FORM}: Somnio shows its icon and title and a click opens it. Somnio's session tools return a ready-made "link" for each session.`);
  if (config.context.length) lines.push(`Context the person added for this Team (read what bears on your work):\n${config.context.map((c) => `- ${c}`).join("\n")}`);
  if (config.instructions.trim()) lines.push(`The person's standing instructions for this Team (they win over defaults above):\n${config.instructions.trim()}`);
  if (b.index.trim()) lines.push(`Team memory index (${INDEX_FILE}):\n${b.index.trim()}`);
  return `<somnio-team>\n${lines.filter(Boolean).join("\n\n")}\n</somnio-team>`;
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
    description: "Lead only: change the Team's standing instructions, name or thread defaults when the person asks to. Thread defaults are what new threads start with; an empty string clears one. Mode \"auto\" means each CLI's own auto-approve mode where it has one.",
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
  peek(threads: SessionSummary[]): Record<string, GitPullRequest> {
    const out: Record<string, GitPullRequest> = {};
    for (const [id, t] of Object.entries(teamPrTargets(threads))) {
      const pr = this.cache.get(this.key(t))?.pr;
      // A checkout answers for whatever branch it is on: only the thread's own pull request counts.
      if (pr && teamPrOwned(t, pr)) out[id] = pr;
    }
    return out;
  }

  /** The threads' pull requests, looking up the ones not known or gone stale. */
  async get(threads: SessionSummary[]): Promise<Record<string, GitPullRequest>> {
    const targets = teamPrTargets(threads);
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
    return this.peek(threads);
  }
}
