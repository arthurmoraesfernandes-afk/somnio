import { findText, focusField, hasText, locate, pageCall, pageText, scriptClick, scrollPage, selectOption, snapshotPage } from "./browser-page.js";
import { normalizeUrl } from "@somnio/protocol";

import type { McpContent, McpHost, McpTool } from "./mcp.js";

/**
 * Somnio's built-in browser as MCP tools for every session, whatever the vendor. The desktop app
 * owns the actual browser (tabs in a pane the user sees and can take over); this module turns
 * tool calls into page operations on it. Each session works in its own tab unless it picks
 * another, so sessions running side by side don't fight over one page.
 */

export interface BrowserTab {
  id: string;
  url: string;
  title: string;
  /** The session that opened it or last picked it; absent for tabs the user opened. */
  owner?: string;
  loading?: boolean;
}

/** What the desktop app provides. Every method takes a tab id from `tabs()` or `create()`. */
export interface BrowserHost {
  tabs(): BrowserTab[];
  /** Opens a tab (about:blank without a url) and returns its id. */
  create(owner: string | undefined, url?: string): Promise<string>;
  close(tabId: string): void;
  /** Shows the browser pane with this tab in front. */
  reveal(tabId: string): void;
  setOwner(tabId: string, owner: string | undefined): void;
  /** Loads a URL, or goes back/forward/reloads; resolves once the page has loaded (or timeoutMs passed). */
  navigate(tabId: string, to: string, timeoutMs: number): Promise<void>;
  /** Resolves once the tab stops loading, or after timeoutMs. */
  settle(tabId: string, timeoutMs: number): Promise<void>;
  /** Runs script in the page: in an isolated world by default, in the page's own world with `main`. */
  evaluate(tabId: string, code: string, main?: boolean): Promise<unknown>;
  click(tabId: string, x: number, y: number, opts: { button: "left" | "right" | "middle"; count: number }): Promise<void>;
  /** Types text into whatever has focus, as if pasted from an IME. */
  insertText(tabId: string, text: string): Promise<void>;
  /** A key press with modifiers, e.g. { key: "Enter" } or { key: "a", modifiers: ["control"] }. */
  press(tabId: string, key: string, modifiers: string[]): Promise<void>;
  /** PNG of what the tab shows, scaled to at most maxWidth CSS pixels wide. */
  /** `scale`: CSS pixels per image pixel, when the image was scaled down. */
  screenshot(tabId: string, maxWidth: number): Promise<{ data: string; width: number; height: number; scale?: number }>;
}

const SNAPSHOT_CHARS = 40_000;
const TEXT_CHARS = 30_000;
const NAV_TIMEOUT = 30_000;

export class BrowserTools implements McpHost {
  /** Session id -> the tab it works in. */
  private current = new Map<string, string>();

  constructor(private readonly host: BrowserHost) {}

  instructions =
    "The browser_* tools drive Somnio's built-in browser, a pane the user sees beside the chat and can take over. You get your own tab; browser_snapshot gives refs for browser_click and browser_type.";

  tools(): McpTool[] {
    return BROWSER_TOOLS;
  }

  /** The caller's tab, opening one when it has none yet. */
  private async tab(callerId: string): Promise<string> {
    const id = this.current.get(callerId);
    if (id && this.host.tabs().some((t) => t.id === id)) {
      this.host.reveal(id);
      return id;
    }
    // A blank tab nobody works in (the user just opened the pane) is taken instead of adding one.
    const blank = this.host.tabs().find((t) => !t.owner && (!t.url || t.url === "about:blank") && ![...this.current.values()].includes(t.id));
    if (blank) {
      this.host.setOwner(blank.id, callerId);
      this.current.set(callerId, blank.id);
      this.host.reveal(blank.id);
      return blank.id;
    }
    const created = await this.host.create(callerId);
    this.current.set(callerId, created);
    this.host.reveal(created);
    return created;
  }

