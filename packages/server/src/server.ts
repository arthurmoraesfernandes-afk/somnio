import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";

import { WebSocketServer, type WebSocket } from "ws";

import type { AgentProbe, AgentProfile, AgentReadiness, ClientFrame, HarnessEntry, PromptFeature, RegistryAgent, RpcMethod, RpcMethods, ServerEvent, ServerEvents } from "@somnio/protocol";
import { cloudKind, mergeNotify, sameFolder, vendorSettingsFor } from "@somnio/protocol";

import { ArtManager, ART_MIME } from "./art.js";
import { Council, CouncilModels, councilTools, sessionSeats } from "./council.js";
import { cachedDefaults, cachedModels, catalogSource, fetchCatalog, mergeModels, persistModels } from "./catalog.js";
import { defaultDataDir } from "./defaults.js";
import { createHarness, deleteHarness, harnessSpecs, listHarness, newItemPath, readHarness, resolveFolder, resolveTarget, template, writeHarness, type HarnessTarget, type Spec } from "./harness.js";
import { openFile, readFile, searchFiles } from "./files.js";
import * as gitOps from "./git.js";
import * as prOps from "./pr.js";
import { BrowserTools, type BrowserHost } from "./browser.js";
import { cleanName, LibraryStore, SkillTools } from "./library.js";
import { CatalogCache, markInstalled } from "./library-catalog.js";
import { Inbox } from "./inbox.js";
import { MCP_PATH, McpServer } from "./mcp.js";
import { MemoryTools, PassiveMemory } from "./memory.js";
import { TeamStore, ThreadPrs, type PrLookup } from "./teams.js";
import { defaultMemctlPath, importMemctl } from "./memory-import.js";
import { MAX_ARTIFACT_STORAGE } from "./artifact-runtime.js";
import { ArtifactStore, ArtifactTools, artifactPage } from "./artifacts.js";
import { readImage } from "./files.js";
import { checkoutRootSync } from "./project-context.js";
import { runPromptAgent } from "./prompt-agent.js";
import { Helpers } from "./helper-models.js";
import * as automations from "./helper-automations.js";
import { blended, onPlan, PriceIndex } from "./prices.js";
import { RankIndex } from "./rankings.js";
import { ModelHubService } from "./model-hub.js";
import { tokenLines } from "./tokens.js";
import { buildEnv, probeVersion, resolveCommand } from "./proc.js";
import { GH_LOGIN, githubStatus } from "./github.js";
import type { SecretProtector } from "./github-auth.js";
import { GIT_PATH } from "./github-git.js";
import { GithubRefs } from "./github-refs.js";
import { GithubService } from "./github-service.js";
import { GithubTools } from "./github-tools.js";
import { setGhToken } from "./pr.js";
import { cloudArgs } from "./drivers/cloud.js";
import { cloudEnv, cloudFix, cloudNeed, githubRepos, relayClaude } from "./cloud-setup.js";
import { relaySetup } from "./cloud-relay.js";
import { SessionManager } from "./sessions.js";
import { Store } from "./store.js";
import { listOpeners, openPath } from "./system.js";
import { Scheduler } from "./scheduler.js";
import { TerminalManager } from "./terminals.js";
import { VENDORS, vendorOf } from "./profile.js";
import { transcribe, vocabulary } from "./voice.js";
import { toMarkdown } from "./export.js";
import { Reviews } from "./reviews.js";
import { Swarm } from "./swarm.js";
import { readState as readVendorState, settingsFile as vendorSettingsFile, splitChanges as splitVendorChanges, writeFileValues as writeVendorFile } from "./vendor-settings.js";
import { Home } from "./home.js";

/** The Vite dev UI's port (apps/web/vite.config.ts), allowed to reach a tokenless dev server. */
const DEV_UI_PORT = "5317";

export const VERSION = "0.1.40";

export interface ServerOptions {
  port?: number;
  /** When `port` is taken, listen on any free port instead of failing. */
  portFallback?: boolean;
  host?: string;
  dataDir?: string;
  /** Directory with the built web UI (index.html). */
  webDir?: string;
  /** Optional token required on the WebSocket URL (?token=). */
  token?: string;
  /** The desktop app's built-in browser, offered to every session as browser_* tools. */
  browser?: BrowserHost;
  /** Encrypts Somnio's secrets at rest (the desktop app passes Electron's safeStorage). */
  secrets?: SecretProtector;
  /** GitHub endpoints, overridable for tests. */
  github?: { apiBase?: string; webBase?: string; fetch?: typeof fetch };
  /** How a Team thread's pull request is read (tests swap out the `gh` CLI). */
  prLookup?: PrLookup;
}

export interface RunningServer {
  url: string;
  port: number;
  manager: SessionManager;
  store: Store;
  swarm: Swarm;
  close(): Promise<void>;
}

type Handlers = { [M in RpcMethod]: (params: RpcMethods[M]["params"]) => Promise<RpcMethods[M]["result"]> | RpcMethods[M]["result"] };

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

let registryCache: { at: number; agents: RegistryAgent[] } | null = null;

