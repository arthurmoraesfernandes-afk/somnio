import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("somnioDesktop", {
  platform: process.platform,
  /** Version of a downloaded update waiting to be installed, or null. */
  updateReady: (): Promise<string | null> => ipcRenderer.invoke("somnio:update-state"),
  onUpdateReady: (cb: (version: string | null) => void): (() => void) => {
    const listener = (_e: unknown, version: string | null) => cb(version);
    ipcRenderer.on("somnio:update-ready", listener);
    return () => ipcRenderer.removeListener("somnio:update-ready", listener);
  },
  installUpdate: (): Promise<void> => ipcRenderer.invoke("somnio:update-install"),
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
});
