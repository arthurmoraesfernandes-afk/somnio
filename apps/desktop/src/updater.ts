import { execFile } from "node:child_process";

import { app, autoUpdater as nativeUpdater, BrowserWindow, ipcMain } from "electron";
import electronUpdater from "electron-updater";

const { autoUpdater } = electronUpdater;

/** The GitHub repository releases are published to; matches `publish` in electron-builder.json. */
const OWNER = "arthurmoraesfernandes-afk";
const REPO = "somnio";
const FIRST_CHECK_MS = 10_000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

let ready: string | null = null;

/** What the updater is doing, for the "Check for Updates" controls (Settings and the tray menu). */
export interface UpdateStatus {
  state: "idle" | "checking" | "current" | "downloading" | "ready" | "error" | "unavailable";
  /** The newer version being downloaded or ready to install. */
  version?: string;
  /** Download progress, 0-100. */
  percent?: number;
}

let status: UpdateStatus = { state: "idle" };
let checkNow: () => Promise<void> = async () => {};
const statusListeners = new Set<(s: UpdateStatus) => void>();

function setStatus(next: UpdateStatus): void {
  status = next;
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("somnio:update-status", next);
  for (const l of statusListeners) l(next);
}

export function updateStatus(): UpdateStatus {
  return status;
}

/** Called on every status change (the tray menu rebuilds its update item). */
export function onUpdateStatus(cb: (s: UpdateStatus) => void): void {
  statusListeners.add(cb);
}

/** A manual check: does nothing while one is running or a download is under way. With an update waiting, it looks for a newer one. */
export async function checkForUpdatesNow(): Promise<UpdateStatus> {
  if (status.state !== "checking" && status.state !== "downloading" && status.state !== "unavailable") await checkNow();
  return status;
}

let installer: (() => Promise<void>) | null = null;
let newerThanReady: () => Promise<boolean> = async () => false;
let installing = false;

/** a > b for release versions like 0.1.33 (a prerelease suffix is ignored). */
function newer(a: string, b: string): boolean {
  const pa = a.split("-")[0]!.split(".").map(Number);
  const pb = b.split("-")[0]!.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}
/** Restarts into the downloaded update, when there is one. */
export async function installUpdate(): Promise<void> {
  await installer?.();
}

/** A token for a private release repository: GH_TOKEN/GITHUB_TOKEN, else the GitHub CLI's own sign-in. */
async function githubToken(): Promise<string | undefined> {
  const fromEnv = process.env.SOMNIO_UPDATE_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token"], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      const token = err ? "" : stdout.trim();
      resolve(token || undefined);
    });
  });
}

/** macOS installs only updates whose Developer ID matches; an ad hoc or unsigned app would download them forever. */
async function macDeveloperIdSigned(): Promise<boolean> {
  const bundle = process.execPath.replace(/\/Contents\/MacOS\/[^/]+$/, "");
  return new Promise((resolve) => {
    execFile("codesign", ["-dv", "--verbose=2", bundle], { timeout: 5000, windowsHide: true }, (err, _stdout, stderr) => {
      resolve(!err && /Authority=Developer ID Application/.test(String(stderr)));
    });
  });
}

/** Linux self-updates only as an AppImage; a .deb belongs to the package manager. */
function canSelfUpdate(): Promise<boolean> | boolean {
  if (process.platform === "linux") return !!process.env.APPIMAGE;
  if (process.platform === "darwin") return macDeveloperIdSigned();
  return true;
}

function broadcast(version: string | null): void {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("somnio:update-ready", version);
}

/**
 * Checks GitHub releases in the background, downloads a newer build and installs it on the next
 * quit; the UI may offer an immediate restart. Only packaged builds update, and
 * SOMNIO_DISABLE_AUTO_UPDATE=1 turns it off.
 */
