import fs from "node:fs";
import path from "node:path";

import type { GithubAuditEntry, GithubSettings, GithubStatus, SessionSummary } from "@somnio/protocol";

import { git } from "./git.js";
import { GithubAuth, SOMNIO_GITHUB_CLIENT_ID, type Fetch, type SecretProtector } from "./github-auth.js";
import { GitGateway, gitAccessEnv } from "./github-git.js";
import { hidesAny, policyFor, repoOfRemote, unrestricted, type RepoPolicy } from "./github-rules.js";

/**
 * Somnio's GitHub access in one place: the sign-in, the person's rules, the audit log, the git
 * gateway and what a local session's environment gets. The same for every vendor.
 */
export interface GithubServiceOptions {
  dataDir: string;
  settings: () => GithubSettings | undefined;
  protector?: SecretProtector;
  fetch?: Fetch;
  apiBase?: string;
  webBase?: string;
  onChange?: () => void;
}

const AUDIT_MAX = 2 * 1024 * 1024;

export class GithubService {
  readonly auth: GithubAuth;
  readonly gateway: GitGateway;
  /** The session a run token names (Somnio's MCP tokens); set by the server. */
  callerOf: (token: string) => string | undefined = () => undefined;
  /** A session's summary, for attribution and its folder. */
  sessionOf: (id: string) => SessionSummary | undefined = () => undefined;
  readonly fetch: Fetch;
  /** Somnio's HTTP origin, once the server listens (the git gateway lives under it). */
  base: () => string | undefined = () => undefined;

  constructor(private readonly opts: GithubServiceOptions) {
    this.fetch = opts.fetch ?? ((...a: Parameters<Fetch>) => fetch(...a));
    this.auth = new GithubAuth({ dataDir: opts.dataDir, protector: opts.protector, fetch: this.fetch, apiBase: opts.apiBase, webBase: opts.webBase, onChange: opts.onChange });
    this.gateway = new GitGateway({
      callerOf: (t) => this.callerOf(t),
      token: () => this.auth.token(),
      policy: (repo) => this.policy(repo),
      webBase: this.auth.webBase,
      audit: (e) => this.audit(e),
      api: (method, route) => this.api(method, route),
    });
  }

  settings(): GithubSettings {
    return this.opts.settings() ?? {};
  }

  clientId(): string {
    return this.settings().clientId?.trim() || process.env.SOMNIO_GITHUB_CLIENT_ID?.trim() || SOMNIO_GITHUB_CLIENT_ID;
  }

  /** Somnio's part of github.status. */
  status(): Pick<GithubStatus, "somnio" | "deviceFlow"> {
    return { somnio: this.auth.account(), deviceFlow: !!this.clientId() || undefined };
  }

  policy(repo: string): RepoPolicy {
    return policyFor(this.settings().rules, repo);
  }

  /** No rule limits anything, so calls Somnio can't tie to one repository may go. */
  unrestricted(): boolean {
    return unrestricted(this.settings().rules);
  }

  /** Some repository is hidden, so reads Somnio can't tie to one repository may not go. */
  hidesAny(): boolean {
    return hidesAny(this.settings().rules);
  }

  /**
   * What a local session's process gets: git's URL rewrite to Somnio's gateway, and GH_TOKEN
   * for gh. Nothing while signed out or turned off; variables the person set themselves win.
   * GH_TOKEN is the real token, outside every rule, so it is left out while any rule limits
   * anything, whatever the ghToken setting says.
   */
  ghTokenOn(): boolean {
    return this.settings().ghToken !== false && this.unrestricted();
  }

  /** What a local session's process gets (see ghTokenOn for GH_TOKEN). */
  sessionEnv(env: Record<string, string>, base: string | undefined, runToken: string | undefined): Record<string, string> {
    const token = this.auth.token();
    const s = this.settings();
    if (!token || s.sessions === false || !base || !runToken) return {};
    const out = gitAccessEnv(env, base, runToken);
    if (this.ghTokenOn() && !env.GH_TOKEN && !env.GITHUB_TOKEN) out.GH_TOKEN = token;
    return out;
  }

  private get auditFile(): string {
    return path.join(this.opts.dataDir, "github", "audit.jsonl");
  }

  audit(e: Omit<GithubAuditEntry, "at" | "agentId"> & { agentId?: string }): void {
    const entry: GithubAuditEntry = { at: Date.now(), ...e, agentId: e.agentId ?? (e.sessionId ? this.sessionOf(e.sessionId)?.agentId : undefined) };
    try {
      fs.mkdirSync(path.dirname(this.auditFile), { recursive: true, mode: 0o700 });
      // One older file is kept when the log grows past its size.
      if ((fs.statSync(this.auditFile, { throwIfNoEntry: false })?.size ?? 0) > AUDIT_MAX) fs.renameSync(this.auditFile, `${this.auditFile}.1`);
      fs.appendFileSync(this.auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      /* the log never blocks the action */
    }
  }

  auditLog(limit = 200, sessionId?: string): GithubAuditEntry[] {
    let text = "";
    try {
      text = fs.readFileSync(this.auditFile, "utf8");
    } catch {
      return [];
    }
    const out: GithubAuditEntry[] = [];
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      if (!lines[i]) continue;
      try {
        const e = JSON.parse(lines[i]) as GithubAuditEntry;
        if (!sessionId || e.sessionId === sessionId) out.push(e);
      } catch {
        /* a torn line */
      }
    }
    return out;
  }

  /** owner/name of the folder's GitHub remote (origin first). */
  async repoOf(cwd: string | undefined): Promise<string | undefined> {
    if (!cwd) return undefined;
    try {
      const remotes = (await git(cwd, ["remote", "-v"], { timeout: 5000 })).split(/\r?\n/);
      const urls = remotes.map((l) => l.split(/\s+/)).filter((p) => p.length >= 2);
      const pick = urls.find((p) => p[0] === "origin") ?? urls[0];
      return pick ? repoOfRemote(pick[1]) : undefined;
    } catch {
      return undefined;
    }
  }

  /** A GitHub REST call with Somnio's token. Errors carry GitHub's message. */
  async api<T = any>(method: string, route: string, body?: unknown, opts: { raw?: boolean; accept?: string; noRedirect?: boolean } = {}): Promise<T> {
    const token = this.auth.token();
    if (!token) throw new Error("Somnio is not signed in to GitHub");
    const url = /^https?:\/\//.test(route) ? route : `${this.auth.apiBase}${route.startsWith("/") ? "" : "/"}${route}`;
    const res = await this.fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: opts.accept ?? "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "Somnio", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: opts.noRedirect ? "manual" : "follow",
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        const j = JSON.parse(text);
        msg = [j.message, ...(Array.isArray(j.errors) ? j.errors.map((x: any) => x?.message ?? x?.code ?? JSON.stringify(x)) : [])].filter(Boolean).join(": ");
      } catch {
        /* plain text */
      }
      throw new Error(`GitHub ${res.status}: ${msg.slice(0, 500) || res.statusText}`);
    }
    if (opts.raw) return text as T;
    return (text ? JSON.parse(text) : undefined) as T;
  }

  dispose(): void {
    this.auth.dispose();
  }
}