async function fetchRegistry(): Promise<RegistryAgent[]> {
  if (registryCache && Date.now() - registryCache.at < 3600_000) return registryCache.agents;
  const res = await fetch("https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json");
  if (!res.ok) throw new Error(`Registry returned ${res.status}`);
  const data: any = await res.json();
  const agents: RegistryAgent[] = (data.agents ?? []).map((a: any) => {
    const d = a.distribution ?? {};
    let command: string | undefined;
    let args: string[] | undefined;
    if (d.npx?.package) {
      command = "npx";
      args = ["-y", d.npx.package, ...(d.npx.args ?? [])];
    } else if (d.uvx?.package) {
      command = "uvx";
      args = [d.uvx.package, ...(d.uvx.args ?? [])];
    } else if (d.binary) {
      const target = Object.values(d.binary)[0] as any;
      if (target?.cmd) {
        command = path.basename(String(target.cmd)).replace(/^\.\//, "");
        args = target.args ?? [];
      }
    }
    return { id: a.id, name: a.name, description: a.description, website: a.website ?? a.repository, icon: a.icon, command, args };
  });
  registryCache = { at: Date.now(), agents };
  return agents;
}

/** A file with HTTP range support, so media elements can seek. */
function serveFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string): void {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
  if (size === undefined) {
    res.writeHead(404);
    res.end();
    return;
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  // Media only: never sniffed or run as a page if opened directly.
  const headers = { "content-type": type, "accept-ranges": "bytes", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'" };
  const pipe = (stream: fs.ReadStream) => {
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  };
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    pipe(fs.createReadStream(file, { start, end }));
    return;
  }
  res.writeHead(200, { ...headers, "content-length": size });
  pipe(fs.createReadStream(file));
}

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const store = new Store(dataDir);
  await persistModels(path.join(dataDir, "models-cache.json"));
  const manager = new SessionManager(store);
  /** Models an agent offers: its CLI's own list, the vendor catalog and the user's extra ids. */
  const prices = new PriceIndex();
  // SOMNIO_RANKINGS=off keeps the public leaderboard unread (tests stay off the network).
  const ranks = new RankIndex(process.env.SOMNIO_RANKINGS === "off" ? () => Promise.reject(new Error("Rankings are off")) : undefined);
  /** bare: the CLI's own list only (no prices or rankings); offline also leaves the vendor catalog unread. */
  async function agentModels(id: string, folder: unknown, force = false, opts: { bare?: boolean; offline?: boolean } = {}) {
    const agent = store.agent(id);
    if (!agent) throw new Error("Unknown agent");
    const driver = manager.driverOverrides[agent.id] ?? manager.driverOverrides[agent.driver];
    const d = driver ?? (await import("./sessions.js")).DRIVERS[agent.driver];
    const env = store.profile.env(agent);
    const cwd = (typeof folder === "string" && folder) || store.settings().defaultCwd || os.homedir();
    const source = catalogSource(agent, env);
    const [live, catalog] = await Promise.all([
      d?.listModels ? cachedModels(JSON.stringify([agent, env, cwd]), () => d.listModels!(agent, env, cwd, manager.probeHider(agent.id)), undefined, force) : [],
      source && !opts.offline ? fetchCatalog(source.url, source.prefix, undefined, source.headers).catch(() => []) : [],
    ]);
    let models = mergeModels(live, catalog, (agent.extraModels ?? []).map((m) => ({ id: m, label: m })));
    if (opts.bare) return models;
    const settings = store.settings();
    const sort = settings.models?.sort;
    // Ranking and cost come from public catalogs, fetched only while the picker sorts by them.
    if (sort === "rank" || sort === "cost") {
      await Promise.all([prices.ready(), ranks.ready()]);
      models = models.map((m) => {
        if (!m.id) return m;
        const id = m.resolved || m.id;
        const r = ranks.find(id, m.label);
        const cost = prices.cost(id) ?? (r?.input !== undefined && r.output !== undefined ? blended(r.input, r.output) : undefined);
        return { ...m, ...(r?.index !== undefined ? { rank: r.index } : {}), ...(cost !== undefined ? { cost } : {}) };
      });
    }
    if (!settings.prices?.chat) return models;
    if (onPlan(agent, env)) return models.map((m) => ({ ...m, price: "plan" }));
    await prices.ready();
    return models.map((m) => {
      const price = m.id ? prices.chat(m.resolved || m.id) : undefined;
      return price ? { ...m, price } : m;
    });
  }
  manager.modelsFor = (id, cwd) => agentModels(id, cwd);
  manager.readiness = () => readiness();
  const helpers = new Helpers(() => store.settings().helpers, () => buildEnv(store.settings().env));
  manager.helpers = helpers;
  const reviews = new Reviews(manager, store);
  const swarm = new Swarm(manager, store);
  const home = new Home(dataDir, {
    settings: () => store.settings().home,
    // Somnio's own Claude home first, then the CLI's usual one.
    claudeHomes: () => [store.profile.homeOf("claude"), process.env.CLAUDE_CONFIG_DIR || os.homedir()],
  });
  /** The plan whose small model goes first for a session's helper calls. */
  const planOf = (sessionId: string): string | undefined => {
    const d = store.agent(manager.summaryOf(sessionId)?.agentId ?? "")?.driver;
    return d === "claude" || d === "codex" ? d : undefined;
  };
  const helpersOn = (): true => {
    if (!helpers.enabled()) throw new Error("Helper models are off");
    return true;
  };
  const mcp = new McpServer(manager.mcpHost, VERSION);
  manager.mcp = mcp;
  // Requests dropped into <dataDir>/inbox run the same session tools (cloud sessions reach Somnio this way).
  const inbox = new Inbox(dataDir, (caller, msg) => mcp.handle(caller, msg), (id) => !!manager.summaryOf(id));
  inbox.start();
  if (opts.browser) mcp.addHost(new BrowserTools(opts.browser));
  const artifacts = new ArtifactStore(path.join(dataDir, "artifacts"));
  mcp.addHost(new ArtifactTools(artifacts, () => mcp.url.replace(/\/mcp$/, ""), (id) => manager.summaryOf(id)?.agentId));
  const library = new LibraryStore(path.join(dataDir, "library"));
  const catalog = new CatalogCache(path.join(dataDir, "library"));
  manager.library = library;
  mcp.addHost(new SkillTools((callerId) => manager.librarySkills(callerId)));
  const clients = new Set<WebSocket>();

  const broadcast = <E extends ServerEvent>(event: E, data: ServerEvents[E]) => {
    const frame = JSON.stringify({ event, data });
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(frame);
  };
  const memory = new PassiveMemory(dataDir, {
    settings: () => store.settings().memory,
    env: () => buildEnv(store.settings().env),
    onChange: (status) => broadcast("memory.changed", status),
  });
  manager.memory = memory;
  mcp.addHost(new MemoryTools(memory, (id) => manager.summaryOf(id)));
  // Somnio's one GitHub sign-in, for every agent: tools, git gateway and session credentials.
  const githubNow = async () => ({ ...(await githubStatus(buildEnv(store.settings().env))), ...github.status() });
  const github = new GithubService({
    dataDir,
    settings: () => store.settings().github,
    protector: opts.secrets,
    ...opts.github,
    onChange: () => void githubNow().then((s) => broadcast("github.changed", s)),
  });
  github.callerOf = (t) => mcp.callerOf(t);
  github.sessionOf = (id) => manager.summaryOf(id);
  github.base = () => (mcp.url ? mcp.url.replace(/\/mcp$/, "") : undefined);
  manager.github = github;
  setGhToken(() => github.auth.token(), (repo) => github.policy(repo).access !== "none");
  mcp.addHost(new GithubTools(github));
  const githubRefs = new GithubRefs(github);
  const teams = new TeamStore(dataDir, (id) => broadcast("team.changed", { id }));
  manager.teams = teams;
  // Two folders of one checkout (/repo and /repo/src) answer with the same pull request.
  // Roots are read from the file system, so they are kept for a while (lookups compare every pair).
  const roots = new Map<string, { root: string | undefined; at: number }>();
  const rootOf = (dir: string) => {
    const hit = roots.get(dir);
    if (hit && Date.now() - hit.at < 30_000) return hit.root;
    if (roots.size > 2000) roots.clear();
    const root = checkoutRootSync(dir);
    roots.set(dir, { root, at: Date.now() });
    return root;
  };
  const sameCheckout = (a: string, b: string) => {
    const ra = rootOf(a);
    return ra ? ra === rootOf(b) : sameFolder(a, b);
  };
  manager.threadPrs = new ThreadPrs(opts.prLookup ?? ((t) => ("cwd" in t ? prOps.prStatus(t.cwd) : prOps.prOfBranch(t.repo, t.branch))), Date.now, sameCheckout);
  const art = new ArtManager(dataDir, {
    env: () => buildEnv(store.settings().env),
    prices: () => (store.settings().prices?.media ? prices : undefined),
    codex: () => {
      // The Codex CLI generates images on the user's plan; any profile driving it counts.
      const agent = store.agents().find((a) => a.enabled && a.driver === "codex");
      return agent ? { command: agent.command, env: store.profile.env(agent) } : undefined;
    },
    emit: (event, data) => broadcast(event, data as never),
  });
  /** Sign-in terminals by id: when one ends, clients re-read that CLI's sign-in state. */
  const loginTerms = new Map<string, string | undefined>();
  const terminals = new TerminalManager((event, data) => {
    broadcast(event, data);
    if (event === "terminal.exit" && loginTerms.has(data.id)) {
      broadcast("profile.changed", { vendor: loginTerms.get(data.id) });
      loginTerms.delete(data.id);
    }
  });
  manager.terminals = terminals;
  /** A relay cloud session (an agent without a cloud of its own) needs what Claude Code's cloud sessions need. */
  const relayVia = (): { profile: AgentProfile; env: Record<string, string> } | undefined => {
    const claude = relayClaude(store.agents());
    return claude ? { profile: claude, env: store.profile.env(claude) } : undefined;
  };
  manager.cloudPreflight = (agent, repo) => cloudNeed(agent, store.profile.env(agent), repo, relayVia());
  // First run: each CLI that is set up on this machine gets its Somnio home, with its settings copied.
  for (const agent of store.agents()) {
    try {
      const vendor = vendorOf(agent);
      if (vendor && fs.existsSync(VENDORS[vendor].dir(store.profile.originalEnv(agent)))) store.profile.prepare(agent);
    } catch (e) {
      console.warn(`[somnio] couldn't set up Somnio's home for ${agent.id}: ${(e as Error).message}`);
    }
  }
  /** Agents that can sit on a council: enabled, on PATH, and not known to be signed out (re-read every 2 minutes). */
  let availableMemo: { at: number; list: Promise<AgentProfile[]> } | null = null;
  const available = (): Promise<AgentProfile[]> => {
    if (availableMemo && Date.now() - availableMemo.at < 120_000) return availableMemo.list;
    const list = (async () => {
      const agents = store.agents().filter((a) => a.enabled && resolveCommand(a.command, store.profile.env(a)));
      const homes = await store.profile.homes(agents).catch(() => []);
      const out = new Set(homes.flatMap((h) => (h.signedIn === false ? h.agentIds : [])));
      return agents.filter((a) => !out.has(a.id));
    })();
    availableMemo = { at: Date.now(), list };
    return list;
  };
  swarm.available = available;
  /** Models hub: every enabled agent's list merged with OpenRouter's public catalog and the curated dataset. */
  // SOMNIO_MODEL_CATALOGS=off keeps OpenRouter, Hugging Face and the vendors' catalogs unread (tests stay off the network).
  const catalogsOff = process.env.SOMNIO_MODEL_CATALOGS === "off";
  const modelHub = new ModelHubService({
    openrouter: prices,
    offline: catalogsOff,
    agents: (refresh) =>
      Promise.all(
        store
          .agents()
          .filter((a) => a.enabled)
          .map(async (a) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const models = await Promise.race([agentModels(a.id, undefined, refresh, { bare: true, offline: catalogsOff }), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), 25_000)))]);
              return { agent: a.id, name: a.name, models };
            } catch (e) {
              return { agent: a.id, name: a.name, models: [], error: (e as Error).message };
            } finally {
              clearTimeout(timer);
            }
          }),
      ),
  });
  /** The council's models: each available agent's live list (the picker's), ranked by the live leaderboard. */
  const councilModels = new CouncilModels({
    available,
    modelsOf: (agent, force) => agentModels(agent.id, undefined, force),
    score: async (id, label) => {
      await ranks.ready();
      return ranks.find(id, label)?.index;
    },
    onChange: (list) => broadcast("council.models", list),
  });
  /** An agent was added, changed or removed: the council's list is built again (now, while the council is on). */
  const agentsChanged = () => {
    availableMemo = null;
    councilModels.invalidate();
    if (store.settings().council?.enabled) void councilModels.get().catch(() => undefined);
  };
  const council = new Council(dataDir, {
    agents: () => store.agents(),
    available,
    models: (refresh, waitMs) => councilModels.get(refresh, waitMs),
    cachedModels: () => councilModels.peek(),
    settings: () => store.settings().council,
    summary: (id) => manager.summaryOf(id),
    items: async (id) => (await manager.open(id, 400)).items,
    deliver: (from, to, text) => manager.sendFrom(to, text, { ...manager.senderOf(from), title: "Council", kind: "message" }, `<somnio-council-outcome>\n${text}\n</somnio-council-outcome>\nThis is the outcome of Somnio's council of models, not a message from the user.`),
    turnEnd: async (id, signal) => {
      // The council's message may wait behind the turn running now: wait until the turn that took it ends.
      for (let i = 0; i < 6; i++) {
        const wait = manager.waitTurn(id, 3 * 3600_000);
        const stop = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
        wait.catch(() => undefined);
        await Promise.race([wait, stop]);
        const items = (await manager.open(id, 60)).items;
        const lastUser = [...items].reverse().find((it) => it.type === "user");
        if (lastUser?.type === "user" && lastUser.from?.title === "Council") return;
      }
    },
    revisePlan: (sessionId, requestId, feedback) => {
      try {
        manager.respond(sessionId, requestId, { kind: "permission", optionId: "deny", message: feedback });
      } catch {
        // Answered meanwhile: the user's answer stands.
      }
    },
    emit: (event, run) => broadcast(event, run),
    emitRemoved: (id) => broadcast("council.removed", { id }),
  }, sessionSeats(manager));
  manager.toolProviders.push(councilTools(council, (id) => manager.summaryOf(id)));
  // Which Somnio features a session's prompt sections may describe.
  manager.promptFeatures = () => {
    const st = store.settings();
    const on: PromptFeature[] = ["artifacts"];
    if (opts.browser) on.push("browser");
    if (st.review?.enabled !== false) on.push("review");
    if (st.swarm?.enabled !== false) on.push("swarm");
    if (council.enabled()) on.push("council");
    return on;
  };
  manager.on("event", (event: ServerEvent, data: any) => {
    if (event === "session.item") council.onItem(data.sessionId, data.item);
    else if (event === "session.summary" && data?.review?.streak) council.onReview(data);
    // Raised by the reviewers when a session's reviews keep failing.
    else if (event === "review.tension") council.onTension(data);
  });
  library.onChange((lib) => broadcast("library.changed", lib));
  artifacts.onChange((list) => broadcast("artifacts.changed", list));
  const scheduler = Scheduler.at(dataDir, (p) => manager.create(p), (tasks) => broadcast("tasks.changed", tasks));
  scheduler.begin();
  manager.on("event", (event: ServerEvent, data: unknown) => {
    broadcast(event, data as never);
    // A deleted session takes its terminals with it.
    const d = data as { id?: string; removed?: string[] } | undefined;
    const gone = event === "session.removed" ? [d?.id] : event === "sessions.invalidated" ? (d?.removed ?? []) : [];
    for (const id of gone) if (typeof id === "string") for (const t of terminals.list(id)) terminals.close(t.id);
  });

  /** A project folder must be an existing absolute directory; free text is fine otherwise. */
  const projectDir = (cwd?: string): string | undefined => {
    if (!cwd) return undefined;
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("Not a folder");
    const dir = path.resolve(cwd);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Not a folder");
    return dir;
  };
  const harnessAgents = () => store.agents().map((profile) => ({ profile, env: store.profile.env(profile) }));
  const specs = (cwd?: string): Spec[] => {
    const dir = projectDir(cwd);
    return harnessAgents().flatMap(({ profile, env }) => harnessSpecs(profile, env, dir));
  };
  /** Every agent's harness for a folder (enabled or not: editing a CLI's files needs no live session). */
  const harness = (cwd?: string): Promise<HarnessEntry[]> => {
    // A folder that is gone or mistyped hides project files only; user files still list.
    let dir: string | undefined;
    try {
      dir = projectDir(cwd);
    } catch {
      dir = undefined;
    }
    return listHarness(harnessAgents(), dir);
  };
  /** The harness API edits harness files only: a listed file, or an item directly inside a listed folder. */
  const harnessTarget = (p: string, cwd?: string): HarnessTarget => {
    const t = resolveTarget(specs(cwd), p);
    if (!t) throw new Error("Not a harness file");
    return t;
  };

  /**
   * Whether each agent's CLI is installed and, where the CLI can tell, signed in. Re-read every 2
   * minutes; a sign-in check slower than 5 s counts as unknown.
   */
  let readinessMemo: { at: number; map: Promise<Map<string, AgentReadiness>> } | null = null;
  const readiness = (): Promise<Map<string, AgentReadiness>> => {
    if (readinessMemo && Date.now() - readinessMemo.at < 120_000) return readinessMemo.map;
    const map = (async () => {
      const agents = store.agents();
      const out = new Map<string, AgentReadiness>();
      // The same test a startup makes: Claude Code runs from the SDK's own copy, any other CLI must be found.
      for (const a of agents) out.set(a.id, { installed: a.driver === "claude" || !!resolveCommand(a.command, store.profile.env(a)) });
      let timer: NodeJS.Timeout | undefined;
      const homes = await Promise.race([store.profile.homes(agents).catch(() => []), new Promise<[]>((r) => (timer = setTimeout(() => r([]), 5_000)))]);
      clearTimeout(timer);
      for (const h of homes) if (h.signedIn !== undefined) for (const id of h.agentIds) if (out.get(id)?.installed) out.get(id)!.signedIn = h.signedIn;
      return out;
    })();
    readinessMemo = { at: Date.now(), map };
    return map;
  };

  const probe = async (id: string): Promise<AgentProbe> => {
    const agent = store.agent(id);
    if (!agent) return { agentId: id, ok: false, error: "Unknown agent" };
    const env = store.profile.env(agent);
    const resolved = resolveCommand(agent.command, env);
    if (!resolved) return { agentId: id, ok: false, error: `${agent.command} not found on PATH` };
    const signedIn = (await readiness().catch(() => undefined))?.get(id)?.signedIn;
    try {
      const version = await probeVersion(resolved, env);
      return { agentId: id, ok: true, resolvedPath: resolved, version, signedIn };
    } catch (e: any) {
      return { agentId: id, ok: true, resolvedPath: resolved, error: e?.message, signedIn };
    }
  };

  const handlers: Handlers = {
    "server.info": () => ({ version: VERSION, platform: process.platform, home: os.homedir(), dataDir, pid: process.pid, instanceId: store.instanceId }),
    "agents.list": () => store.agents(),
    "agents.save": (p) => {
      // New defaults for an agent replace the picks remembered from its last new session.
      const before = store.agent(p.id);
      const picks = store.settings().lastPicks;
      if (before && picks?.[p.id] && (before.defaultModel !== p.defaultModel || before.defaultMode !== p.defaultMode || before.defaultEffort !== p.defaultEffort)) {
        const { [p.id]: _dropped, ...rest } = picks;
        broadcast("settings.changed", store.saveSettings({ lastPicks: rest }));
      }
      const agents = store.saveAgent(p);
      agentsChanged();
      broadcast("agents.changed", agents);
      return agents;
    },
    "agents.delete": ({ id }) => {
      const agents = store.deleteAgent(id);
      agentsChanged();
      broadcast("agents.changed", agents);
      return agents;
    },
    "agents.probe": ({ id }) => probe(id),
    "council.lineup": (p) => council.lineup(p?.use),
    "council.models": (p) => council.models(!!p?.refresh),
    "council.list": (p) => council.list(p?.sessionId),
    "council.start": (p) => council.start(p),
    "council.stop": ({ id }) => council.stop(id),
    "council.delete": ({ id }) => council.delete(id),
    "agents.models": async ({ id, cwd: folder, refresh }) => {
      const models = await agentModels(id, folder, !!refresh);
      // A refreshed list may carry new models: the council's list follows.
      if (refresh) {
        councilModels.invalidate();
        if (store.settings().council?.enabled) void councilModels.get().catch(() => undefined);
      }
      return models;
    },
    "agents.defaults": async ({ id, cwd: folder }) => {
      const agent = store.agent(id);
      if (!agent) throw new Error("Unknown agent");
      const d = manager.driverOverrides[agent.id] ?? manager.driverOverrides[agent.driver] ?? (await import("./sessions.js")).DRIVERS[agent.driver];
      if (!d?.defaults) return {};
      const env = buildEnv(store.settings().env, agent.env);
      const cwd = (typeof folder === "string" && folder) || store.settings().defaultCwd || os.homedir();
      const key = JSON.stringify([agent, env, cwd]);
      const models = d.listModels ? await cachedModels(key, () => d.listModels!(agent, env, cwd, manager.probeHider(agent.id))) : [];
      return cachedDefaults(key, () => d.defaults!(agent, env, cwd, models));
    },
    "agents.registry": () => fetchRegistry(),
    "models.hub": (p) => modelHub.hub(p?.scope === "all" ? "all" : "available", !!p?.refresh),
    "models.details": ({ key, agent, scope }) => modelHub.details(key, scope === "available" ? "available" : "all", typeof agent === "string" ? agent : undefined),
    "vendorSettings.get": ({ id }) => {
      const agent = store.agent(id);
      if (!agent) throw new Error("Unknown agent");
      return readVendorState(agent, store.profile.env(agent), buildEnv(store.settings().env));
    },
    "vendorSettings.set": ({ id, values }) => {
      const agent = store.agent(id);
      if (!agent) throw new Error("Unknown agent");
      const spec = vendorSettingsFor(agent);
      if (!spec) throw new Error("No settings for this agent");
      const parts = splitVendorChanges(spec, values);
      if (Object.keys(parts.file).length) {
        const file = vendorSettingsFile(spec, agent, store.profile.env(agent));
        if (!file) throw new Error("No settings file for this agent");
        store.profile.prepare(agent);
        writeVendorFile(spec, file, parts.file);
      }
      let next = agent;
      if (Object.keys(parts.env).length) {
        const env = { ...agent.env };
        for (const [k, v] of Object.entries(parts.env)) {
          if (v === null) delete env[k];
          else env[k] = v;
        }
        next = { ...agent, env };
        const agents = store.saveAgent(next);
        agentsChanged();
        broadcast("agents.changed", agents);
      }
      return readVendorState(next, store.profile.env(next), buildEnv(store.settings().env));
    },
    "library.get": () => library.get(),
    "library.saveMcp": ({ server, previous }) => library.saveMcp(server, previous),
    "library.deleteMcp": ({ name }) => library.deleteMcp(name),
    "library.searchRegistry": ({ query, cursor }) => library.searchRegistry(String(query ?? ""), cursor),
    "library.addSkills": ({ source }) => library.addSkills(source),
    "library.toggle": ({ kind, name, enabled }) => library.toggle(kind, name, enabled),
    "library.deleteSkill": ({ name }) => library.deleteSkill(name),
    "library.addMarketplace": ({ source }) => library.addMarketplace(source),
    "library.refreshMarketplace": ({ name }) => library.refreshMarketplace(name),
    "library.deleteMarketplace": ({ name }) => library.deleteMarketplace(name),
    "library.installPlugin": ({ marketplace, name }) => library.installPlugin(marketplace, name),
    "library.addPlugin": ({ source }) => library.addPlugin(source),
    "library.deletePlugin": ({ id }) => library.deletePlugin(id),
    "library.setProjectOverride": ({ project, kind, name, enabled }) => library.setProjectOverride(project, kind, name, enabled),
    "library.setProject": ({ project, keep }) => library.setProject(project, keep),
    "library.readme": (p) => library.readme(p ?? {}),
    "library.catalog": async ({ refresh }) => {
      const c = await catalog.get(!!refresh);
      return { ...c, items: markInstalled(c.items, library.get()) };
    },
    "library.installCatalog": async ({ id }) => {
      const item = (await catalog.get()).items.find((i) => i.id === id);
      if (!item) throw new Error("Not in the catalog");
      return library.installCatalog(item);
    },
    "harness.list": ({ cwd }) => harness(cwd),
    "harness.read": ({ path: p, cwd }) => readHarness(harnessTarget(p, cwd).path),
    "harness.write": async ({ path: p, content, cwd, rev }) => {
      if (typeof rev !== "string") throw new Error("Revision required");
      return { rev: await writeHarness(harnessTarget(p, cwd).path, String(content ?? ""), rev) };
    },
    "harness.create": async ({ folder, name, cwd }) => {
      const spec = resolveFolder(specs(cwd), folder);
      if (!spec?.folder) throw new Error("Not a harness folder");
      const file = newItemPath(spec.path, spec.folder.ext, String(name ?? ""));
      const t = resolveTarget([spec], file);
      if (!t) throw new Error("Invalid name");
      await createHarness(file, template(spec.kind, spec.folder.ext, String(name).trim()), t.itemDir);
      return { path: file };
    },
    "harness.delete": async ({ path: p, cwd, rev }) => {
      const t = harnessTarget(p, cwd);
      if (!t.spec.folder) throw new Error("Only items inside a folder can be deleted here");
      if (typeof rev !== "string") throw new Error("Revision required");
      await deleteHarness(t, rev);
    },
    "settings.get": () => store.settings(),
    "prompt.get": () => manager.prompts.list(),
    "prompt.save": ({ sections }) => manager.prompts.save(sections),
    "teamPrompts.get": () => manager.teamPrompts.list(),
    "teamPrompts.save": ({ id, text }) => manager.teamPrompts.save(id, text),
    "prompt.preview": (p) => manager.previewPrompt(p),
    "prompt.agent": (p) => runPromptAgent(p, (prompt) => helpers.local(prompt)),
    "settings.save": (p) => {
      // Each agent's last picks merge in, so a save for one agent never drops another's.
      if (p.lastPicks && typeof p.lastPicks === "object") p = { ...p, lastPicks: { ...store.settings().lastPicks, ...p.lastPicks } };
      // Review settings are patched field by field (null removes a field), so two quick edits from the app don't undo each other.
      if (p.review && typeof p.review === "object") {
        const review: Record<string, unknown> = { ...store.settings().review };
        for (const [k, v] of Object.entries(p.review)) {
          if (v === null) delete review[k];
          else if (v !== undefined) review[k] = v;
        }
        p = { ...p, review };
      }
      // Notification settings merge per event, so toggling one channel never resets another.
      if (p.notify && typeof p.notify === "object") p = { ...p, notify: mergeNotify(store.settings().notify, p.notify) };
      const s = store.saveSettings(p);
      broadcast("settings.changed", s);
      if (p.scanHistory === false) manager.hideHistory();
      if ("scanHistory" in p) void manager.refreshHistory().then(broadcastChanges);
      if ("profile" in p) broadcast("profile.changed", {});
      if ("memory" in p || "env" in p) memory.refresh();
      return s;
    },
    "sessions.list": () => manager.list(),
    "sessions.refreshHistory": async () => {
      const res = await manager.refreshHistory();
      broadcastChanges(res);
      return { changed: res.changed.length, removed: res.removed.length };
    },
    "sessions.create": (p) => manager.create(p),
    "sessions.summaries": ({ ids }) => manager.summaries(ids),
    "sessions.open": ({ id, limit }) => manager.open(id, limit),
    "sessions.items": ({ id, beforeId, limit }) => manager.olderItems(id, beforeId, limit),
    "sessions.page": (q) => manager.page(q ?? {}),
    "sessions.resume": ({ id, ...rest }) => manager.resume(id, rest),
    "sessions.fork": ({ id, side }) => manager.fork(id, !!side),
    "sessions.migrate": (params) => manager.migrate(params),
    "sessions.send": ({ id, text, images, clientId, backend, delivery }) => {
      // A queued message replayed against another backend is refused untouched, so it stays queued for its own.
      if (backend && backend !== store.instanceId) throw Object.assign(new Error("This message belongs to another Somnio"), { code: "wrong_backend" });
      return manager.send(id, text, images, clientId, delivery);
    },
    "sessions.queue.edit": ({ id, itemId, text }) => manager.queueEdit(id, itemId, text),
    "sessions.queue.remove": ({ id, itemId }) => manager.queueRemove(id, itemId),
    "sessions.queue.send": ({ id, itemId }) => manager.queueSend(id, itemId),
    "sessions.interrupt": ({ id }) => manager.interrupt(id),
    "sessions.setModel": ({ id, model }) => manager.setModel(id, model),
    "sessions.setMode": ({ id, mode }) => manager.setMode(id, mode),
    "sessions.setEffort": ({ id, effort }) => manager.setEffort(id, effort),
    "sessions.setConfig": ({ id, configId, value }) => manager.setConfig(id, configId, value),
    "sessions.setEnv": ({ id, env }) => manager.setEnv(id, env),
    "sessions.respond": ({ id, requestId, response }) => manager.respond(id, requestId, response),
    "sessions.signInInput": ({ id, attemptId, text }) => manager.signInInput(id, attemptId, text),
    "sessions.update": ({ id, ...patch }) => manager.update(id, patch),
    "sessions.read": ({ id }) => manager.markRead(id),
    "sessions.close": ({ id }) => manager.close(id),
    "sessions.delete": ({ id }) => manager.delete(id),
    "sessions.logs": ({ id }) => manager.logs(id),
    "sessions.context": async ({ id }) => {
      const usage = await manager.context(id);
      if (!usage) return usage;
      // Lifetime tokens beside the window's contents; priced at list rates when the catalog answers in time.
      const totals = await manager.tokenTotals(id).catch(() => undefined);
      if (!totals) return usage;
      await prices.ready(1200);
      return { ...usage, tokens: tokenLines({ ...totals, model: totals.model ?? usage.model }, (m) => prices.rates(m)) };
    },
    "sessions.cloudChanges": ({ id }) => reviews.cloudChanges(id),
    "sessions.subagents": ({ id }) => manager.subagents(id),
    "reviews.kinds": () => reviews.kinds(),
    "reviews.recommend": ({ id }) => reviews.recommendFor(id),
    "reviews.assign": ({ id, kinds, seat, off, on }) => reviews.assign(id, { kinds: Array.isArray(kinds) ? kinds : undefined, seat, off: typeof off === "boolean" ? off : undefined, on: typeof on === "boolean" ? on : undefined }),
    "reviews.run": async ({ id }) => {
      const r = await reviews.request(id, { force: true });
      if (!r.started && r.why) throw new Error(r.why);
      return manager.summaryOf(id)!;
    },
    "reviews.stop": ({ id }) => reviews.stop(id),
    "swarm.recipes": () => swarm.recipes(),
    "swarm.list": (p) => swarm.list(typeof p?.sessionId === "string" ? p.sessionId : undefined),
    "swarm.start": (p) => swarm.start({ ...p, task: typeof p?.task === "string" ? p.task : "" }),
    "swarm.stop": ({ id }) => swarm.stop(id),
    "team.list": (p) => manager.teamList(p ?? {}),
    "team.get": ({ id }) => teams.view(manager.teamOf(id)),
    "team.update": ({ id, patch }) => teams.update(manager.teamOf(id), patch ?? {}),
    "team.threads": ({ id }) => manager.teamThreads(id),
    "team.prs": ({ id }) => manager.teamPrs(id),
    "team.read": ({ id, area, path: rel }) => teams.read(manager.teamOf(id), area, rel),
    "team.write": ({ id, area, path: rel, text, dir }) => {
      const team = manager.teamOf(id);
      teams.sameDir(team, area, dir);
      teams.write(team, area, rel, text);
      return teams.view(team);
    },
    "team.remove": ({ id, area, path: rel, dir }) => {
      const team = manager.teamOf(id);
      teams.sameDir(team, area, dir);
      teams.remove(team, area, rel);
      return teams.view(team);
    },
    "team.thread": ({ id, prompt, agentId, model, effort, mode, cloud }) => manager.startTeamThread(id, { prompt, agentId, model, effort, mode, cloud }),
    "sessions.export": async ({ id }) => {
      const { summary, items } = await manager.open(id);
      const name = `${(summary.title || "session").replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "session"}.md`;
      return { markdown: toMarkdown(summary, items, store.agent(summary.agentId)?.name ?? summary.agentId), name };
    },
    "git.status": ({ cwd }) => gitOps.status(cwd),
    "git.diff": ({ cwd, path: p, staged }) => gitOps.diff(cwd, p, !!staged),
    "git.branches": ({ cwd }) => gitOps.branches(cwd),
    "git.switch": ({ cwd, branch }) => gitOps.switchBranch(cwd, branch),
    "git.stage": ({ cwd, paths, staged }) => gitOps.stage(cwd, paths, !!staged),
    "git.discard": ({ cwd, paths }) => gitOps.discard(cwd, paths),
    "git.commit": ({ cwd, message, all, amend }) => gitOps.commit(cwd, message, { all: !!all, amend: !!amend }),
    "git.push": ({ cwd }) => gitOps.push(cwd),
    "git.pull": ({ cwd }) => gitOps.pull(cwd),
    "git.pr": ({ cwd }) => prOps.prStatus(cwd),
    "git.createPr": async ({ cwd, draft, sessionId }) => {
      // With pull request texts on, the session that did the work describes it (Claude Code's /ship); gh's --fill otherwise.
      let texts: { title: string; body: string } | undefined;
      if (sessionId && helpers.automation("prTexts"))
        texts = await automations
          .prTexts(helpers, await gitOps.branchFiles(cwd), await manager.conversation(sessionId), "prTexts", planOf(sessionId))
          .catch((e: unknown) => (console.warn(`[somnio] helper pull request texts failed: ${e instanceof Error ? e.message : String(e)}`), undefined));
      return prOps.createPr(cwd, !!draft, texts);
    },
    "helpers.commitMessage": async ({ cwd, sessionId }) => {
      if (!helpers.automation("commit")) throw new Error("Commit messages are off");
      const files = ((await gitOps.status(cwd))?.files ?? []).map((f) => f.path);
      const conversation = sessionId ? await manager.conversation(sessionId).catch(() => "") : "";
      return automations.prTexts(helpers, files, conversation, "commit", sessionId ? planOf(sessionId) : undefined);
    },
    "helpers.status": () => helpers.status(),
    "home.get": () => home.get(),
    "helpers.ask": ({ task, input, maxTokens }) => helpersOn() && helpers.ask(String(task ?? ""), String(input ?? ""), Math.min(Math.max(Number(maxTokens) || 200, 1), 4000)),
    "helpers.classify": ({ question, input, options }) => helpersOn() && helpers.classify(String(question ?? ""), String(input ?? ""), options ?? {}),
    "memory.status": () => memory.status(),
    "memory.search": ({ query, cwd, limit, includeRetired }) => memory.search(String(query ?? ""), { cwd: typeof cwd === "string" && cwd ? cwd : undefined, limit: Number(limit) || 30, includeRetired: includeRetired === true }),
    "memory.forget": ({ id, reason }) => memory.forget(String(id ?? ""), typeof reason === "string" ? reason : undefined),
    "memory.consolidate": ({ cwd }) => memory.consolidate(typeof cwd === "string" && cwd ? cwd : undefined),
    "memory.import": ({ path: p }) => importMemctl(memory, typeof p === "string" && p.trim() ? p.trim() : defaultMemctlPath()),
    "voice.transcribe": ({ audio, language, partial }) => transcribe(audio, store.settings().dictation, buildEnv(store.settings().env), language, partial === true, vocabulary(store.settings().dictationWords)),
    "voice.clean": ({ text }) => helpers.dictation(String(text ?? ""), vocabulary(store.settings().dictationWords)),
    "tasks.list": () => scheduler.list(),
    "tasks.save": (p) => scheduler.save(p),
    "tasks.delete": ({ id }) => scheduler.delete(id),
    "tasks.run": ({ id }) => scheduler.run(id),
    "terminal.list": ({ owner } = {}) => terminals.list(owner),
    "terminal.create": ({ owner, cwd, cols, rows }) => {
      const s = owner ? manager.summaryOf(owner) : undefined;
      const agent = s ? store.agent(s.agentId) : undefined;
      return terminals.create({ owner: s?.id, cwd: s?.cwd || cwd || store.settings().defaultCwd, cols, rows, env: agent ? store.profile.env(agent, s?.env, true) : buildEnv(store.settings().env, s?.env) });
    },
    "sessions.teleport": async ({ id, cols, rows }) => {
      const s = manager.summaryOf(String(id ?? ""));
      const agent = s ? store.agent(s.agentId) : undefined;
      if (!s || !agent) throw new Error("Unknown session");
      if (!s.cloud || !s.nativeId || cloudKind(agent) !== "claude") throw new Error("Only a Claude Code cloud session can be pulled down");
      // Claude Code checks the folder is a checkout of the session's repository and loads the conversation there.
      return terminals.create({ owner: s.id, cwd: s.cwd || store.settings().defaultCwd, cols, rows, env: cloudEnv(agent, store.profile.env(agent, s.env)), run: { command: agent.command, args: ["--teleport", s.nativeId] } });
    },
    "github.status": () => githubNow(),
    "github.signIn": () =>
      github.auth.startDeviceFlow(github.clientId(), (err) => {
        if (err) console.warn(`[somnio] GitHub sign-in: ${err.message}`);
        void githubNow().then((s) => broadcast("github.changed", s));
      }),
    "github.importGh": async () => {
      await github.auth.importGh(buildEnv(store.settings().env));
      return githubNow();
    },
    "github.useToken": async ({ token }) => {
      await github.auth.useToken(String(token ?? ""), "token");
      return githubNow();
    },
    "github.signOut": () => {
      github.auth.signOut();
      return githubNow();
    },
    "github.audit": ({ limit, sessionId } = {}) => github.auditLog(Math.min(Math.max(Number(limit) || 200, 1), 2000), typeof sessionId === "string" && sessionId ? sessionId : undefined),
    "github.repos": () => githubRepos(buildEnv(store.settings().env)),
    "github.repoOf": ({ cwd }) => githubRefs.repoOf(typeof cwd === "string" ? cwd : ""),
    "github.refs": ({ refs }) => githubRefs.lookup(Array.isArray(refs) ? refs : []),
    "cloud.need": async ({ agentId, repo }) => {
      const agent = store.agent(String(agentId ?? ""));
      if (!agent) throw new Error("Unknown agent");
      return (await cloudNeed(agent, store.profile.env(agent), !!repo, relayVia())) ?? null;
    },
    "cloud.relaySetup": ({ agentId } = {}) => {
      const agents = agentId ? [store.agent(String(agentId))].filter((a) => !!a) : store.agents().filter((a) => a.enabled);
      const relayed = agents.filter((a) => cloudKind(a) === "relay");
      if (!relayed.length) throw new Error("Only an agent without a cloud of its own runs through the relay");
      return relaySetup(relayed);
    },
    "cloud.fix": async ({ agentId, need, cols, rows }) => {
      const picked = store.agent(String(agentId ?? ""));
      // A relay session's needs are Claude Code's: its fixes run with that profile.
      const agent = picked && cloudKind(picked) === "relay" ? relayClaude(store.agents()) : picked;
      if (!agent) throw new Error("Unknown agent");
      const fix = cloudFix(agent, need, need === "github" ? buildEnv(store.settings().env) : store.profile.env(agent, undefined, true));
      if (!fix) throw new Error("Nothing Somnio can run for that");
      const t = await terminals.create({ cwd: store.settings().defaultCwd, cols, rows, env: fix.env, run: { command: fix.command, args: fix.args } });
      loginTerms.set(t.id, need === "github" ? "github" : vendorOf(agent));
      return t;
    },
    "github.login": async ({ cols, rows } = {}) => {
      const env = buildEnv(store.settings().env);
      if (!resolveCommand("gh", env)) throw new Error("GitHub CLI (gh) is not installed");
      const t = await terminals.create({ cwd: store.settings().defaultCwd, cols, rows, env, run: { command: "gh", args: GH_LOGIN } });
      loginTerms.set(t.id, "github");
      return t;
    },
    "github.connect": async ({ agentId, cols, rows }) => {
      const agent = store.agent(String(agentId ?? ""));
      if (!agent) throw new Error("Unknown agent");
      // Claude Code's /web-setup hands gh's token to the user's Claude account for its cloud sessions;
      // a CLI whose cloud mode has its own screen connects repositories there (Antigravity's /projects).
      const kind = cloudKind(agent);
      const args = kind === "claude" ? ["/web-setup"] : kind === "terminal" ? cloudArgs(agent.cloud ?? [], "", undefined) : undefined;
      if (!args) throw new Error(`${agent.name} connects GitHub on its own site`);
      return terminals.create({ cwd: store.settings().defaultCwd, cols, rows, env: store.profile.env(agent, undefined, true), run: { command: agent.command, args } });
    },
    "profile.homes": () => store.profile.homes(store.agents()),
    "profile.login": async ({ agentId, cols, rows }) => {
      const agent = store.agent(agentId);
      if (!agent) throw new Error("Unknown agent");
      const login = store.profile.login(agent);
      const t = await terminals.create({ cwd: store.settings().defaultCwd, cols, rows, env: login.env, run: { command: login.command, args: login.args } });
      loginTerms.set(t.id, vendorOf(agent));
      return t;
    },
    "profile.imports": () => {
      // What is already in the library counts as brought over.
      const lib = library.get();
      const has = (kind: string, vendor: string, item: string): boolean => {
        const base = path.posix.basename(item);
        if (kind === "mcp") return lib.mcps.some((m) => m.name === cleanName(item));
        if (kind === "skills") return lib.skills.some((x) => x.name === cleanName(base) && !x.source?.startsWith("plugin:"));
        if (kind === "plugins" && vendor === "claude") return lib.plugins.some((x) => x.name === item.split("@")[0]);
        return false;
      };
      return store.profile.imports(store.agents()).map((o) => ({ ...o, present: [...new Set([...o.present, ...o.items.filter((i) => has(o.kind, o.vendor, i))])] }));
    },
    "profile.import": async ({ vendor, kind, items }) => {
      const want = Array.isArray(items) ? items.map(String) : undefined;
      // Skills, plugins and MCP servers land in the library, so every agent gets them; the rest is copied into Somnio's home.
      const lib = store.profile.librarySource(store.agents(), String(vendor), kind, want);
      if (lib) {
        const origin = `import:${vendor}`;
        if (lib.mcps) return { imported: await library.importMcps(lib.mcps, origin) };
        const imported: string[] = [];
        for (const dir of lib.dirs ?? []) {
          const r = await (kind === "skills" ? library.addSkills(dir, origin) : library.addPlugin(dir, origin)).then(() => path.basename(dir), () => undefined);
          if (r) imported.push(r);
        }
        return { imported };
      }
      const imported = store.profile.import(store.agents(), String(vendor), kind, want);
      broadcast("profile.changed", { vendor });
      return { imported };
    },
    "terminal.attach": ({ id }) => terminals.attach(id),
    "terminal.write": ({ id, data }) => terminals.write(id, data),
    "terminal.resize": ({ id, cols, rows }) => terminals.resize(id, cols, rows),
    "terminal.close": ({ id }) => terminals.close(id),
    "system.openers": () => listOpeners(),
    "system.open": async ({ path: p, with: opener }) => {
      await openPath(String(p ?? ""), typeof opener === "string" ? opener : undefined);
      if (typeof opener === "string" && opener.trim() && store.settings().opener !== opener.trim()) broadcast("settings.changed", store.saveSettings({ opener: opener.trim() }));
    },
    "files.search": ({ cwd, query, limit }) => searchFiles(path.resolve(cwd || os.homedir()), String(query ?? ""), limit),
    "files.read": ({ path: p, cwd }) => readFile(String(p ?? ""), cwd || undefined),
    "files.open": ({ path: p, cwd, reveal }) => openFile(String(p ?? ""), cwd || undefined, !!reveal),
    "art.models": (p) => art.models(!!p?.refresh),
    "art.list": () => art.list(),
    "art.generate": (p) => art.generate(p),
    "art.delete": ({ id }) => art.delete(String(id ?? "")),
    "art.open": ({ id, reveal }) => art.open(String(id ?? ""), !!reveal, (file, r) => openFile(file, undefined, r)),
    "files.image": ({ path: p, cwd }) => readImage(String(p ?? ""), cwd || undefined),
    "artifacts.list": (p) => artifacts.list(p?.sessionId),
    "artifacts.get": ({ id, version }) => artifacts.get(id, version),
    "artifacts.delete": ({ id }) => artifacts.delete(id),
    "fs.list": async ({ path: p }) => {
      const target = path.resolve(p || os.homedir());
      const entries = await fsp.readdir(target, { withFileTypes: true }).catch(() => []);
      const parent = path.dirname(target);
      return {
        path: target,
        parent: parent === target ? null : parent,
        entries: entries
          .filter((e) => !e.name.startsWith("."))
          .map((e) => ({ name: e.name, path: path.join(target, e.name), isDir: e.isDirectory() }))
          .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name)),
      };
    },
  };

  const broadcastChanges = ({ changed, removed }: { changed: unknown[]; removed: string[] }) => {
    // A first scan, or a big rescan, would flood every client with thousands of rows it never shows.
    // Removed ids still go out, so a client drops a session it has open.
    if (changed.length + removed.length > 100) return broadcast("sessions.invalidated", { removed });
    for (const s of changed) broadcast("session.summary", s as never);
    for (const id of removed) broadcast("session.removed", { id });
  };

  const webDir = opts.webDir && fs.existsSync(path.join(opts.webDir, "index.html")) ? opts.webDir : undefined;
  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === GIT_PATH || url.pathname.startsWith(`${GIT_PATH}/`)) {
      await github.gateway.handle(req, res, url.pathname).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    if (url.pathname === MCP_PATH) {
      await mcp.handleHttp(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    if (url.pathname.startsWith("/art/")) {
      // Gallery media for <img>/<video>/<audio>: the token rides in the query, as on /ws.
      // Gallery names are plain ASCII, so no decoding is needed (and a bad escape can't throw).
      const file = opts.token && url.searchParams.get("token") !== opts.token ? undefined : art.filePath(url.pathname.slice(5));
      if (!file) {
        res.writeHead(404);
        res.end();
        return;
      }
      serveFile(req, res, file, ART_MIME[path.extname(file).slice(1)] ?? "application/octet-stream");
      return;
    }
    if (url.pathname.startsWith("/a/")) {
      const store = /^\/a\/(art_[a-z0-9]{16})\/storage$/.exec(url.pathname);
      if (store && req.method === "POST") await saveArtifactStorage(store[1]!, req, res);
      else await serveArtifact(url.pathname, res);
      return;
    }
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: VERSION }));
      return;
    }
    if (!webDir) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Somnio server is running. Build the web UI (npm run build) to serve it here.");
      return;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("Bad request");
      return;
    }
    let file = path.join(webDir, rel);
    if (!file.startsWith(webDir) || !rel || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(webDir, "index.html");
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": file.endsWith("index.html") ? "no-cache" : "max-age=31536000" });
    fs.createReadStream(file).pipe(res);
  });

  /**
   * /a/<id>/ (latest) or /a/<id>/<version>/. Agent-written pages run in a sandbox (an opaque
   * origin, also when opened in a browser tab), so they can reach neither the app nor the RPC socket.
   */
  const serveArtifact = async (pathname: string, res: http.ServerResponse) => {
    const m = /^\/a\/(art_[a-z0-9]{16})\/(?:(\d+)\/)?$/.exec(pathname);
    const meta = m ? artifacts.meta(m[1]!) : undefined;
    if (!m || !meta) {
      // /a/<id> without the slash still opens it.
      if (/^\/a\/art_[a-z0-9]{16}$/.test(pathname)) res.writeHead(308, { location: `${pathname}/` }).end();
      else res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    try {
      const a = await artifacts.get(meta.id, m[2] ? Number(m[2]) : undefined);
      const page = artifactPage(a.meta, a.content, await artifacts.storage(a.meta.id));
      res.writeHead(200, {
        "content-type": page.type,
        "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      res.end(page.body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    }
  };

  /**
   * An artifact page saves its storage snapshot here: a plain POST (text/plain), which its opaque origin
   * may send without CORS. The page learns nothing back; the next load inlines what was saved.
   */
  const saveArtifactStorage = async (id: string, req: http.IncomingMessage, res: http.ServerResponse) => {
    // Only artifact pages (sandboxed, so their origin is "null") or non-browser clients; never another site.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== "null") {
      req.resume();
      res.writeHead(403, { "content-type": "text/plain" }).end("Forbidden");
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        // Past the limit the rest is read and dropped, so the client still gets its answer.
        if (size <= MAX_ARTIFACT_STORAGE + 64 * 1024) chunks.push(chunk as Buffer);
      }
      if (size > MAX_ARTIFACT_STORAGE + 64 * 1024) throw new Error("Too large");
      await artifacts.saveStorage(id, JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(204).end();
    } catch {
      if (!res.headersSent) res.writeHead(400, { "content-type": "text/plain" }).end("Bad request");
    }
  };

  const trustedOrigin = (origin: string | undefined, host: string | undefined): boolean => {
    if (origin === undefined) return true; // Not a browser.
    try {
      const o = new URL(origin);
      // The page this server served, or the dev UI (Vite on 5317) on this machine; other local services don't count.
      // A name other than localhost must be an IP literal: a name could be rebound to this machine.
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(o.hostname);
      if (loopback && o.port === DEV_UI_PORT) return true;
      return o.host === host && (loopback || isIP(o.hostname.replace(/^\[|\]$/g, "")) !== 0);
    } catch {
      return false;
    }
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // A sandboxed page (an artifact, an HTML block in a chat) has the opaque origin "null": it never drives the app.
    // Without a token, neither does another site: only the page this server (or a local dev server) served.
    const origin = req.headers.origin;
    if (url.pathname !== "/ws" || origin === "null" || (!opts.token && !trustedOrigin(origin, req.headers.host)) || (opts.token && url.searchParams.get("token") !== opts.token)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    ws.on("message", async (raw) => {
      let frame: ClientFrame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      // Any valid JSON can arrive here: only a frame with an id and a string method is dispatched.
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
      const id = (frame as { id?: unknown }).id;
      if (typeof id !== "number" && typeof id !== "string") return;
      try {
        const handler = typeof frame.method === "string" && Object.hasOwn(handlers, frame.method) ? (handlers[frame.method] as (p: unknown) => unknown) : undefined;
        if (!handler) throw new Error(`Unknown method ${String(frame.method)}`);
        const result = await handler(frame.params);
        ws.send(JSON.stringify({ id: frame.id, result: result ?? null }));
      } catch (e: any) {
        ws.send(JSON.stringify({ id: frame.id, error: { message: e?.message ?? String(e), ...(typeof e?.code === "string" ? { code: e.code } : {}) } }));
      }
    });
  });

  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, opts.host ?? "127.0.0.1", () => {
        httpServer.off("error", reject);
        resolve();
      });
    });
  try {
    await listen(opts.port ?? 0);
  } catch (e: any) {
    if (!opts.portFallback || e?.code !== "EADDRINUSE") throw e;
    // The port is the page's origin, and with it the page's saved state: give a previous run that is
    // still shutting down (a restart, an update) a few seconds to free it before taking any free port.
    let bound = false;
    for (let i = 0; i < 10 && !bound; i++) {
      await new Promise((r) => setTimeout(r, 500));
      bound = await listen(opts.port ?? 0).then(
        () => true,
        (err: any) => {
          if (err?.code !== "EADDRINUSE") throw err;
          return false;
        },
      );
    }
    if (!bound) await listen(0);
  }
  const port = (httpServer.address() as { port: number }).port;
  const loopback = !opts.host || ["0.0.0.0", "::", "localhost"].includes(opts.host) ? "127.0.0.1" : opts.host;
  mcp.url = `http://${loopback.includes(":") ? `[${loopback}]` : loopback}:${port}${MCP_PATH}`;

  // Cloud sessions that went on while Somnio was closed are followed again.
  manager.resumeCloud();
  manager.watchCloudChildren();

  const scan = () => void manager.refreshHistory().then(broadcastChanges, (e) => console.warn(`[somnio] history scan: ${e?.message ?? e}`));
  scan();
  const rescan = setInterval(scan, 60_000);
  rescan.unref();
  // App start: the council's list is built once the app has settled (lists from the last launch come from disk).
  const warmCouncil = setTimeout(() => {
    if (store.settings().council?.enabled) void councilModels.get().catch(() => undefined);
  }, 15_000);
  warmCouncil.unref();

  return {
    url: `http://${opts.host && opts.host !== "0.0.0.0" ? opts.host : "127.0.0.1"}:${port}`,
    port,
    manager,
    store,
    swarm,
    async close() {
      clearInterval(rescan);
      clearTimeout(warmCouncil);
      inbox.stop();
      scheduler.stop();
      council.shutdown();
      art.close();
      github.dispose();
      terminals.shutdown();
      swarm.shutdown();
      memory.stop();
      await manager.shutdown();
      for (const ws of clients) ws.close();
      wss.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    },
  };
}