export async function initUpdater(beforeInstall: () => Promise<void>): Promise<void> {
  installer = async () => {
    if (!ready) return;
    // A release published since this one was downloaded: fetch that instead, the restart is offered again when it is in.
    if (await Promise.race([newerThanReady(), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))])) return;
    if (!ready) return;
    // A check still running past the timeout must not swap the installer out from under the restart.
    installing = true;
    // Some installers start the new build at once (the Linux AppImage): this one has to be closed first.
    await beforeInstall();
    autoUpdater.quitAndInstall(true, true);
    // The app is already shut down: if the installer couldn't start, exit rather than stay open without a server.
    setTimeout(() => app.quit(), 3000);
  };
  ipcMain.handle("somnio:update-state", () => ready);
  ipcMain.handle("somnio:update-install", () => installUpdate());
  ipcMain.handle("somnio:app-version", () => app.getVersion());
  ipcMain.handle("somnio:update-status", () => status);
  ipcMain.handle("somnio:update-check", () => checkForUpdatesNow());
  if (!app.isPackaged || process.env.SOMNIO_DISABLE_AUTO_UPDATE === "1" || !(await canSelfUpdate())) {
    setStatus({ state: "unavailable" });
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = {
    info: () => {},
    debug: () => {},
    warn: (m: unknown) => console.warn("[update]", m),
    error: (m: unknown) => console.error("[update]", m),
  };
  // On macOS the wrapper's event fires before Squirrel has verified the app, so readiness waits
  // for both it and the native event, in either order.
  let pending: string | null = null;
  let verified = process.platform !== "darwin";
  const settle = () => {
    if (!pending || !verified || ready) return;
    ready = pending;
    broadcast(pending);
    setStatus({ state: "ready", version: pending });
  };
  autoUpdater.on("checking-for-update", () => {
    if (!ready) setStatus({ state: "checking" });
  });
  autoUpdater.on("update-not-available", () => {
    if (!ready) setStatus({ state: "current" });
  });
  autoUpdater.on("update-available", (info) => {
    if (!ready) setStatus({ state: "downloading", version: info.version, percent: 0 });
  });
  autoUpdater.on("download-progress", (p) => {
    const percent = Math.floor(p.percent);
    if (!ready && status.state === "downloading" && percent !== status.percent) setStatus({ ...status, percent });
  });
  autoUpdater.on("update-downloaded", (info) => {
    autoUpdater.autoInstallOnAppQuit = true;
    pending = info.version;
    settle();
  });
  if (process.platform === "darwin") {
    nativeUpdater.on("update-downloaded", () => {
      verified = true;
      settle();
    });
    nativeUpdater.on("error", () => {
      pending = null;
      verified = false;
      if (ready) broadcast(null);
      ready = null;
      setStatus({ state: "error" });
    });
  }
  // Network failures or a repository the user can't read: try again at the next interval.
  autoUpdater.on("error", () => {
    // The download finished and only macOS's own verification is pending: that path reports itself.
    if (!ready && !pending) setStatus({ state: "error" });
  });

  let configured = false;
  const configure = async () => {
    if (configured) return;
    const token = await githubToken();
    if (token) autoUpdater.setFeedURL({ provider: "github", owner: OWNER, repo: REPO, private: true, token });
    configured = true;
  };
  // The feed always names the latest release, so a check finds the newest build, never just the next
  // one. With an update already downloaded, a newer release replaces it: the waiting one is dropped
  // (its installer file goes with the new download) and the restart is offered again for the newest.
  newerThanReady = async () => {
    if (!ready) return false;
    try {
      await configure();
      autoUpdater.autoDownload = false;
      const result = await autoUpdater.checkForUpdates().finally(() => (autoUpdater.autoDownload = true));
      if (installing || !ready || !result?.isUpdateAvailable || !newer(result.updateInfo.version, ready)) return false;
      ready = null;
      pending = null;
      verified = process.platform !== "darwin";
      broadcast(null);
      setStatus({ state: "downloading", version: result.updateInfo.version, percent: 0 });
      // The new download clears the old installer, which quitting would otherwise still try to run
      // (the AppImage one deletes the running app first). macOS hands a download to Squirrel only with it on.
      if (process.platform !== "darwin") autoUpdater.autoInstallOnAppQuit = false;
      void autoUpdater.downloadUpdate().catch(() => {});
      return true;
    } catch {
      return false;
    }
  };
  const check = async () => {
    if (ready) {
      await newerThanReady();
      return;
    }
    try {
      await configure();
      await autoUpdater.checkForUpdates();
    } catch {
      // Reported through the "error" event; the next interval retries.
      if (!ready && status.state === "checking") setStatus({ state: "error" });
    }
  };
  checkNow = check;
  setTimeout(() => void check(), FIRST_CHECK_MS);
  setInterval(() => void check(), CHECK_EVERY_MS).unref();
}