  private where(tabId: string): string {
    const t = this.host.tabs().find((x) => x.id === tabId);
    return t ? `${t.title || "(untitled)"} — ${t.url}` : "(tab closed)";
  }

  private async run<T>(tabId: string, fn: (arg: any) => T, arg: unknown): Promise<T> {
    return (await this.host.evaluate(tabId, pageCall(fn as (a: unknown) => unknown, arg))) as T;
  }

  async call(callerId: string, name: string, a: Record<string, unknown>): Promise<string | McpContent[]> {
    const str = (k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string) : undefined);
    const num = (k: string, d: number) => {
      const v = typeof a[k] === "number" ? (a[k] as number) : typeof a[k] === "string" && a[k] !== "" ? Number(a[k]) : NaN;
      return Number.isFinite(v) ? v : d;
    };
    const bool = (k: string) => a[k] === true || a[k] === "true";
    const target = () => ({ ref: str("ref"), selector: str("selector") });

    switch (name) {
      case "browser_navigate": {
        const raw = str("url");
        if (!raw) throw new Error("url is required");
        const to = ["back", "forward", "reload"].includes(raw) ? raw : normalizeUrl(raw);
        let tabId: string;
        if (bool("new_tab")) {
          tabId = await this.host.create(callerId);
          this.current.set(callerId, tabId);
          this.host.reveal(tabId);
        } else tabId = await this.tab(callerId);
        await this.host.navigate(tabId, to, NAV_TIMEOUT);
        return `Opened ${this.where(tabId)}`;
      }
      case "browser_snapshot": {
        const tabId = await this.tab(callerId);
        await this.host.settle(tabId, 5000);
        return this.run(tabId, snapshotPage, { maxChars: SNAPSHOT_CHARS });
      }
      case "browser_text": {
        const tabId = await this.tab(callerId);
        await this.host.settle(tabId, 5000);
        return this.run(tabId, pageText, { maxChars: Math.min(Math.max(num("max_chars", TEXT_CHARS), 500), 200_000), selector: str("selector") });
      }
      case "browser_find": {
        const text = str("text");
        if (!text) throw new Error("text is required");
        const tabId = await this.tab(callerId);
        return this.run(tabId, findText, { text, limit: 20 });
      }
      case "browser_click": {
        const tabId = await this.tab(callerId);
        const button = (["left", "right", "middle"] as const).find((b) => b === a.button) ?? "left";
        const count = bool("double") ? 2 : 1;
        let what: string;
        if (a.x !== undefined && a.y !== undefined && !str("ref") && !str("selector")) {
          await this.host.click(tabId, num("x", 0), num("y", 0), { button, count });
          what = `(${num("x", 0)}, ${num("y", 0)})`;
        } else {
          const at = await this.run(tabId, locate, target());
          if ("error" in at) throw new Error(at.error);
          if (at.hit || button !== "left" || count > 1) await this.host.click(tabId, at.x, at.y, { button, count });
          // Something covers it (a sticky header, an overlay): click it from script instead.
          else await this.run(tabId, scriptClick, target());
          what = `"${at.label}"${at.hit ? "" : ` (covered by ${at.covered ?? "another element"}, clicked from script)`}`;
        }
        await settleAfterAction(this.host, tabId);
        return `Clicked ${what}. Now at ${this.where(tabId)}`;
      }
      case "browser_type": {
        const text = typeof a.text === "string" ? a.text : undefined;
        if (text === undefined) throw new Error("text is required");
        const tabId = await this.tab(callerId);
        const t = target();
        const focus = await this.run(tabId, focusField, { ...t, clear: a.clear === undefined ? !!(t.ref || t.selector) : bool("clear") });
        if ("error" in focus) throw new Error(focus.error);
        if (text) await this.host.insertText(tabId, text);
        if (bool("submit")) await this.host.press(tabId, "Enter", []);
        await settleAfterAction(this.host, tabId);
        return `Typed into ${focus.label}${bool("submit") ? " and pressed Enter" : ""}. Now at ${this.where(tabId)}`;
      }
      case "browser_select": {
        const values = Array.isArray(a.values) ? a.values.map(String) : str("value") ? [str("value")!] : [];
        if (!values.length) throw new Error("values is required");
        const tabId = await this.tab(callerId);
        return this.run(tabId, selectOption, { ...target(), values });
      }
      case "browser_press": {
        const combo = str("key");
        if (!combo) throw new Error("key is required");
        const tabId = await this.tab(callerId);
        const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
        const key = parts.pop() ?? combo;
        await this.host.press(tabId, key, parts.map((m) => m.toLowerCase()));
        await settleAfterAction(this.host, tabId);
        return `Pressed ${combo}. Now at ${this.where(tabId)}`;
      }
      case "browser_scroll": {
        const tabId = await this.tab(callerId);
        return this.run(tabId, scrollPage, { ref: str("ref"), dx: num("dx", 0), dy: a.dy === undefined && !str("ref") ? 600 : num("dy", 0) });
      }
      case "browser_screenshot": {
        const tabId = await this.tab(callerId);
        await this.host.settle(tabId, 5000);
        const shot = await this.host.screenshot(tabId, Math.min(Math.max(num("max_width", 1280), 320), 2560));
        return [
          { type: "image", data: shot.data, mimeType: "image/png" },
          {
            type: "text",
            text: `${this.where(tabId)} (${shot.width}x${shot.height}${shot.scale && Math.abs(shot.scale - 1) > 0.01 ? `; multiply by ${shot.scale.toFixed(3)} for browser_click x/y` : "; browser_click x/y use these pixels"})`,
          },
        ];
      }
      case "browser_evaluate": {
        const script = str("script");
        if (!script) throw new Error("script is required");
        const tabId = await this.tab(callerId);
        const value = await this.host.evaluate(tabId, script, true);
        const out = value === undefined ? "undefined" : typeof value === "string" ? value : JSON.stringify(value, null, 1);
        return out.length > TEXT_CHARS ? out.slice(0, TEXT_CHARS) + "\n… (cut)" : out;
      }
      case "browser_wait": {
        const tabId = await this.tab(callerId);
        const text = str("text");
        const seconds = Math.min(Math.max(num("seconds", text ? 10 : 2), 0), 60);
        const end = Date.now() + seconds * 1000;
        if (!text) {
          await new Promise((r) => setTimeout(r, seconds * 1000));
          await this.host.settle(tabId, 5000);
          return `Waited ${seconds}s. At ${this.where(tabId)}`;
        }
        for (;;) {
          if (await this.run(tabId, hasText, { text }).catch(() => false)) return `"${text}" is on the page. At ${this.where(tabId)}`;
          if (Date.now() >= end) throw new Error(`"${text}" did not appear within ${seconds}s`);
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      case "browser_tabs": {
        const action = str("action") ?? "list";
        const id = str("tab_id");
        const mine = this.current.get(callerId);
        if (action === "select") {
          if (!id || !this.host.tabs().some((t) => t.id === id)) throw new Error("tab_id from browser_tabs is required");
          this.current.set(callerId, id);
          this.host.setOwner(id, callerId);
          this.host.reveal(id);
          return `Working in ${this.where(id)}`;
        }
        if (action === "close") {
          const which = id ?? mine;
          if (!which) throw new Error("No tab to close");
          this.host.close(which);
          if (which === mine) this.current.delete(callerId);
          return "Closed";
        }
        if (action === "new") {
          const created = await this.host.create(callerId);
          this.current.set(callerId, created);
          this.host.reveal(created);
          const url = str("url");
          if (url) await this.host.navigate(created, normalizeUrl(url), NAV_TIMEOUT);
          return `Working in new tab ${created}: ${this.where(created)}`;
        }
        const tabs = this.host.tabs().map((t) => ({ id: t.id, title: t.title, url: t.url, current: t.id === mine || undefined, owner: t.owner === callerId ? "you" : t.owner ? "another session" : "user" }));
        return JSON.stringify(tabs, null, 1);
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

/** After a click or key press, give a navigation it started a moment to begin and finish. */
async function settleAfterAction(host: BrowserHost, tabId: string): Promise<void> {
  await new Promise((r) => setTimeout(r, 150));
  await host.settle(tabId, 8000);
}

const ref = { type: "string", description: "Element ref from browser_snapshot or browser_find, e.g. e12." };
const selector = { type: "string", description: "CSS selector, instead of a ref." };

const BROWSER_TOOLS: McpTool[] = [
  {
    name: "browser_navigate",
    description: "Open a URL in your tab of Somnio's built-in browser (opening the tab and showing the browser pane if needed). Also accepts \"back\", \"forward\" or \"reload\". The browser keeps its sign-ins between sessions.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "URL (scheme optional), or back / forward / reload." }, new_tab: { type: "boolean", description: "Open it in a new tab that becomes yours." } },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description: "Outline of the current page: headings, text, and every control with a [ref=…] for browser_click, browser_type and browser_select. Prefer it to screenshots. Refs change with each snapshot.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_text",
    description: "The page's readable text (or one element's, by CSS selector), for reading articles and docs.",
    inputSchema: { type: "object", properties: { selector, max_chars: { type: "number", description: "Default 30000." } } },
  },
  {
    name: "browser_find",
    description: "Find elements whose text, label or placeholder contains a phrase; returns refs, including for elements off screen.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "browser_click",
    description: "Click an element by ref (or selector), or at x,y viewport pixels from a screenshot. Real mouse input.",
    inputSchema: {
      type: "object",
      properties: { ref, selector, x: { type: "number" }, y: { type: "number" }, double: { type: "boolean" }, button: { type: "string", enum: ["left", "right", "middle"] } },
    },
  },
  {
    name: "browser_type",
    description: "Type text into a field (by ref or selector; else whatever has focus). With a ref, replaces the field's content unless clear is false. submit presses Enter after.",
    inputSchema: {
      type: "object",
      properties: { ref, selector, text: { type: "string" }, submit: { type: "boolean" }, clear: { type: "boolean" } },
      required: ["text"],
    },
  },
  {
    name: "browser_select",
    description: "Choose options in a <select> by value or visible label.",
    inputSchema: { type: "object", properties: { ref, selector, values: { type: "array", items: { type: "string" } } }, required: ["values"] },
  },
  {
    name: "browser_press",
    description: "Press a key or combination in the page, e.g. Enter, Escape, Tab, ArrowDown, Control+a, Meta+Shift+K.",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  },
  {
    name: "browser_scroll",
    description: "Scroll the page (default one screen down) or the scroll area holding a ref; a ref without dx/dy scrolls it into view.",
    inputSchema: { type: "object", properties: { ref, dx: { type: "number" }, dy: { type: "number", description: "Pixels; negative scrolls up." } } },
  },
  {
    name: "browser_screenshot",
    description: "Screenshot of what your tab shows, as an image.",
    inputSchema: { type: "object", properties: { max_width: { type: "number", description: "Default 1280." } } },
  },
  {
    name: "browser_evaluate",
    description: "Run JavaScript in the page and return its result (JSON). An expression, or an async IIFE for awaits.",
    inputSchema: { type: "object", properties: { script: { type: "string" } }, required: ["script"] },
  },
  {
    name: "browser_wait",
    description: "Wait for text to appear on the page (up to seconds, default 10), or just wait some seconds.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, seconds: { type: "number" } } },
  },
  {
    name: "browser_tabs",
    description: "List the browser's tabs (yours, the user's, other sessions'), select one to work in, open a new one, or close one.",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["list", "select", "new", "close"] }, tab_id: { type: "string" }, url: { type: "string", description: "For new." } },
    },
  },
];
