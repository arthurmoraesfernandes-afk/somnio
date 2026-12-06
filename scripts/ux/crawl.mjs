// Clicks every visible control in each view one at a time (skipping destructive ones), then
// screenshots and audits what it opened, presses Escape and returns to the view.
//   node scripts/ux/crawl.mjs [view...]   views: new settings harness library artifacts art tasks session:<title>
import { attach, report } from "./lib.mjs";

const s = await attach(Number(process.env.UX_PORT ?? 9333));
const { page } = s;
page.setDefaultTimeout(5000);
const SKIP = /delete|archive|remove|trash|reset|sign ?out|log ?out|uninstall|forget|clear|quit|close window|minimi|maximi|update|install|stop|discard|revert|rescan|dictate|browse|send/i;
const views = process.argv.slice(2).length ? process.argv.slice(2) : ["new", "settings", "harness", "library", "artifacts", "art", "tasks", "session:Release notes", "session:Cart total"];
const tag = process.env.UX_TAG ?? "crawl";

async function go(v) {
  await page.keyboard.press("Escape");
  // The session header's folder chip filters the list by folder: clear it so rows stay findable.
  await page.click(".sb-folder button").catch(() => undefined);
  if (v.startsWith("session:")) await page.click(`.sb-row:has-text("${v.slice(8)}")`);
  else if (v === "tasks") await page.click("[title='Scheduled tasks']");
  else await page.locator(".sb-nav-item").getByText(v === "new" ? "New" : v[0].toUpperCase() + v.slice(1), { exact: true }).click();
  await page.waitForTimeout(900);
}

const controls = () => page.$$eval("main button, main [role=button], main [role=tab], .sb-session-head button, header button", (els) => els
  .filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.height && r.bottom < innerHeight && r.right < innerWidth && !e.disabled; })
  .map((e, i) => { e.dataset.uxIdx = String(i); return { idx: i, name: (e.getAttribute("aria-label") || e.getAttribute("title") || e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40) }; }));

for (const v of views) {
  await go(v);
  const vname = v.replace(/[^a-z0-9]+/gi, "_");
  await s.shot(`${tag}-${vname}`);
  report(`${tag} ${v}`, [...(await s.audit()), ...s.errors.splice(0)]);
  const list = await controls();
  const seen = new Set();
  for (const c of list) {
    if (!c.name || SKIP.test(c.name) || seen.has(c.name)) continue;
    seen.add(c.name);
    try {
      await go(v);
      await controls(); // re-tag
      const el = await page.$(`[data-ux-idx="${c.idx}"]`);
      if (!el) continue;
      const nameNow = ((await el.getAttribute("aria-label")) || (await el.getAttribute("title")) || (await el.textContent()) || "").trim().replace(/\s+/g, " ").slice(0, 40);
      if (nameNow !== c.name) continue;
      await el.click({ timeout: 3000 });
      if (page.isClosed()) break;
      await page.waitForTimeout(500);
      const issues = [...(await s.audit()), ...s.errors.splice(0)];
      const shot = `${tag}-${vname}-${c.name.replace(/[^a-z0-9]+/gi, "_").slice(0, 30)}`;
      await s.shot(shot);
      report(`${tag} ${v} > ${c.name}`, issues);
    } catch (e) {
      report(`${tag} ${v} > ${c.name}`, [`click failed: ${String(e.message).split("\n")[0]}`]);
    }
  }
}
await page.keyboard.press("Escape");
await s.browser.close();
