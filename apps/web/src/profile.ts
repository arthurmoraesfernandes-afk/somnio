import { useSyncExternalStore } from "react";

import type { AgentProfile, GithubStatus, TerminalInfo, VendorHome } from "@somnio/protocol";

import { rpc } from "./rpc";
import { act } from "./store";

/** Each CLI's Somnio home and sign-in state, and the sign-in terminal on screen. */
interface ProfileState {
  homes: VendorHome[] | null;
  /** agentId "github": gh's own sign-in. */
  login: { terminal: string; agentId: string } | null;
  github: GithubStatus | null;
}

let state: ProfileState = { homes: null, login: null, github: null };
const listeners = new Set<() => void>();
function set(p: Partial<ProfileState>): void {
  state = { ...state, ...p };
  listeners.forEach((l) => l());
}

export function useProfile<T>(selector: (s: ProfileState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => selector(state),
  );
}

let loading: Promise<void> | null = null;
export function loadHomes(): Promise<void> {
  loading ??= rpc
    .call("profile.homes")
    .then((homes) => set({ homes }), () => undefined)
    .finally(() => (loading = null));
  return loading;
}

rpc.onStatus((connected) => {
  if (connected) void loadHomes();
});
rpc.on((event) => {
  if (event === "profile.changed" || event === "agents.changed") void loadHomes();
});

/** The home of the CLI a profile runs. */
export function homeOf(agentId: string): VendorHome | undefined {
  return state.homes?.find((h) => h.agentIds.includes(agentId));
}

export function useHome(agentId: string | undefined): VendorHome | undefined {
  return useProfile((s) => (agentId ? s.homes?.find((h) => h.agentIds.includes(agentId)) : undefined));
}

/** Opens the CLI's own sign-in in a terminal, in its Somnio home. */
export async function startLogin(agent: AgentProfile): Promise<void> {
  const t = await act(rpc.call("profile.login", { agentId: agent.id, cols: 100, rows: 28 }));
  if (t) set({ login: { terminal: t.id, agentId: agent.id } });
}

/** Shows a sign-in style terminal (gh's sign-in, a vendor's GitHub connection) over the app. */
export async function openSignInTerminal(started: Promise<TerminalInfo>, agentId: string): Promise<void> {
  const t = await act(started);
  if (t) set({ login: { terminal: t.id, agentId } });
}

export function loadGithub(): void {
  void rpc.call("github.status").then((github) => set({ github }), () => set({ github: { installed: false } }));
}

export function closeLogin(): void {
  const l = state.login;
  set({ login: null });
  if (l) void rpc.call("terminal.close", { id: l.terminal }).catch(() => undefined);
  void loadHomes();
  if (l?.agentId === "github") loadGithub();
}

rpc.on((event, data: any) => {
  if (event === "github.changed") set({ github: data });
  // The sign-in finished: the terminal stays open a moment so its last lines can be read.
  if (event === "terminal.exit" && state.login?.terminal === data.id) {
    const id = data.id;
    if (state.login?.agentId === "github") loadGithub();
    setTimeout(() => state.login?.terminal === id && set({ login: null }), 1500);
  }
});
