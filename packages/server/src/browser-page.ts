/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * Code that runs inside a page of Somnio's built-in browser, in an isolated world (it shares the
 * page's DOM but not its scripts, so the page can neither see nor tamper with the ref map).
 * Each function is self-contained: it is sent as source text with `pageCall`.
 */

type RefWindow = Window & { __somnioRefs?: Map<string, Element>; __somnioNext?: number };

/** Source text that calls `fn` with `arg` in the page. */
export function pageCall<A>(fn: (arg: A) => unknown, arg: A): string {
  // Bundlers that keep function names wrap inner functions in __name(); give the page a stand-in.
  return `(${fn.toString()})(${JSON.stringify(arg) ?? "undefined"})`.replace(/^/, "var __name = globalThis.__name || ((f) => f);\n");
}

/**
 * An outline of the visible page: landmarks, headings, text, and every control with a `[ref=eN]`
 * the other tools take. Refs stay valid until the next snapshot.
 */
export function snapshotPage(opts: { maxChars: number }): string {
  const w = window as RefWindow;
  const refs = new Map<string, Element>();
  w.__somnioRefs = refs;
  w.__somnioNext = 0;
  const lines: string[] = [];
  let size = 0;
  let cut = false;
  const push = (depth: number, text: string) => {
    if (cut) return;
    const line = "  ".repeat(depth) + "- " + text;
    if (size + line.length > opts.maxChars) {
      cut = true;
      return;
    }
    size += line.length + 1;
    lines.push(line);
  };
  const clip = (s: string, n: number) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  };
  const q = (s: string) => JSON.stringify(s);
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "IFRAME"]);
  const INTERACTIVE = new Set(["link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "slider", "spinbutton", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem"]);
  const LEAF = new Set(["button", "link", "option", "textbox", "searchbox", "combobox", "checkbox", "radio", "slider", "spinbutton", "switch", "img", "menuitem", "tab"]);
  const SHOWN = new Set([...INTERACTIVE, "heading", "img", "navigation", "main", "banner", "contentinfo", "complementary", "search", "form", "dialog", "alertdialog", "alert", "list", "listitem", "table", "row", "cell", "columnheader", "rowheader", "region", "article", "menu", "menubar", "tablist", "tabpanel", "tree", "grid", "status"]);

  const STRUCTURE = new Set(["table", "row", "cell", "list", "listitem", "columnheader", "rowheader", "form", "region", "article", "navigation", "complementary", "banner", "contentinfo", "main", "search", "menu", "menubar", "tablist", "tabpanel", "grid", "tree", "status"]);
  const CONTAINERS = new Set(["heading", "listitem", "cell", "columnheader", "rowheader"]);
  const NESTED = "a[href],button,input,select,textarea,img,[role],[tabindex],[contenteditable=''],[contenteditable=true],ul,ol,table,p,div";

  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit && explicit !== "presentation" && explicit !== "none" && explicit !== "generic") return explicit;
    const tag = el.tagName;
    switch (tag) {
      case "A":
      case "AREA":
        return el.hasAttribute("href") ? "link" : "";
      case "BUTTON":
      case "SUMMARY":
        return "button";
      case "INPUT": {
        const t = ((el as HTMLInputElement).type || "text").toLowerCase();
        if (t === "hidden") return "";
        if (["button", "submit", "reset", "image"].includes(t)) return "button";
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "range") return "slider";
        if (t === "number") return "spinbutton";
        if (t === "search") return "searchbox";
        if (t === "file") return "button";
        return el.hasAttribute("list") ? "combobox" : "textbox";
      }
      case "TEXTAREA":
        return "textbox";
      case "SELECT":
        return (el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1 ? "listbox" : "combobox";
      case "OPTION":
        return "option";
      case "IMG":
        return el.getAttribute("alt") === "" ? "" : "img";
      case "H1":
      case "H2":
      case "H3":
      case "H4":
      case "H5":
      case "H6":
        return "heading";
      case "NAV":
        return "navigation";
      case "MAIN":
        return "main";
      case "HEADER":
        return el.closest("article,aside,main,nav,section") ? "" : "banner";
      case "FOOTER":
        return el.closest("article,aside,main,nav,section") ? "" : "contentinfo";
      case "ASIDE":
        return "complementary";
      case "FORM":
        return "form";
      case "DIALOG":
        return "dialog";
      case "UL":
      case "OL":
        return "list";
      case "LI":
        return "listitem";
      case "TABLE":
        return "table";
      case "TR":
        return "row";
      case "TD":
        return "cell";
      case "TH":
        return "columnheader";
      case "ARTICLE":
        return "article";
      case "SECTION":
        return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "";
      default:
        return (el as HTMLElement).isContentEditable && !(el.parentElement as HTMLElement | null)?.isContentEditable ? "textbox" : "";
    }
  };

  const nameOf = (el: Element, role: string): string => {
    const label = el.getAttribute("aria-label");
    if (label?.trim()) return label;
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
      if (t.trim()) return t;
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      const labels = el.labels ? [...el.labels].map((l) => l.textContent ?? "").join(" ") : "";
      if (labels.trim()) return labels;
      if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) return el.value || el.type;
      if (el instanceof HTMLInputElement && el.type === "image") return el.alt || "submit";
    }
    if (el instanceof HTMLImageElement) return el.alt || el.title || "";
    if (["button", "link", "heading", "option", "tab", "menuitem", "cell", "columnheader", "rowheader", "listitem", "treeitem", "switch"].includes(role)) {
      const t = (el as HTMLElement).innerText ?? el.textContent ?? "";
      if (t.trim()) return t;
      const img = el.querySelector("img[alt],svg[aria-label],[title]");
      if (img) return img.getAttribute("alt") || img.getAttribute("aria-label") || img.getAttribute("title") || "";
    }
    return el.getAttribute("title") || el.getAttribute("placeholder") || "";
  };

  const hidden = (el: Element): boolean => {
    if (el.getAttribute("aria-hidden") === "true") return true;
    if ((el as HTMLElement).hidden) return true;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return true;
    if (cs.display === "contents") return false;
    const r = el.getBoundingClientRect();
    return r.width === 0 && r.height === 0 && cs.overflow !== "visible";
  };

  const ref = (el: Element) => {
    const id = "e" + ++w.__somnioNext!;
    refs.set(id, el);
    return id;
  };

  const describe = (el: Element, role: string, unnamed = false): string => {
    let s = role;
    const name = unnamed ? "" : clip(nameOf(el, role), role === "heading" || role === "link" || role === "button" ? 120 : 80);
    if (name) s += " " + q(name);
    if (role === "heading") {
      const lvl = el.getAttribute("aria-level") || (/^H([1-6])$/.exec(el.tagName)?.[1] ?? "");
      if (lvl) s += ` [level=${lvl}]`;
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
        if (el.checked) s += " [checked]";
      } else if (el instanceof HTMLInputElement && el.type === "password") {
        if (el.value) s += " [value=••••]";
      } else if (el.value) s += ` [value=${q(clip(el.value, 120))}]`;
      if (el.placeholder && el.placeholder !== nameOf(el, role)) s += ` [placeholder=${q(clip(el.placeholder, 60))}]`;
    } else if (el instanceof HTMLSelectElement) {
      const sel = [...el.selectedOptions].map((o) => o.label).join(", ");
      if (sel) s += ` [value=${q(clip(sel, 80))}]`;
    } else if (role === "textbox" && (el as HTMLElement).isContentEditable) {
      const v = (el as HTMLElement).innerText;
      if (v.trim()) s += ` [value=${q(clip(v, 120))}]`;
    }
    const aria = (k: string) => el.getAttribute(k);
    if (aria("aria-checked") === "true") s += " [checked]";
    if (aria("aria-pressed") === "true") s += " [pressed]";
    if (aria("aria-selected") === "true" || (el instanceof HTMLOptionElement && el.selected)) s += " [selected]";
    if (aria("aria-expanded")) s += ` [expanded=${aria("aria-expanded")}]`;
    if (aria("aria-disabled") === "true" || (el as HTMLButtonElement).disabled) s += " [disabled]";
    if (el instanceof HTMLAnchorElement && el.href && !el.href.startsWith("javascript:")) s += ` [href=${q(clip(el.getAttribute("href") ?? "", 100))}]`;
    if (INTERACTIVE.has(role) || (role === "img" && el.closest("a,button"))) s += ` [ref=${ref(el)}]`;
    else if (role === "textbox") s += ` [ref=${ref(el)}]`;
    return s;
  };

  const walk = (node: Element | ShadowRoot, depth: number) => {
    let text = "";
    const flush = () => {
      const t = clip(text, 300);
      if (t) push(depth, "text " + q(t));
      text = "";
    };
    for (const child of node.childNodes) {
      if (cut) return;
      if (child.nodeType === Node.TEXT_NODE) {
        text += " " + (child.textContent ?? "");
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      if (SKIP.has(el.tagName) || el.tagName === "svg" || hidden(el)) continue;
      const role = roleOf(el);
      const clickable = !role && (el as HTMLElement).onclick != null;
      if (role && SHOWN.has(role)) {
        flush();
        // Headings, items and cells holding only text print as one line named by that text.
        const textOnly = CONTAINERS.has(role) && !el.querySelector(NESTED);
        const line = describe(el, role, CONTAINERS.has(role) && !textOnly && role !== "heading");
        const at = lines.length;
        push(depth, line);
        if (!LEAF.has(role) && !textOnly) {
          walk(el, depth + 1);
          // Structure with nothing in it (layout rows, empty cells) is noise.
          if (lines.length === at + 1 && STRUCTURE.has(line)) {
            size -= lines[at].length + 1;
            lines.pop();
          }
        }
        else if (el instanceof HTMLSelectElement) for (const o of el.options) push(depth + 1, `option ${q(clip(o.label, 80))}${o.selected ? " [selected]" : ""}`);
      } else if (clickable || (el as HTMLElement).tabIndex >= 0 && el.hasAttribute("tabindex") && !role) {
        flush();
        // A small focusable or clickable box is a control; a big one is just a container.
        const inner = (el as HTMLElement).innerText ?? "";
        if (inner.length <= 120 && !el.querySelector(NESTED)) push(depth, `clickable${inner.trim() ? " " + q(clip(inner, 120)) : ""} [ref=${ref(el)}]`);
        else {
          walk(el, depth);
          if (el.shadowRoot) walk(el.shadowRoot, depth);
        }
      } else {
        const block = !["inline", "contents"].includes(getComputedStyle(el).display);
        if (block) flush();
        walk(el, depth);
        if (el.shadowRoot) walk(el.shadowRoot, depth);
        if (block) flush();
      }
    }
    flush();
  };

  if (document.body) walk(document.body, 0);
  const head = `Page: ${document.title || "(untitled)"}\nURL: ${location.href}\nViewport: ${innerWidth}x${innerHeight}, scrolled ${Math.round(scrollY)} of ${Math.max(0, document.documentElement.scrollHeight - innerHeight)}`;
  return head + "\n\n" + (lines.join("\n") || "(empty page)") + (cut ? "\n… (cut: use browser_text, browser_find or scroll for more)" : "");
}

