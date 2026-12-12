import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, safeStorage, session, shell } from "electron";

import { startServer, type RunningServer, type SecretProtector } from "@somnio/server";

import { DesktopBrowser } from "./browser.js";
import { DEFAULT_QUICK_ENTRY, DesktopShell, type ShellOptions } from "./shell.js";
import { initUpdater } from "./updater.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_PORT = 47317;
const token = randomBytes(24).toString("hex");
let server: RunningServer | null = null;
let win: BrowserWindow | null = null;
const browser = new DesktopBrowser();
/** Somnio's secrets (its GitHub token) are encrypted with the OS keychain; Linux's hard-coded fallback key doesn't count. */
const secrets: SecretProtector = {
  available: () => safeStorage.isEncryptionAvailable() && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (data) => safeStorage.decryptString(data),
};
const deskShell = new DesktopShell(here, () => win, () => (server ? `${server.url}/?token=${token}` : null), path.join(here, "preload.cjs"), () => createWindow());

/** GUI apps on macOS/Linux start with a minimal PATH; pick up the login shell's so vendor CLIs resolve. */
async function adoptShellPath(): Promise<void> {
  if (process.platform === "win32") return;
  const { execFile } = await import("node:child_process");
  const sh = process.env.SHELL || "/bin/zsh";
  await new Promise<void>((resolve) => {
    execFile(sh, ["-ilc", "printf %s \"$PATH\""], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (!err && stdout.trim()) process.env.PATH = stdout.trim();
      resolve();
    });
  });
}

function webDir(): string {
  const packaged = path.join(process.resourcesPath ?? "", "web");
  if (app.isPackaged && fs.existsSync(packaged)) return packaged;
  return path.resolve(here, "../../web/dist");
}

async function createWindow(): Promise<void> {
  if (!server) return;
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: "Somnio",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1d1c1a" : "#faf9f6",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    titleBarOverlay: process.platform === "darwin" ? undefined : { color: "#00000000", symbolColor: nativeTheme.shouldUseDarkColors ? "#ecebe7" : "#1f1d1a", height: 40 },
    trafficLightPosition: { x: 14, y: 16 },
    webPreferences: { preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once("ready-to-show", () => win?.show());
  browser.attach(win);
  deskShell.manage(win);
  // The hidden quick-entry window would otherwise keep the app alive with no main window.
  const self = win;
  win.on("closed", () => {
    if (win !== self) return;
    win = null;
    if (process.platform !== "darwin" && !deskShell.quitting) {
      deskShell.quitting = true;
      app.quit();
    }
  });
  win.on("focus", () => win?.flashFrame(false));
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(server!.url)) {
      e.preventDefault();
      openOutside(url);
    }
  });
  nativeTheme.on("updated", () => {
    if (process.platform !== "darwin") win?.setTitleBarOverlay({ color: "#00000000", symbolColor: nativeTheme.shouldUseDarkColors ? "#ecebe7" : "#1f1d1a", height: 40 });
  });
  await win.loadURL(`${server.url}/?token=${token}`);
}

/** Pages, artifacts and transcripts are agent-written: only web and mail links leave the app, never other protocol handlers. */
function openOutside(url: string): void {
  let scheme: string;
  try {
    scheme = new URL(url).protocol;
  } catch {
    return;
  }
  if (scheme === "http:" || scheme === "https:" || scheme === "mailto:") void shell.openExternal(url);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => deskShell.showMain());

  if (process.platform === "win32") app.setAppUserModelId("dev.somnio.app");

  let attention = 0;
  ipcMain.on("somnio:attention", (_e, count: unknown) => {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (n > attention && win && !win.isFocused()) win.flashFrame(true);
    attention = n;
    app.setBadgeCount(n);
  });
  ipcMain.handle("somnio:shell", (_e, opts: unknown) => deskShell.apply((opts ?? {}) as ShellOptions));
  ipcMain.on("somnio:open-main", (_e, view: unknown) => {
    deskShell.hideQuick();
    const v = view && typeof view === "object" && typeof (view as { session?: unknown }).session === "string" ? { session: (view as { session: string }).session } : view === "new" ? "new" : undefined;
    deskShell.showMain(v);
  });
  ipcMain.on("somnio:quick-hide", () => deskShell.hideQuick());
  // The system's own folder dialog (with its search), for choosing where a session works.
  ipcMain.handle("somnio:pick-folder", async (e, start: unknown) => {
    const owner = BrowserWindow.fromWebContents(e.sender);
    const opts: Electron.OpenDialogOptions = { properties: ["openDirectory", "createDirectory"], defaultPath: typeof start === "string" && start ? start : undefined };
    const r = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  ipcMain.on("somnio:focus", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  let closing: Promise<void> | null = null;
  let closed = false;
  /** Saves everything and lets go of the app; quitting, and an update's restart, wait for it. */
  const shutdown = (): Promise<void> =>
    (closing ??= (async () => {
      deskShell.quitting = true;
      // The page's localStorage (list view, panes, sidebar, Art picks) is written lazily: flush it.
      session.defaultSession.flushStorageData();
      await server?.close().catch(() => undefined);
      // Sessions are saved: the next launch (the build an update starts, a quick relaunch) takes
      // the lock now instead of handing over to this exiting app and quitting.
      app.releaseSingleInstanceLock();
      closed = true;
    })());

  app.whenReady().then(async () => {
    if (process.platform !== "darwin") Menu.setApplicationMenu(null);
    await adoptShellPath();
    browser.init();
    // A fixed port keeps the UI's origin, and with it the page's storage (the unsent-message
    // outbox), the same across launches; a taken port falls back to any free one.
    server = await startServer({ port: DESKTOP_PORT, portFallback: true, host: "127.0.0.1", webDir: webDir(), token, browser, secrets });
    void initUpdater(shutdown);
    deskShell.init();
    const st = server.store.settings();
    deskShell.apply({ quickEntry: st.quickEntry ?? DEFAULT_QUICK_ENTRY, closeToTray: st.closeToTray ?? true, minimizeToTray: st.minimizeToTray ?? true });
    await createWindow();
    app.on("activate", () => {
      if (!win || win.isDestroyed()) void createWindow();
      else deskShell.showMain();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", (e) => {
    deskShell.quitting = true;
    if (closed || !server) return;
    e.preventDefault();
    void shutdown().finally(() => app.quit());
  });
}
