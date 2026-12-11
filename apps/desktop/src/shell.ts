import fs from "node:fs";
import path from "node:path";

import { app, BrowserWindow, globalShortcut, Menu, nativeImage, screen, Tray } from "electron";

import { checkForUpdatesNow, installUpdate, onUpdateStatus, updateStatus, type UpdateStatus } from "./updater.js";

/** The tray's update item: a manual check, its progress, or the restart into a downloaded build. */
function updateItem(s: UpdateStatus): Electron.MenuItemConstructorOptions {
  switch (s.state) {
    case "checking":
      return { label: "Checking for updates…", enabled: false };
    case "downloading":
      return { label: `Downloading ${s.version ?? "update"}${s.percent ? ` (${s.percent}%)` : ""}`, enabled: false };
    case "ready":
      return { label: `Restart to update to ${s.version}`, click: () => void installUpdate() };
    case "current":
      return { label: "Up to date", click: () => void checkForUpdatesNow() };
    case "error":
      return { label: "Couldn't check for updates", click: () => void checkForUpdatesNow() };
    case "unavailable":
      return { label: "Check for updates", enabled: false };
    default:
      return { label: "Check for updates", click: () => void checkForUpdatesNow() };
  }
}

/** Desktop integrations around the main window: tray icon, close-to-tray, and the quick-entry window on a global shortcut. */
export interface ShellOptions {
  /** Global accelerator that opens quick entry ("" turns it off). */
  quickEntry?: string;
  /** Closing the window keeps Somnio running in the tray (scheduled tasks and live sessions go on). */
  closeToTray?: boolean;
  /** Minimizing the window hides it to the tray instead of the taskbar (not on macOS, which has the Dock). */
  minimizeToTray?: boolean;
}

export const DEFAULT_QUICK_ENTRY = "CommandOrControl+Shift+Space";

export class DesktopShell {
  private tray: Tray | null = null;
  private quick: BrowserWindow | null = null;
  private shortcut: string | null = null;
  private creating: Promise<void> | null = null;
  private opts: Required<ShellOptions> = { quickEntry: DEFAULT_QUICK_ENTRY, closeToTray: true, minimizeToTray: true };
  quitting = false;

  constructor(
    private readonly here: string,
    private readonly main: () => BrowserWindow | null,
    private readonly url: () => string | null,
    private readonly preload: string,
    /** Makes the main window again (macOS keeps running after it is closed). */
    private readonly create: () => Promise<void>,
  ) {}

  private icon(size: number): Electron.NativeImage {
    const file = path.join(this.here, "tray.png");
    const img = fs.existsSync(file) ? nativeImage.createFromPath(file) : nativeImage.createEmpty();
    return img.isEmpty() ? img : img.resize({ width: size, height: size });
  }

  init(): void {
    app.on("will-quit", () => globalShortcut.unregisterAll());
    try {
      this.tray = new Tray(this.icon(process.platform === "darwin" ? 18 : 16));
    } catch {
      // No tray on this desktop: closing quits as before (manage() checks for the tray).
      return;
    }
    this.tray.setToolTip("Somnio");
    this.tray.on("click", () => this.toggleMain());
    this.buildMenu();
    onUpdateStatus(() => this.buildMenu());
  }

  private buildMenu(): void {
    this.tray?.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Somnio", click: () => this.showMain() },
        { label: "New session", click: () => this.showMain("new") },
        { label: "Quick entry", click: () => this.toggleQuick() },
        { type: "separator" },
        updateItem(updateStatus()),
        { label: `Version ${app.getVersion()}`, enabled: false },
        { type: "separator" },
        { label: "Quit", click: () => app.quit() },
      ]),
    );
  }

  /** Called with the window: closing it hides to the tray when that is on. */
  manage(win: BrowserWindow): void {
    win.on("close", (e) => {
      if (this.quitting || !this.opts.closeToTray || !this.tray) return;
      e.preventDefault();
      win.hide();
    });
    win.on("minimize", () => {
      if (process.platform === "darwin" || !this.opts.minimizeToTray || !this.tray) return;
      // Hidden while minimized: showMain() restores it, so it comes back at its size. Deferred past
      // the native minimize dispatch, which on Windows can leave a window hidden inside it unresponsive.
      setImmediate(() => {
        if (!win.isDestroyed() && win.isMinimized()) win.hide();
      });
    });
  }

  apply(next: ShellOptions): { quickEntry: boolean } {
    if (typeof next.closeToTray === "boolean") this.opts.closeToTray = next.closeToTray;
    if (typeof next.minimizeToTray === "boolean") this.opts.minimizeToTray = next.minimizeToTray;
    if (typeof next.quickEntry === "string") this.opts.quickEntry = next.quickEntry.trim();
    return { quickEntry: this.register() };
  }

  /** (Re)binds the quick-entry shortcut; false when the OS or another app holds it. */
  private register(): boolean {
    if (this.shortcut) globalShortcut.unregister(this.shortcut);
    this.shortcut = null;
    const acc = this.opts.quickEntry;
    if (!acc) return true;
    try {
      if (!globalShortcut.register(acc, () => this.toggleQuick())) return false;
    } catch {
      return false;
    }
    this.shortcut = acc;
    return true;
  }

  showMain(view?: "new" | { session: string }): void {
    if (this.creating) {
      void this.creating.then(() => this.showMain(view), () => undefined);
      return;
    }
    const win = this.main();
    if (!win || win.isDestroyed()) {
      // One window however many clicks arrive while it is being made.
      this.creating = this.create().finally(() => (this.creating = null));
      this.creating.then(() => this.showMain(view)).catch((e) => console.error("somnio: main window", e));
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (!view) return;
    // A page still loading drops messages: send once it has loaded (the preload then holds it until the UI subscribes).
    if (win.webContents.isLoading()) win.webContents.once("did-finish-load", () => !win.isDestroyed() && win.webContents.send("somnio:navigate", view));
    else win.webContents.send("somnio:navigate", view);
  }


  private toggleMain(): void {
    const win = this.main();
    if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) win.hide();
    else this.showMain();
  }

  hideQuick(): void {
    this.quick?.hide();
  }

  toggleQuick(): void {
    const url = this.url();
    if (!url) return;
    if (this.quick && !this.quick.isDestroyed()) {
      if (this.quick.isVisible()) return this.quick.hide();
      this.place(this.quick);
      this.quick.show();
      this.quick.focus();
      this.quick.webContents.send("somnio:quick-shown");
      return;
    }
    const q = new BrowserWindow({
      // Tall and transparent: the composer sits at the bottom and its pickers open upward into the clear area.
      width: 680,
      height: 460,
      show: false,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      fullscreenable: false,
      minimizable: false,
      maximizable: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      webPreferences: { preload: this.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    this.quick = q;
    this.place(q);
    // Not hidden on blur: the attach button's file dialog takes focus. Esc, sending, or the shortcut again close it.
    q.once("ready-to-show", () => {
      q.show();
      q.focus();
    });
    void q.loadURL(url.includes("?") ? `${url}&quick=1` : `${url}?quick=1`);
  }

  /** Centred on the display under the cursor, with the composer (the window's bottom) at about a third of its height. */
  private place(w: BrowserWindow): void {
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const [width, height] = w.getSize();
    w.setPosition(Math.round(d.x + (d.width - width!) / 2), Math.max(d.y, Math.round(d.y + d.height / 3 + 70 - height!)));
  }
}
