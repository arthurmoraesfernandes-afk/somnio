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
  ipcMain.handle("somnio:update-state", () => ready);
  ipcMain.handle("somnio:update-install", async () => {
    if (!ready) return;
    // Some installers start the new build at once (the Linux AppImage): this one has to be closed first.
    await beforeInstall();
    autoUpdater.quitAndInstall(true, true);
    // The app is already shut down: if the installer couldn't start, exit rather than stay open without a server.
    setTimeout(() => app.quit(), 3000);
  });
  if (!app.isPackaged || process.env.SOMNIO_DISABLE_AUTO_UPDATE === "1") return;
  if (!(await canSelfUpdate())) return;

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
  };
  autoUpdater.on("update-downloaded", (info) => {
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
    });
  }
  // Network failures or a repository the user can't read: try again at the next interval.
  autoUpdater.on("error", () => {});

  let configured = false;
  const check = async () => {
    if (ready) return;
    try {
      if (!configured) {
        const token = await githubToken();
        if (token) autoUpdater.setFeedURL({ provider: "github", owner: OWNER, repo: REPO, private: true, token });
        configured = true;
      }
      await autoUpdater.checkForUpdates();
    } catch {
      // Reported through the "error" event; the next interval retries.
    }
  };
  setTimeout(() => void check(), FIRST_CHECK_MS);
  setInterval(() => void check(), CHECK_EVERY_MS).unref();
}
