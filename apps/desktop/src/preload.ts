import { contextBridge, ipcRenderer, webUtils } from "electron";

type NavView = "new" | { session: string };
// A navigation sent before the page subscribed (a window just made) is kept for the first subscriber.
let navListener: ((view: NavView) => void) | null = null;
let pendingNav: NavView | null = null;
ipcRenderer.on("somnio:navigate", (_e, view: NavView) => {
  if (navListener) navListener(view);
  else pendingNav = view;
});

contextBridge.exposeInMainWorld("somnioDesktop", {
  platform: process.platform,
  /** Where a dropped or picked file lives on disk ("" for one that has no path). */
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  /** Version of a downloaded update waiting to be installed, or null. */
  updateReady: (): Promise<string | null> => ipcRenderer.invoke("somnio:update-state"),
  onUpdateReady: (cb: (version: string | null) => void): (() => void) => {
    const listener = (_e: unknown, version: string | null) => cb(version);
    ipcRenderer.on("somnio:update-ready", listener);
    return () => ipcRenderer.removeListener("somnio:update-ready", listener);
  },
  installUpdate: (): Promise<void> => ipcRenderer.invoke("somnio:update-install"),
  /** The running app's version. */
  appVersion: (): Promise<string> => ipcRenderer.invoke("somnio:app-version"),
  /** What the updater is doing; checkForUpdates starts a check now and returns the status after it. */
  updateStatus: (): Promise<unknown> => ipcRenderer.invoke("somnio:update-status"),
  checkForUpdates: (): Promise<unknown> => ipcRenderer.invoke("somnio:update-check"),
  onUpdateStatus: (cb: (status: unknown) => void): (() => void) => {
    const listener = (_e: unknown, status: unknown) => cb(status);
    ipcRenderer.on("somnio:update-status", listener);
    return () => ipcRenderer.removeListener("somnio:update-status", listener);
  },
  /** The built-in browser: its tabs live in the main process, shown where the UI reserves space. */
  browser: {
    state: (): Promise<unknown> => ipcRenderer.invoke("somnio:browser-state"),
    onState: (cb: (state: unknown) => void): (() => void) => {
      const listener = (_e: unknown, state: unknown) => cb(state);
      ipcRenderer.on("somnio:browser-state", listener);
      return () => ipcRenderer.removeListener("somnio:browser-state", listener);
    },
    setBounds: (rect: { x: number; y: number; width: number; height: number } | null): void => ipcRenderer.send("somnio:browser-bounds", rect),
    command: (cmd: unknown): Promise<void> => ipcRenderer.invoke("somnio:browser-command", cmd),
  },
  /** Sessions waiting on the user: shown on the dock/taskbar; a rise flashes an unfocused window. */
  setAttention: (count: number): void => ipcRenderer.send("somnio:attention", count),
  /** Raise and focus the window (a clicked notification). */
  focus: (): void => ipcRenderer.send("somnio:focus"),
  /** Tray and quick-entry options; quickEntry is false when the shortcut could not be bound. */
  applyShell: (opts: { quickEntry?: string; closeToTray?: boolean; minimizeToTray?: boolean }): Promise<{ quickEntry: boolean }> => ipcRenderer.invoke("somnio:shell", opts),
  /** From the quick-entry window: show the main window on a session or the new-session page. */
  openMain: (view: "new" | { session: string }): void => ipcRenderer.send("somnio:open-main", view),
  hideQuick: (): void => ipcRenderer.send("somnio:quick-hide"),
  /** The system folder dialog; null when cancelled. */
  pickFolder: (start?: string): Promise<string | null> => ipcRenderer.invoke("somnio:pick-folder", start),
  onNavigate: (cb: (view: "new" | { session: string }) => void): (() => void) => {
    navListener = cb;
    if (pendingNav) cb(pendingNav);
    pendingNav = null;
    return () => {
      if (navListener === cb) navListener = null;
    };
  },
  onQuickShown: (cb: () => void): (() => void) => {
    const listener = () => cb();
    ipcRenderer.on("somnio:quick-shown", listener);
    return () => ipcRenderer.removeListener("somnio:quick-shown", listener);
  },
});
