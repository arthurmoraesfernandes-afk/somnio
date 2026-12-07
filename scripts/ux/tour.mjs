// Visits every top-level view in each theme and window size, with screenshots and layout audits.
//   node scripts/ux/tour.mjs [port]
import { attach, report } from "./lib.mjs";

const s = await attach(Number(process.argv[2] ?? 9333));
const { page } = s;
const LONG = "aaaaaaaa-0000-4000-8000-000000000002";
const views = ["", "settings", "harness", "library", "artifacts", "art", "tasks", "aaaaaaaa-0000-4000-8000-000000000001", LONG, "aaaaaaaa-0000-4000-8000-000000000004", "aaaaaaaa-0000-4000-8000-000000000003"];
const sizes = (process.env.UX_SIZES ?? "1440x900,1024x700,720x500").split(",").map((x) => x.split("x").map(Number));
const themes = (process.env.UX_THEMES ?? "light,dark").split(",");

for (const theme of themes) {
  await s.rpc("settings.save", { ...(await s.rpc("settings.get")), theme });
  for (const [w, h] of sizes) {
    await s.size(w, h);
    for (const v of views) {
      await page.evaluate((h) => { location.hash = h; }, v);
      await page.waitForTimeout(v.startsWith("aaaa") ? 1500 : 800);
      const name = `${theme}-${w}-${v.startsWith("aaaa") ? "s" + v.slice(-1) : v || "new"}`;
      await s.shot(name);
      report(name, [...(await s.audit()), ...s.errors.splice(0)]);
    }
  }
}
await s.browser.close();
