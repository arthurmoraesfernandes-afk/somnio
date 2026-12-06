import fs from "node:fs";
import path from "node:path";

import { app, BrowserWindow, globalShortcut, Menu, nativeImage, screen, Tray } from "electron";

/** Desktop integrations around the main window: tray icon, close-to-tray, and the quick-entry window on a global shortcut. */
export interface ShellOptions {
  /** Global accelerator that opens quick entry ("" turns it off). */
  quickEntry?: string;
  /** Closing the window keeps Somnio running in the tray (scheduled tasks and live sessions go on). */
  closeToTray?: boolean;
}

export const DEFAULT_QUICK_ENTRY = "CommandOrControl+Shift+Space";

export class DesktopShell {
  private tray: Tray | null = null;
  private quick: BrowserWindow | null = null;
  private shortcut: string | null = null;
  private opts: Required<ShellOptions> = { quickEntry: DEFAULT_QUICK_ENTRY, closeToTray: true };
  quitting = false;

  constructor(
    private readonly here: string,
    private readonly main: () => BrowserWindow | null,
    private readonly url: () => string | null,
    private readonly preload: string,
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
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Somnio", click: () => this.showMain() },
        { label: "New session", click: () => this.showMain("new") },
        { label: "Quick entry", click: () => this.toggleQuick() },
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
  }

  apply(next: ShellOptions): { quickEntry: boolean } {
    if (typeof next.closeToTray === "boolean") this.opts.closeToTray = next.closeToTray;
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
    const win = this.main();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (view) win.webContents.send("somnio:navigate", view);
  }

  private toggleMain(): void {
    const win = this.main();
    if (win?.isVisible() && win.isFocused()) win.hide();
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
    q.on("blur", () => q.hide());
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
