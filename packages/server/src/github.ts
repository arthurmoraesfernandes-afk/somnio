import { execFile } from "node:child_process";

import type { GithubStatus } from "@somnio/protocol";

import { resolveCommand } from "./proc.js";

/** gh's answer to `auth status --json hosts`, reduced to the active github.com account. */
export function parseGhStatus(json: string): Omit<GithubStatus, "installed"> {
  try {
    const hosts = (JSON.parse(json) as { hosts?: Record<string, { state?: string; active?: boolean; login?: string; host?: string }[]> }).hosts ?? {};
    const all = Object.entries(hosts).flatMap(([host, list]) => (Array.isArray(list) ? list.map((a) => ({ ...a, host: a.host || host })) : []));
    const ok = all.filter((a) => a.state === "success" && a.login);
    const pick = ok.find((a) => a.active && a.host === "github.com") ?? ok.find((a) => a.active) ?? ok[0];
    return pick ? { login: pick.login, host: pick.host } : {};
  } catch {
    return {};
  }
}

/** The GitHub account gh is signed in to on this machine (gh keeps its own credentials). */
export function githubStatus(env: Record<string, string>): Promise<GithubStatus> {
  const gh = resolveCommand("gh", env);
  if (!gh) return Promise.resolve({ installed: false });
  return new Promise((resolve) => {
    execFile(gh, ["auth", "status", "--json", "hosts"], { env, timeout: 15000, windowsHide: true }, (_err, stdout) => resolve({ installed: true, ...parseGhStatus(String(stdout)) }));
  });
}

/** gh's own sign-in: it opens the browser (or shows a device code) and sets git up to use it. */
export const GH_LOGIN = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"];
