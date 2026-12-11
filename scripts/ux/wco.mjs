// Fails when any control sits under the native window buttons (minimize / maximize / close), or
// under a window drag region, where Electron turns its clicks into window moves.
// Visits every view, every Settings page, with the sidebar open and closed, at wide, medium and narrow sizes.
//   node scripts/ux/wco.mjs [port]        exit code 1 lists each overlap
// Needs a window with the controls overlay (Windows or Linux build started by launch.mjs).
import { attach, report } from "./lib.mjs";

const s = await attach(Number(process.argv[2] ?? 9333));
const { page } = s;
page.setDefaultTimeout(5000);
const sizes = (process.env.UX_SIZES ?? "1280x820,820x600,700x560").split(",").map((x) => x.split("x").map(Number));
const views = ["new", "settings", "harness", "library", "artifacts", "art", "tasks"];
// Show every imported session so there are sessions to open.
await s.rpc("settings.save", { ...(await s.rpc("settings.get")), showAll: true });

async function go(v) {
  await page.keyboard.press("Escape");
  await sidebar(true); // views are opened from the sidebar
  if (v === "tasks") await page.click("[title='Scheduled tasks']");
  else await page.locator(".sb-nav-item").getByText(v === "new" ? "New" : v[0].toUpperCase() + v.slice(1), { exact: true }).click();
  await page.waitForTimeout(700);
}

/** Interactive elements that intersect the window-controls rectangles. */
export const overlaps = () => page.evaluate(() => {
  const o = navigator.windowControlsOverlay;
  if (!o?.visible) return ["no window controls overlay: run the Windows or Linux build"];
  const t = o.getTitlebarAreaRect();
  const pad = 4;
  const zones = [
    { left: 0, right: t.x + pad, top: 0, bottom: t.height },
    { left: t.x + t.width - pad, right: innerWidth, top: 0, bottom: t.height },
  ].filter((z) => z.right - z.left > pad * 2);
  const out = [];
  const sel = "button, a[href], input, select, textarea, [role=button], [role=switch], [role=tab], [role=menuitem], [role=checkbox], [contenteditable=true]";
  for (const el of document.querySelectorAll(sel)) {
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || +st.opacity === 0 || st.pointerEvents === "none") continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    // Clipped away by a scroller above it? Use the visible part only.
    let top = r.top, bottom = r.bottom, left = r.left, right = r.right;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if (/(hidden|auto|scroll|clip)/.test(ps.overflowX + ps.overflowY)) {
        const pr = p.getBoundingClientRect();
        top = Math.max(top, pr.top); bottom = Math.min(bottom, pr.bottom); left = Math.max(left, pr.left); right = Math.min(right, pr.right);
      }
    }
    if (bottom - top < 1 || right - left < 1) continue;
    for (const z of zones) {
      if (left < z.right && right > z.left && top < z.bottom && bottom > z.top) {
        const cls = typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
        out.push(`${el.tagName.toLowerCase()}${cls} "${(el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30)}" at ${Math.round(left)},${Math.round(top)} ${Math.round(right - left)}x${Math.round(bottom - top)}`);
        break;
      }
    }
  }
  return [...new Set(out)];
});

/** Controls whose centre a drag region covers. Electron applies regions in document order, later
    ones winning, so a no-drag button before a sibling drag region that overlaps it cannot be clicked. */
export const dragged = () => page.evaluate(() => {
  const regions = [];
  for (const el of document.querySelectorAll("*")) {
    const v = getComputedStyle(el).getPropertyValue("-webkit-app-region");
    if (v !== "drag" && v !== "no-drag") continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height) regions.push({ drag: v === "drag", r });
  }
  if (!regions.some((g) => g.drag)) return [];
  const out = [];
  const sel = "button, a[href], input, select, textarea, [role=button], [role=switch], [role=tab], [role=menuitem], [role=checkbox]";
  for (const el of document.querySelectorAll(sel)) {
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || st.pointerEvents === "none") continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (document.elementFromPoint(x, y) && !el.contains(document.elementFromPoint(x, y))) continue; // covered or scrolled away
    let drag = false;
    for (const g of regions) if (x >= g.r.left && x < g.r.right && y >= g.r.top && y < g.r.bottom) drag = g.drag;
    if (drag) out.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30)}" in a drag region`);
  }
  return [...new Set(out)];
});

const found = [];
const check = async (name) => {
  await page.waitForTimeout(250);
  const items = [...(await overlaps()), ...(await dragged())];
  report(`wco ${name}`, items);
  for (const i of items) found.push(`${name}: ${i}`);
};
const sidebar = async (open) => {
  const has = await page.evaluate(() => document.querySelector(".app")?.classList.contains("with-sidebar"));
  if (has !== open) await page.keyboard.press("Control+Backslash");
  await page.waitForTimeout(300);
};

await page.waitForTimeout(1500);
const sessions = await page.$$eval(".sb-row", (els) => els.slice(0, 3).map((e) => e.textContent?.trim().slice(0, 20) ?? ""));
// Each place is checked with the sidebar shown, then hidden (headers then reach the left edge).
const both = async (name) => {
  await check(`${name}`);
  await sidebar(false);
  await check(`${name} no-sidebar`);
  await sidebar(true);
};
for (const [w, h] of sizes) {
  await s.size(w, h);
  await sidebar(true);
  const tag = `${w}x${h}`;
  for (const v of views) {
    try {
      await go(v);
    } catch (e) {
      found.push(`${tag} ${v}: could not open (${String(e).split("\n")[0]})`);
      continue;
    }
    await both(`${tag} ${v}`);
    if (v === "settings") {
      // Every Settings page: General, Profile, Review, each agent...
      const n = await page.locator(".settings-nav .snav").count();
      for (let i = 0; i < n; i++) {
        const item = page.locator(".settings-nav .snav").nth(i);
        const label = ((await item.getAttribute("title")) || (await item.textContent()) || String(i)).trim().slice(0, 20);
        // A narrow window's open sidebar covers the view: close it to reach the tab.
        if (w <= 760) await sidebar(false);
        try {
          await item.click();
        } catch (e) {
          found.push(`${tag} settings/${label}: could not open (${String(e).split("\n")[0]})`);
          continue;
        }
        await page.waitForTimeout(400);
        if (w <= 760) await check(`${tag} settings/${label}`);
        else await both(`${tag} settings/${label}`);
      }
    }
  }
  for (const id of sessions) {
    await page.locator(".sb-row", { hasText: id }).first().click().catch(() => undefined);
    await page.waitForTimeout(900);
    await both(`${tag} session ${id}`);
  }
}
await sidebar(true);
await s.browser.close();
if (found.length) {
  console.error(`\n${found.length} control(s) under the window buttons or a drag region:\n  ${found.join("\n  ")}`);
  process.exit(1);
}
console.log("wco: nothing under the window buttons or a drag region");
