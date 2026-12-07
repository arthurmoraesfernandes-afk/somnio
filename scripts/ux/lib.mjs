// Helpers for UX journeys against a running app started by launch.mjs.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright"); // global install in cloud sessions

export const OUT = process.env.UX_OUT ?? "/tmp/ux/out";

/** Attaches to the app's main window. */
export async function attach(port = 9333) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const pages = browser.contexts().flatMap((c) => c.pages());
  const page = pages.find((p) => !p.url().includes("quick=1") && p.url().startsWith("http")) ?? pages[0];
  const errors = [];
  page.on("console", (m) => { if ((m.type() === "error" || m.type() === "warning") && !/ERR_CERT_AUTHORITY_INVALID|ERR_TUNNEL|ERR_PROXY/.test(m.text())) errors.push(`${m.type()}: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  return {
    browser, page, errors,
    /** Real window resize (the OS window, not emulation). */
    async size(width, height) {
      const r = await fetch(`http://127.0.0.1:${port + 1}/size?w=${width}&h=${height}`);
      if (!r.ok) throw new Error(await r.text());
      await page.waitForTimeout(300);
    },
    /** Calls the server's JSON-RPC from inside the page with the app's token. */
    rpc: (method, params) => page.evaluate(([m, p]) => new Promise((resolve, reject) => {
      const token = sessionStorage.getItem("somnio-token");
      const ws = new WebSocket(`${location.origin.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
      ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }));
      ws.onmessage = (e) => { const r = JSON.parse(e.data); if (r.id === 1) { ws.close(); r.error ? reject(new Error(r.error.message)) : resolve(r.result); } };
      ws.onerror = () => reject(new Error("ws error"));
    }), [method, params]),
    /** Runs code in Electron's main process (`electron` is in scope). */
    main: async (js) => (await fetch(`http://127.0.0.1:${port + 1}/eval?js=${encodeURIComponent(js)}`)).json(),
    async shot(name) {
      fs.mkdirSync(OUT, { recursive: true });
      const file = path.join(OUT, `${name}.png`);
      await page.screenshot({ path: file });
      return file;
    },
    /** Layout problems a user would see: page-level overflow, things poking out of the window, clipped text in buttons, unnamed icon buttons. */
    audit: () => page.evaluate(() => {
      const out = [];
      const W = innerWidth, H = innerHeight;
      const de = document.documentElement;
      if (de.scrollWidth > de.clientWidth + 1) out.push(`page scrolls sideways: ${de.scrollWidth} > ${de.clientWidth}`);
      const label = (el) => {
        const id = el.id ? `#${el.id}` : "";
        const cls = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
        return `${el.tagName.toLowerCase()}${id}${cls}`;
      };
      const visible = (el) => { const s = getComputedStyle(el); return s.visibility !== "hidden" && s.display !== "none" && +s.opacity > 0; };
      // Clipped by an ancestor that hides overflow?
      const clippedBy = (el, r) => {
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const s = getComputedStyle(p);
          if (/(hidden|auto|scroll|clip)/.test(s.overflowX + s.overflowY)) {
            const pr = p.getBoundingClientRect();
            if (r.right <= pr.right + 1 && r.left >= pr.left - 1 && r.bottom <= pr.bottom + 1 && r.top >= pr.top - 1) return false; // inside: fine
            if (pr.right <= W + 1 && pr.bottom <= H + 1) return true; // its scroller is on screen
          }
        }
        return false;
      };
      for (const el of document.querySelectorAll("button, a, input, select, textarea, [role=button], [role=menuitem], .popover, [role=dialog], [role=menu]")) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if ((r.right > W + 1 || r.left < -1 || r.bottom > H + 1) && !clippedBy(el, r)) out.push(`outside window: ${label(el)} ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)} "${(el.textContent || el.getAttribute("title") || "").trim().slice(0, 30)}"`);
        if (el.matches("button, [role=button], a") && !(el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent.trim() || el.querySelector("[title],[aria-label]")))
          out.push(`unnamed control: ${label(el)} at ${Math.round(r.left)},${Math.round(r.top)}`);
      }
      // Text overflowing its own box with no ellipsis.
      for (const el of document.querySelectorAll("button, .chip, [class*=title], [class*=label], h1, h2, h3")) {
        if (!visible(el) || !el.clientWidth) continue;
        const s = getComputedStyle(el);
        if (el.scrollWidth > el.clientWidth + 2 && s.textOverflow !== "ellipsis" && s.overflowX !== "auto" && s.overflowX !== "scroll") out.push(`text overflows: ${label(el)} "${el.textContent.trim().slice(0, 40)}" (${el.scrollWidth}>${el.clientWidth})`);
      }
      return [...new Set(out)];
    }),
  };
}

export function report(name, items) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.appendFileSync(path.join(OUT, "report.txt"), `\n## ${name}\n${items.length ? items.map((i) => `- ${i}`).join("\n") : "- ok"}\n`);
  if (items.length) console.log(`[${name}]\n  ${items.join("\n  ")}`);
}
