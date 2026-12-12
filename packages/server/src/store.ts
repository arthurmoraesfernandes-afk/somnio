import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { sameFolder, type AgentProfile, type AppSettings, type SessionOptions, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { ANTIGRAVITY_CLOUD, ANTIGRAVITY_CLOUD_V1, BUILTIN_AGENTS, defaultSettings } from "./defaults.js";
import { SomnioProfile } from "./profile.js";

interface ConfigFile {
  version: 1;
  agents: AgentProfile[];
  settings: AppSettings;
  /** Builtin ids the user deleted on purpose. */
  removedBuiltins?: string[];
  /** History entries the user deleted from Somnio (vendor files are left alone). */
  hiddenHistory?: string[];
}

export interface StoredSession {
  summary: SessionSummary;
  items: TranscriptItem[];
  options?: SessionOptions;
  /** Source of a fork that has no native id of its own yet. */
  forkOf?: string;
  /** A first prompt that was never sent. */
  draft?: { id?: string; text: string; images?: import("@somnio/protocol").ImageAttachment[] };
  /** A history session pinned or renamed before it was opened: its transcript still lives in vendor history. */
  unloaded?: boolean;
}

/** Plain JSON persistence under the data dir. Writes are atomic (temp file + rename). */
export class Store {
  private config: ConfigFile;
  private timers = new Map<string, NodeJS.Timeout>();
  private writes = new Map<string, () => unknown>();
  /** Bumped on delete, so a pending write or retry for a deleted session never recreates its file. */
  private epochs = new Map<string, number>();
  /** Latest write issued per session, so an older write's retry never overwrites a newer record. */
  private revs = new Map<string, number>();
  private revSeq = 0;
  private hidden: Set<string>;

  /** Generated once per data folder and kept there: identifies this backend to clients. */
  readonly instanceId: string;
  /** Somnio's own home for each vendor CLI, and the environment agents run with. */
  readonly profile: SomnioProfile;

  constructor(readonly dataDir: string) {
    // Settings hold API keys and env overrides, sessions hold transcripts: owner-only on shared machines.
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(dataDir, 0o700);
      } catch {
        // A folder we can't chmod (not ours) keeps its permissions.
      }
    }
    fs.mkdirSync(path.join(dataDir, "sessions"), { recursive: true });
    this.instanceId = loadInstanceId(path.join(dataDir, "instance-id"));
    this.config = this.readConfig();
    this.hidden = new Set(this.config.hiddenHistory ?? []);
    this.profile = new SomnioProfile(dataDir, () => this.config.settings);
  }

  private get configPath(): string {
    return path.join(this.dataDir, "config.json");
  }

  private readConfig(): ConfigFile {
    let raw: Partial<ConfigFile> = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.configPath, "utf8"));
    } catch {
      /* first run */
    }
    const removed = new Set(raw.removedBuiltins ?? []);
    const agents = [...(raw.agents ?? [])];
    for (const b of BUILTIN_AGENTS) {
      const have = agents.find((a) => a.id === b.id);
      if (have && !have.glyph) have.glyph = b.glyph;
      if (have && have.builtin && !have.historyFormat && b.historyFormat) have.historyFormat = b.historyFormat;
      // A catalog added to a builtin after the profile was saved; one the user cleared keeps its headers and stays cleared.
      if (have && have.builtin && have.modelsUrl === undefined && have.modelsHeaders === undefined && b.modelsUrl) Object.assign(have, { modelsUrl: b.modelsUrl, modelsHeaders: b.modelsHeaders });
      // Cloud arguments from before conversations could be reopened by id, unless the user changed them.
      if (have && have.builtin && b.id === "antigravity" && JSON.stringify(have.cloud) === JSON.stringify(ANTIGRAVITY_CLOUD_V1)) have.cloud = [...ANTIGRAVITY_CLOUD];
      if (removed.has(b.id) || have) continue;
      agents.push({ ...b });
    }
    const settings = { ...defaultSettings(), ...(raw.settings ?? {}) };
    // Older builds kept one folder twice when written with different separators.
    if (Array.isArray(settings.recentCwds)) settings.recentCwds = settings.recentCwds.filter((c, i, all) => typeof c === "string" && all.findIndex((d) => typeof d === "string" && sameFolder(c, d)) === i);
    return { version: 1, agents, settings, removedBuiltins: [...removed], hiddenHistory: raw.hiddenHistory ?? [] };
  }

  private saveConfig(): void {
    writeAtomic(this.configPath, JSON.stringify(this.config, null, 2));
  }

  agents(): AgentProfile[] {
    return this.config.agents.map((a) => ({ ...a }));
  }

  agent(id: string): AgentProfile | undefined {
    const a = this.config.agents.find((x) => x.id === id);
    return a ? { ...a } : undefined;
  }

  saveAgent(profile: AgentProfile): AgentProfile[] {
    const clean: AgentProfile = {
      ...profile,
      id: profile.id.trim(),
      name: profile.name.trim() || profile.id,
      args: (profile.args ?? []).filter((a) => a !== ""),
      env: profile.env ?? {},
    };
    if (!clean.id) throw new Error("Agent id is required");
    const i = this.config.agents.findIndex((a) => a.id === clean.id);
    if (i >= 0) this.config.agents[i] = clean;
    else this.config.agents.push(clean);
    this.config.removedBuiltins = (this.config.removedBuiltins ?? []).filter((x) => x !== clean.id);
    this.saveConfig();
    return this.agents();
  }

  deleteAgent(id: string): AgentProfile[] {
    this.config.agents = this.config.agents.filter((a) => a.id !== id);
    if (BUILTIN_AGENTS.some((b) => b.id === id)) this.config.removedBuiltins = [...new Set([...(this.config.removedBuiltins ?? []), id])];
    this.saveConfig();
    return this.agents();
  }

  settings(): AppSettings {
    return { ...this.config.settings };
  }

  saveSettings(patch: Partial<AppSettings>): AppSettings {
    this.config.settings = { ...this.config.settings, ...patch };
    this.saveConfig();
    return this.settings();
  }

  isHidden(key: string): boolean {
    return this.hidden.has(key);
  }

  /** Saved before memory changes, so a failed write leaves nothing half-applied and a retry writes again. */
  hideHistory(keys: string[]): void {
    const fresh = keys.filter((k) => !this.hidden.has(k));
    if (!fresh.length) return;
    const next = [...this.hidden, ...fresh];
    const prev = this.config.hiddenHistory;
    this.config.hiddenHistory = next;
    try {
      this.saveConfig();
    } catch (e) {
      this.config.hiddenHistory = prev;
      throw e;
    }
    this.hidden = new Set(next);
  }

  private sessionPath(id: string): string {
    return path.join(this.dataDir, "sessions", `${encodeURIComponent(id)}.json`);
  }

  loadSessions(): StoredSession[] {
    const dir = path.join(this.dataDir, "sessions");
    const out: StoredSession[] = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as StoredSession;
        if (s?.summary?.id) out.push(s);
      } catch {
        /* skip corrupt */
      }
    }
    return out;
  }

  /** Debounced write of one session. */
  saveSession(id: string, get: () => StoredSession): void {
    this.writes.set(id, get);
    if (this.timers.has(id)) return;
    const epoch = this.epochs.get(id) ?? 0;
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        const fn = this.writes.get(id);
        this.writes.delete(id);
        if (fn) this.write(id, epoch, JSON.stringify(fn()));
      }, 400)
    );
  }

  /** Write unless the session was deleted since; a failed write is retried once unless a newer write superseded it. */
  private write(id: string, epoch: number, data: string, retry = true, rev = this.nextRev(id)): boolean {
    if ((this.epochs.get(id) ?? 0) !== epoch || this.revs.get(id) !== rev) return false;
    try {
      writeAtomic(this.sessionPath(id), data);
      return true;
    } catch (e) {
      if (retry) setTimeout(() => this.write(id, epoch, data, false, rev), 1000).unref();
      else console.warn(`[somnio] could not write session ${id}: ${(e as Error).message}`);
      return false;
    }
  }

  private nextRev(id: string): number {
    const rev = ++this.revSeq;
    this.revs.set(id, rev);
    return rev;
  }

  async deleteSession(id: string): Promise<void> {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    this.writes.delete(id);
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1);
    await fsp.rm(this.sessionPath(id), { force: true });
  }

  /** Write one session's pending change immediately; false when it could not be written. */
  flushSession(id: string): boolean {
    const t = this.timers.get(id);
    const fn = this.writes.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    this.writes.delete(id);
    return fn ? this.write(id, this.epochs.get(id) ?? 0, JSON.stringify(fn()), false) : true;
  }

  flush(): void {
    for (const [id, t] of this.timers) {
      clearTimeout(t);
      const fn = this.writes.get(id);
      if (fn) this.write(id, this.epochs.get(id) ?? 0, JSON.stringify(fn()), false);
    }
    this.timers.clear();
    this.writes.clear();
  }
}

export function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadInstanceId(file: string): string {
  const read = (): string | null => {
    try {
      const id = fs.readFileSync(file, "utf8").trim();
      return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : null;
    } catch {
      return null;
    }
  };
  const existing = read();
  if (existing) return existing;
  const id = randomUUID();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, id);
    try {
      // Create-if-absent: of two first starts, one links its file and the other reads the winner's.
      fs.linkSync(tmp, file);
      return id;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
    }
    const winner = read();
    if (winner) return winner;
    // Present but malformed (empty, truncated): repair it in place, then use whatever won.
    fs.renameSync(tmp, file);
    return read() ?? id;
  } catch {
    return read() ?? id;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
