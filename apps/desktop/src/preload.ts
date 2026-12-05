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
});
