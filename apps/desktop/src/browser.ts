import { randomUUID } from "node:crypto";

import { ipcMain, session, WebContentsView, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle, type WebContents } from "electron";

import type { BrowserHost, BrowserTab } from "@somnio/server";

/**
 * The built-in browser: tabs shown in a pane beside the chat (the renderer reserves the space and
 * reports where it is), driven both by the user and, through Somnio's MCP server, by sessions.
 * Its profile is persistent, so sign-ins survive restarts.
 */

export interface TabState {
  id: string;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  owner?: string;
}

export interface BrowserState {
  open: boolean;
  active?: string;
  tabs: TabState[];
}

export type BrowserCommand =
  | { kind: "open" | "close" | "toggle" | "new" }
  | { kind: "select" | "closeTab" | "back" | "forward" | "reload" | "stop"; id: string }
  | { kind: "navigate"; id?: string; url: string };

interface Tab {
  id: string;
  view: WebContentsView;
  owner?: string;
  favicon?: string;
}

const ISOLATED_WORLD = 1271;
const ALLOWED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write", "pointerLock", "window-management"]);

const KEY_ALIASES: Record<string, string> = {
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  " ": "Space",
  space: "Space",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  tab: "Tab",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
};
const MOD_ALIASES: Record<string, "control" | "shift" | "alt" | "meta"> = { control: "control", ctrl: "control", shift: "shift", alt: "alt", option: "alt", meta: "meta", cmd: "meta", command: "meta", super: "meta" };

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export class DesktopBrowser implements BrowserHost {
  private list: Tab[] = [];
  private active: string | undefined;
  private open = false;
  private bounds: Rectangle | null = null;
  private shown: WebContentsView | null = null;
  private win: BrowserWindow | null = null;
  private notifyQueued = false;
  private readonly waiters = new Set<() => void>();

  private get ses() {
    return session.fromPartition("persist:somnio-browser");
  }

  /** Call once the app is ready. */
  init(): void {
    const ses = this.ses;
    // Sites refuse sign-in from "Electron" user agents; present as the Chromium it is.
    ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|somnio|Somnio|@somnio\/desktop)\/\S+/g, ""));
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(ALLOWED_PERMISSIONS.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));

    const fromUi = (e: IpcMainEvent | IpcMainInvokeEvent) => !!this.win && e.sender === this.win.webContents;
    ipcMain.handle("somnio:browser-state", (e) => (fromUi(e) ? this.state() : null));
    ipcMain.on("somnio:browser-bounds", (e, rect: Rectangle | null) => {
      if (!fromUi(e)) return;
      this.bounds = rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0 ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null;
      this.layout();
    });
    ipcMain.handle("somnio:browser-command", (e, cmd: BrowserCommand) => (fromUi(e) ? this.command(cmd) : undefined));
  }

  attach(win: BrowserWindow): void {
    this.win = win;
    this.shown = null;
    win.on("closed", () => {
      if (this.win === win) {
        this.win = null;
        this.shown = null;
      }
    });
    this.layout();
  }

  // ------------------------------------------------------------------ the renderer's side

  private state(): BrowserState {
    return {
      open: this.open,
      active: this.active,
      tabs: this.list.map((t) => {
        const wc = t.view.webContents;
        return {
          id: t.id,
          url: wc.getURL(),
          title: wc.getTitle(),
          favicon: t.favicon,
          loading: wc.isLoading(),
          canBack: wc.navigationHistory.canGoBack(),
          canForward: wc.navigationHistory.canGoForward(),
          owner: t.owner,
        };
      }),
    };
  }

  private notify(): void {
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    setTimeout(() => {
      this.notifyQueued = false;
      const wc = this.win?.webContents;
      if (wc && !wc.isDestroyed()) wc.send("somnio:browser-state", this.state());
    }, 30);
  }

  private async command(cmd: BrowserCommand): Promise<void> {
    switch (cmd.kind) {
      case "open":
      case "toggle":
        if (cmd.kind === "toggle" && this.open) {
          this.setOpen(false);
          return;
        }
        if (!this.list.length) await this.create(undefined);
        this.setOpen(true);
        return;
      case "close":
        this.setOpen(false);
        return;
      case "new":
        this.reveal(await this.create(undefined));
        return;
      case "select":
        if (this.find(cmd.id)) this.reveal(cmd.id);
        return;
      case "closeTab":
        this.close(cmd.id);
        return;
      case "back":
      case "forward":
      case "reload":
      case "stop": {
        const wc = this.find(cmd.id)?.view.webContents;
        if (!wc) return;
        if (cmd.kind === "back") wc.navigationHistory.goBack();
        else if (cmd.kind === "forward") wc.navigationHistory.goForward();
        else if (cmd.kind === "reload") wc.reload();
        else wc.stop();
        return;
      }
      case "navigate": {
        const id = cmd.id && this.find(cmd.id) ? cmd.id : await this.create(undefined);
        this.reveal(id);
        const url = typeof cmd.url === "string" ? cmd.url : "";
        void this.find(id)?.view.webContents.loadURL(url).catch(() => {});
        return;
      }
    }
  }

  private setOpen(open: boolean): void {
    this.open = open;
    this.layout();
    this.notify();
  }

  /** Shows the active tab where the renderer reserved space, and nothing when the pane is closed. */
  private layout(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const want = this.open && this.bounds ? this.find(this.active)?.view ?? null : null;
    if (this.shown && this.shown !== want) {
      win.contentView.removeChildView(this.shown);
      this.shown = null;
    }
    if (want && this.bounds) {
      if (this.shown !== want) {
        win.contentView.addChildView(want);
        this.shown = want;
      }
      want.setBounds(this.bounds);
    }
    if (this.shown) for (const resolve of this.waiters) resolve();
  }

  private find(id: string | undefined): Tab | undefined {
    return id ? this.list.find((t) => t.id === id) : undefined;
  }

  private must(id: string): Tab {
    const t = this.find(id);
    if (!t) throw new Error("That browser tab was closed");
    return t;
  }

  // ------------------------------------------------------------------ BrowserHost

  tabs(): BrowserTab[] {
    return this.list.map((t) => ({ id: t.id, url: t.view.webContents.getURL(), title: t.view.webContents.getTitle(), owner: t.owner, loading: t.view.webContents.isLoading() }));
  }

  async create(owner: string | undefined, url?: string): Promise<string> {
    const view = new WebContentsView({
      webPreferences: { session: this.ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: true },
    });
    view.setBackgroundColor("#ffffff");
    const tab: Tab = { id: randomUUID().slice(0, 8), view, owner };
    const wc = view.webContents;
    this.list.push(tab);
    if (!this.active) this.active = tab.id;
    for (const ev of ["did-start-loading", "did-stop-loading", "did-navigate", "did-navigate-in-page", "page-title-updated"] as const) wc.on(ev as "did-start-loading", () => this.notify());
    wc.on("page-favicon-updated", (_e, favicons) => {
      tab.favicon = favicons.find((f) => /^(https?|data):/.test(f));
      this.notify();
    });
    wc.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) tab.favicon = undefined;
    });
    // Links that open windows open tabs instead, owned by whoever owns this one.
    wc.setWindowOpenHandler(({ url: next }) => {
      // As in Chrome, a web page cannot open local files (a privileged loadURL would allow it).
      if (/^file:/i.test(next) && !/^file:/i.test(wc.getURL())) return { action: "deny" };
      void this.create(tab.owner, next).then((id) => this.reveal(id));
      return { action: "deny" };
    });
    wc.on("destroyed", () => this.drop(tab.id));
    this.notify();
    if (url) await this.navigate(tab.id, url, 30_000).catch(() => {});
    return tab.id;
  }

  close(tabId: string): void {
    const tab = this.find(tabId);
    if (!tab) return;
    this.drop(tabId);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  }

  private drop(tabId: string): void {
    const i = this.list.findIndex((t) => t.id === tabId);
    if (i < 0) return;
    const [tab] = this.list.splice(i, 1);
    if (this.shown === tab.view) {
      this.win?.contentView.removeChildView(tab.view);
      this.shown = null;
    }
    if (this.active === tabId) this.active = this.list[Math.min(i, this.list.length - 1)]?.id;
    if (!this.list.length) this.open = false;
    this.layout();
    this.notify();
  }

  reveal(tabId: string): void {
    if (!this.find(tabId)) return;
    this.active = tabId;
    this.open = true;
    this.layout();
    this.notify();
  }

  setOwner(tabId: string, owner: string | undefined): void {
    const t = this.find(tabId);
    if (t) t.owner = owner;
    this.notify();
  }

  async navigate(tabId: string, to: string, timeoutMs: number): Promise<void> {
    const wc = this.must(tabId).view.webContents;
    if (to === "back" || to === "forward" || to === "reload") {
      if (to === "back") {
        if (!wc.navigationHistory.canGoBack()) throw new Error("Nothing to go back to");
        wc.navigationHistory.goBack();
      } else if (to === "forward") {
        if (!wc.navigationHistory.canGoForward()) throw new Error("Nothing to go forward to");
        wc.navigationHistory.goForward();
      } else wc.reload();
      await new Promise((r) => setTimeout(r, 100));
      return this.settle(tabId, timeoutMs);
    }
    try {
      await withTimeout(wc.loadURL(to), timeoutMs, "still loading");
    } catch (e: any) {
      // A redirect or a later navigation aborts the first load; the page still loads.
      if (e?.code === "ERR_ABORTED" || e?.errno === -3 || e?.message === "still loading") return;
      throw new Error(`Could not open ${to}: ${e?.code ?? e?.message ?? e}`);
    }
  }

  settle(tabId: string, timeoutMs: number): Promise<void> {
    const wc = this.find(tabId)?.view.webContents;
    if (!wc || !wc.isLoading()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        wc.off("did-stop-loading", done);
        resolve();
      };
      const t = setTimeout(done, timeoutMs);
      wc.on("did-stop-loading", done);
    });
  }

  evaluate(tabId: string, code: string, main?: boolean): Promise<unknown> {
    const wc = this.must(tabId).view.webContents;
    const run = main ? wc.executeJavaScript(code, true) : wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code }], true);
    return withTimeout(run, 30_000, "The page did not answer within 30 s (a dialog may be open)");
  }

  async click(tabId: string, x: number, y: number, opts: { button: "left" | "right" | "middle"; count: number }): Promise<void> {
    const wc = this.must(tabId).view.webContents;
    wc.sendInputEvent({ type: "mouseMove", x, y });
    for (let i = 1; i <= opts.count; i++) {
      wc.sendInputEvent({ type: "mouseDown", x, y, button: opts.button, clickCount: i });
      wc.sendInputEvent({ type: "mouseUp", x, y, button: opts.button, clickCount: i });
    }
  }

  async insertText(tabId: string, text: string): Promise<void> {
    await this.must(tabId).view.webContents.insertText(text);
  }

  async press(tabId: string, key: string, modifiers: string[]): Promise<void> {
    const wc = this.must(tabId).view.webContents;
    const mods = [...new Set(modifiers.map((m) => MOD_ALIASES[m.toLowerCase()]).filter(Boolean))];
    const keyCode = KEY_ALIASES[key.toLowerCase()] ?? (key.length === 1 ? key : key.replace(/^Key([A-Z])$/, "$1").replace(/^Digit(\d)$/, "$1"));
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers: mods });
    const printable = keyCode.length === 1 || keyCode === "Space" || keyCode === "Enter";
    if (printable && !mods.some((m) => m === "control" || m === "meta" || m === "alt")) {
      wc.sendInputEvent({ type: "char", keyCode: keyCode === "Space" ? " " : keyCode === "Enter" ? "\r" : keyCode, modifiers: mods });
    }
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers: mods });
  }

  async screenshot(tabId: string, maxWidth: number): Promise<{ data: string; width: number; height: number; scale: number }> {
    const tab = this.must(tabId);
    // The pane may be opening: give the renderer a moment to place the view.
    if (this.shown !== tab.view) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          this.waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, 2000);
        this.waiters.add(done);
      });
    }
    let img = await tab.view.webContents.capturePage();
    if (img.isEmpty()) throw new Error("The browser pane is not visible (window minimized?), so there is nothing to capture");
    const css = tab.view.getBounds().width || img.getSize().width;
    const width = Math.min(css, maxWidth);
    if (img.getSize().width !== width) img = img.resize({ width, quality: "good" });
    const size = img.getSize();
    return { data: img.toPNG().toString("base64"), width: size.width, height: size.height, scale: css / size.width };
  }
}