/**
 * Scrolls a ref (or a CSS selector) into view and returns where to click it, in viewport pixels,
 * and whether a click there would land on it.
 */
export function locate(arg: { ref?: string; selector?: string }): { x: number; y: number; hit: boolean; label: string; covered?: string } | { error: string } {
  const w = window as RefWindow;
  let el: Element | null | undefined;
  if (arg.ref) {
    el = w.__somnioRefs?.get(arg.ref);
    if (!el) return { error: `Unknown ref ${arg.ref}: take a new browser_snapshot` };
    if (!el.isConnected) return { error: `Ref ${arg.ref} is no longer on the page: take a new browser_snapshot` };
  } else if (arg.selector) {
    try {
      el = document.querySelector(arg.selector);
    } catch {
      return { error: `Invalid selector ${arg.selector}` };
    }
    if (!el) return { error: `Nothing matches ${arg.selector}` };
  } else return { error: "Give a ref or a selector" };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + Math.min(r.width / 2, Math.max(1, r.width - 1)));
  const y = Math.round(r.top + Math.min(r.height / 2, Math.max(1, r.height - 1)));
  const top = document.elementFromPoint(x, y);
  const hit = !!top && (top === el || el.contains(top) || top.contains(el) && top.tagName === "LABEL");
  const label = (el.getAttribute("aria-label") || (el as HTMLElement).innerText || ((el as HTMLInputElement).type === "password" ? "" : (el as HTMLInputElement).value) || el.tagName.toLowerCase()).replace(/\s+/g, " ").trim().slice(0, 60);
  return { x, y, hit, label, covered: hit || !top ? undefined : top.tagName.toLowerCase() + (top.id ? "#" + top.id : "") };
}

