import { useEffect, useSyncExternalStore } from "react";

import type { GitPullRequest } from "@somnio/protocol";

import { rpc } from "./rpc";
import { useStore } from "./store";

/**
 * The pull requests of Teams' threads, by thread id: one copy for the Team pane and the session
 * list, so both show a thread in the same state. Read per Team when a view first needs it, when a
 * thread's turn starts or ends, and every minute while the window is visible.
 */
type Prs = Record<string, GitPullRequest>;
const NONE: Prs = {};
const byTeam = new Map<string, Prs>();
let merged: Prs = NONE;
const listeners = new Set<() => void>();
const loading = new Map<string, Promise<void>>();
const loadedAt = new Map<string, number>();

function load(team: string): Promise<void> {
  let p = loading.get(team);
  if (!p) {
    p = rpc
      .call("team.prs", { id: team })
      .then(
        (r) => {
          byTeam.set(team, r);
          loadedAt.set(team, Date.now());
          merged = Object.assign({}, ...byTeam.values());
          listeners.forEach((l) => l());
        },
        () => undefined,
      )
      .finally(() => loading.delete(team));
    loading.set(team, p);
  }
  return p;
}

const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

/** teams: each Team's lead id with a signature of its threads (ids and statuses); a changed signature reads again. */
export function useTeamPrs(teams: Record<string, string>): Prs {
  const connected = useStore((s) => s.connected);
  const key = Object.entries(teams)
    .map(([id, sig]) => `${id}=${sig}`)
    .sort()
    .join("\n");
  useEffect(() => {
    if (!connected || !key) return;
    const ids = Object.keys(teams);
    const run = (minAge: number) => {
      if (document.visibilityState === "hidden") return;
      for (const id of ids) if (Date.now() - (loadedAt.get(id) ?? 0) >= minAge) void load(id);
    };
    // A burst of session events (a turn ending, several threads starting) is one read.
    const first = setTimeout(() => run(0), 300);
    const every = setInterval(() => run(30_000), 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [connected, key]);
  return useSyncExternalStore(subscribe, () => merged);
}

/** What a thread's pull request lookup depends on. */
export const threadSig = (t: { id: string; status: string; archived?: boolean; cwd: string; cloud?: { branch?: string } }): string => `${t.id}:${t.status}:${t.archived ? 1 : 0}:${t.cloud?.branch ?? ""}:${t.cwd}`;
