import { useEffect, useState, useSyncExternalStore } from "react";

/** Bridge the Electron preload exposes; absent when the UI runs in a browser. */
export interface DesktopBridge {
  platform: string;
  pathForFile?: (file: File) => string;
  updateReady?: () => Promise<string | null>;
  onUpdateReady?: (cb: (version: string | null) => void) => () => void;
  installUpdate?: () => Promise<void>;
  appVersion?: () => Promise<string>;
  updateStatus?: () => Promise<UpdateStatus>;
  checkForUpdates?: () => Promise<UpdateStatus>;
  onUpdateStatus?: (cb: (status: UpdateStatus) => void) => () => void;
  setAttention?: (count: number) => void;
  focus?: () => void;
  applyShell?: (opts: { quickEntry?: string; closeToTray?: boolean; minimizeToTray?: boolean }) => Promise<{ quickEntry: boolean }>;
  openMain?: (view: "new" | { session: string }) => void;
  hideQuick?: () => void;
  pickFolder?: (start?: string) => Promise<string | null>;
  onNavigate?: (cb: (view: "new" | { session: string }) => void) => () => void;
  onQuickShown?: (cb: () => void) => () => void;
  browser?: BrowserBridge;
}

/** What the desktop app's updater is doing. */
export interface UpdateStatus {
  state: "idle" | "checking" | "current" | "downloading" | "ready" | "error" | "unavailable";
  version?: string;
  percent?: number;
}

export interface BrowserTabState {
  id: string;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  /** Session that opened or picked the tab; absent for the user's own tabs. */
  owner?: string;
}

export interface BrowserState {
  open: boolean;
  active?: string;
  tabs: BrowserTabState[];
}

export type BrowserCommand =
  | { kind: "open" | "close" | "toggle" | "new" }
  | { kind: "select" | "closeTab" | "back" | "forward" | "reload" | "stop"; id: string }
  | { kind: "navigate"; id?: string; url: string };

/** The built-in browser, run by the desktop app's main process. */
export interface BrowserBridge {
  state: () => Promise<BrowserState | null>;
  onState: (cb: (state: BrowserState) => void) => () => void;
  setBounds: (rect: { x: number; y: number; width: number; height: number } | null) => void;
  command: (cmd: BrowserCommand) => Promise<void>;
}

export const desktop = (window as unknown as { somnioDesktop?: DesktopBridge }).somnioDesktop;

const CLOSED: BrowserState = { open: false, tabs: [] };
let browserState = CLOSED;
const browserListeners = new Set<() => void>();
if (desktop?.browser) {
  const take = (s: BrowserState | null) => {
    browserState = s ?? CLOSED;
    for (const l of browserListeners) l();
  };
  desktop.browser.onState(take);
  void desktop.browser.state().then(take, () => {});
}

/** The built-in browser's tabs and whether its pane is open (closed outside the desktop app). */
export function useBrowser(): BrowserState {
  return useSyncExternalStore(
    (l) => {
      browserListeners.add(l);
      return () => browserListeners.delete(l);
    },
    () => browserState,
  );
}

export function browserCommand(cmd: BrowserCommand): void {
  void desktop?.browser?.command(cmd).catch(() => {});
}

/** Version of a downloaded update waiting for a restart, or null. */
export function useUpdateReady(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!desktop?.onUpdateReady) return;
    const off = desktop.onUpdateReady(setVersion);
    void desktop.updateReady?.().then((v) => v && setVersion(v), () => {});
    return off;
  }, []);
  return version;
}

/** The desktop app's version and its updater's status; both undefined outside the desktop app. */
export function useAppUpdate(): { version?: string; status?: UpdateStatus } {
  const [version, setVersion] = useState<string>();
  const [status, setStatus] = useState<UpdateStatus>();
  useEffect(() => {
    void desktop?.appVersion?.().then(setVersion, () => {});
    if (!desktop?.onUpdateStatus) return;
    const off = desktop.onUpdateStatus(setStatus);
    void desktop.updateStatus?.().then((s) => setStatus((cur) => cur ?? s), () => {});
    return off;
  }, []);
  return { version, status };
}
