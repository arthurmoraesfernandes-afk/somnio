import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { GithubAccount, GithubDeviceCode } from "@somnio/protocol";

import { resolveCommand } from "./proc.js";

/**
 * Somnio's own GitHub sign-in, held once for every agent. The token lives in Somnio's data folder
 * (never in a vendor home), encrypted with the OS keychain when the desktop app offers it
 * (Electron safeStorage), otherwise in a file only this user can read.
 */

/** Encrypts secrets at rest; the desktop app passes Electron's safeStorage. */
export interface SecretProtector {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

/** Somnio's GitHub OAuth app (device flow). Empty until one is registered; settings or SOMNIO_GITHUB_CLIENT_ID override it. */
export const SOMNIO_GITHUB_CLIENT_ID = "";
export const GITHUB_SCOPES = ["repo", "workflow", "read:org"];

export type Fetch = typeof fetch;

interface Stored {
  account: Omit<GithubAccount, "encrypted">;
  token: string;
}

export interface GithubAuthOptions {
  dataDir: string;
  protector?: SecretProtector;
  fetch?: Fetch;
  /** https://github.com, overridable for tests. */
  webBase?: string;
  /** https://api.github.com, overridable for tests. */
  apiBase?: string;
  onChange?: () => void;
}

export class GithubAuth {
  private stored: Stored | null = null;
  private loaded = false;
  private pending: { cancel: () => void } | null = null;
  readonly apiBase: string;
  readonly webBase: string;
  private readonly fetch: Fetch;

  constructor(private readonly opts: GithubAuthOptions) {
    this.apiBase = (opts.apiBase ?? "https://api.github.com").replace(/\/$/, "");
    this.webBase = (opts.webBase ?? "https://github.com").replace(/\/$/, "");
    this.fetch = opts.fetch ?? fetch;
  }

  private get dir(): string {
    return path.join(this.opts.dataDir, "github");
  }

  private file(encrypted: boolean): string {
    return path.join(this.dir, encrypted ? "credentials.bin" : "credentials.json");
  }

  private encrypting(): boolean {
    try {
      return !!this.opts.protector?.available();
    } catch {
      return false;
    }
  }

  private load(): Stored | null {
    if (this.loaded) return this.stored;
    this.loaded = true;
    try {
      const bin = this.file(true);
      if (fs.existsSync(bin) && this.encrypting()) this.stored = JSON.parse(this.opts.protector!.decrypt(fs.readFileSync(bin)));
      else if (fs.existsSync(this.file(false))) this.stored = JSON.parse(fs.readFileSync(this.file(false), "utf8"));
    } catch {
      this.stored = null;
    }
    if (this.stored && (typeof this.stored.token !== "string" || !this.stored.account?.login)) this.stored = null;
    return this.stored;
  }

  private save(next: Stored | null): void {
    this.stored = next;
    this.loaded = true;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const enc of [true, false]) fs.rmSync(this.file(enc), { force: true });
    if (next) {
      const enc = this.encrypting();
      const data = enc ? this.opts.protector!.encrypt(JSON.stringify(next)) : JSON.stringify(next);
      // Created with owner-only permissions (Windows ignores the mode; the data folder is per-user there).
      fs.writeFileSync(this.file(enc), data, { mode: 0o600 });
    }
    this.opts.onChange?.();
  }

  account(): GithubAccount | undefined {
    const s = this.load();
    return s ? { ...s.account, encrypted: fs.existsSync(this.file(true)) } : undefined;
  }

  /** The token sessions and Somnio's GitHub tools use; undefined while signed out. */
  token(): string | undefined {
    return this.load()?.token;
  }

  /** Checks a token with GitHub and keeps it. */
  async useToken(token: string, source: GithubAccount["source"]): Promise<GithubAccount> {
    token = token.trim();
    if (!token) throw new Error("Empty token");
    const res = await this.fetch(`${this.apiBase}/user`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "Somnio" } });
    if (!res.ok) throw new Error(res.status === 401 ? "GitHub rejected the token" : `GitHub answered ${res.status}`);
    const user = (await res.json()) as { login?: string };
    if (!user.login) throw new Error("GitHub did not name the account");
    const scopes = res.headers.get("x-oauth-scopes")?.split(",").map((x) => x.trim()).filter(Boolean);
    this.save({ token, account: { login: user.login, source, scopes, at: Date.now() } });
    return this.account()!;
  }

  /** Copies the gh CLI's own login (`gh auth token`). */
  async importGh(env: Record<string, string>): Promise<GithubAccount> {
    const gh = resolveCommand("gh", env);
    if (!gh) throw new Error("GitHub CLI (gh) is not installed");
    const token = await new Promise<string>((resolve, reject) =>
      execFile(gh, ["auth", "token", "--hostname", "github.com"], { env, timeout: 15000, windowsHide: true }, (err, stdout) => (err ? reject(new Error("gh is not signed in to github.com")) : resolve(String(stdout).trim()))),
    );
    return this.useToken(token, "gh");
  }

  signOut(): void {
    this.pending?.cancel();
    this.pending = null;
    this.save(null);
  }

  /**
   * GitHub's device flow: answers with the code the person enters at github.com/login/device,
   * then polls in the background until it is entered, refused or expires.
   */
  async startDeviceFlow(clientId: string, done?: (err?: Error) => void): Promise<GithubDeviceCode> {
    if (!clientId) throw new Error("No GitHub OAuth client is configured");
    this.pending?.cancel();
    const form = (body: Record<string, string>) => ({ method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "Somnio" }, body: new URLSearchParams(body).toString() });
    const res = await this.fetch(`${this.webBase}/login/device/code`, form({ client_id: clientId, scope: GITHUB_SCOPES.join(" ") }));
    const code = (await res.json().catch(() => ({}))) as { device_code?: string; user_code?: string; verification_uri?: string; expires_in?: number; interval?: number; error_description?: string };
    if (!res.ok || !code.device_code || !code.user_code) throw new Error(code.error_description || `GitHub answered ${res.status}`);
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = {
      cancel: () => {
        cancelled = true;
        if (timer) clearTimeout(timer);
      },
    };
    this.pending = pending;
    const deadline = Date.now() + (code.expires_in ?? 900) * 1000;
    let interval = Math.max(code.interval ?? 5, 1) * 1000;
    const finish = (err?: Error) => {
      if (this.pending === pending) this.pending = null;
      done?.(err);
    };
    const poll = async (): Promise<void> => {
      if (cancelled) return;
      if (Date.now() > deadline) return finish(new Error("The GitHub code expired"));
      try {
        const r = await this.fetch(`${this.webBase}/login/oauth/access_token`, form({ client_id: clientId, device_code: code.device_code!, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }));
        const a = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string; interval?: number; error_description?: string };
        if (cancelled) return;
        if (a.access_token) {
          await this.useToken(a.access_token, "device");
          return finish();
        }
        if (a.error === "slow_down") interval = (a.interval ?? interval / 1000 + 5) * 1000;
        else if (a.error && a.error !== "authorization_pending") return finish(new Error(a.error_description || a.error));
      } catch (e) {
        if (cancelled) return;
        return finish(e instanceof Error ? e : new Error(String(e)));
      }
      timer = setTimeout(() => void poll(), interval);
    };
    timer = setTimeout(() => void poll(), interval);
    return { userCode: code.user_code, verificationUri: code.verification_uri ?? `${this.webBase}/login/device`, expiresIn: code.expires_in ?? 900 };
  }

  dispose(): void {
    this.pending?.cancel();
  }
}