/** Clicks an element from script, for when a real click would land on something covering it. */
export function scriptClick(arg: { ref?: string; selector?: string }): boolean {
  const el = arg.ref ? (window as RefWindow).__somnioRefs?.get(arg.ref) : arg.selector ? document.querySelector(arg.selector) : null;
  if (!(el instanceof HTMLElement)) return false;
  el.click();
  return true;
}

/** Focuses a field and, when asked, selects its content so typing replaces it. */
export function focusField(arg: { ref?: string; selector?: string; clear: boolean }): { ok: true; label: string } | { error: string } {
  const el = arg.ref ? (window as RefWindow).__somnioRefs?.get(arg.ref) : arg.selector ? document.querySelector(arg.selector) : (document.activeElement as Element | null);
  if (!(el instanceof HTMLElement)) return { error: arg.ref ? `Unknown ref ${arg.ref}: take a new browser_snapshot` : "No field to type into" };
  el.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
  el.focus();
  if (arg.clear) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
    else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  }
  const label = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || el.tagName.toLowerCase()).slice(0, 60);
  return { ok: true, label };
}

/** Picks options of a <select> by value or label. */
export function selectOption(arg: { ref?: string; selector?: string; values: string[] }): string {
  const el = arg.ref ? (window as RefWindow).__somnioRefs?.get(arg.ref) : arg.selector ? document.querySelector(arg.selector) : null;
  if (!(el instanceof HTMLSelectElement)) return "Not a <select>: click the control and pick from what opens instead";
  const picked: string[] = [];
  for (const o of el.options) {
    const on = arg.values.some((v) => v === o.value || v === o.label || v.toLowerCase() === o.label.trim().toLowerCase());
    if (on && (el.multiple || picked.length === 0)) picked.push(o.label);
    o.selected = on && (el.multiple || picked[picked.length - 1] === o.label);
  }
  if (!picked.length) return `No option matches ${arg.values.join(", ")}`;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return `Selected ${picked.join(", ")}`;
}

/** The page's visible text, from a scroll position on. */
export function pageText(arg: { maxChars: number; selector?: string }): string {
  const root = arg.selector ? document.querySelector(arg.selector) : document.body;
  if (!root) return arg.selector ? `Nothing matches ${arg.selector}` : "(empty page)";
  const t = ((root as HTMLElement).innerText ?? root.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
  const head = `Page: ${document.title || "(untitled)"}\nURL: ${location.href}\n\n`;
  return head + (t.length > arg.maxChars ? t.slice(0, arg.maxChars) + `\n… (${t.length - arg.maxChars} more characters)` : t || "(no text)");
}

/** Scrolls the page, or the scrollable element under a ref. */
export function scrollPage(arg: { ref?: string; dx: number; dy: number }): string {
  const el = arg.ref ? (window as RefWindow).__somnioRefs?.get(arg.ref) : undefined;
  if (arg.ref && !el) return `Unknown ref ${arg.ref}: take a new browser_snapshot`;
  if (el && !arg.dx && !arg.dy) {
    el.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
    return "Scrolled it into view";
  }
  let target: Element | null = el ?? null;
  while (target && target !== document.documentElement) {
    const cs = getComputedStyle(target);
    if (/(auto|scroll)/.test(cs.overflowY + cs.overflowX) && (target.scrollHeight > target.clientHeight || target.scrollWidth > target.clientWidth)) break;
    target = target.parentElement;
  }
  if (target && target !== document.documentElement) target.scrollBy({ left: arg.dx, top: arg.dy, behavior: "instant" as ScrollBehavior });
  else scrollBy({ left: arg.dx, top: arg.dy, behavior: "instant" as ScrollBehavior });
  return `Scrolled to ${Math.round(scrollY)} of ${Math.max(0, document.documentElement.scrollHeight - innerHeight)}`;
}

/** Finds elements whose text, label or placeholder contains a phrase; gives them refs. */
export function findText(arg: { text: string; limit: number }): string {
  const w = window as RefWindow;
  if (!w.__somnioRefs) {
    w.__somnioRefs = new Map();
    w.__somnioNext = 0;
  }
  const needle = arg.text.toLowerCase();
  const out: string[] = [];
  const seen = new Set<Element>();
  const all = document.body ? document.body.querySelectorAll("*") : [];
  for (const el of all) {
    if (out.length >= arg.limit) break;
    if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(el.tagName)) continue;
    const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join(" ");
    const attrs = [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("alt"), (el as HTMLInputElement).type === "password" ? "" : (el as HTMLInputElement).value].filter(Boolean).join(" ");
    if (!(own + " " + attrs).toLowerCase().includes(needle)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const target = el.closest("a,button,input,textarea,select,label,summary,[role],[onclick],[tabindex]") ?? el;
    if (seen.has(target)) continue;
    seen.add(target);
    let id = [...w.__somnioRefs.entries()].find(([, e]) => e === target)?.[0];
    if (!id) {
      id = "e" + ++w.__somnioNext!;
      w.__somnioRefs.set(id, target);
    }
    const txt = ((target as HTMLElement).innerText || attrs || own).replace(/\s+/g, " ").trim().slice(0, 100);
    out.push(`- ${target.tagName.toLowerCase()} ${JSON.stringify(txt)} [ref=${id}]${r.top < 0 || r.top > innerHeight ? " (off screen)" : ""}`);
  }
  return out.length ? out.join("\n") : `Nothing on the page contains ${JSON.stringify(arg.text)}`;
}

/** Whether some text is on the page now. */
export function hasText(arg: { text: string }): boolean {
  return (document.body?.innerText ?? "").toLowerCase().includes(arg.text.toLowerCase());
}
