// Runs an ad-hoc journey snippet against the running app: `s` (lib.mjs session), `page`, `report`.
//   node scripts/ux/run.mjs 'await page.click("text=Settings"); await s.shot("settings")'
//   node scripts/ux/run.mjs -f journey.mjs
import fs from "node:fs";
import { attach, report } from "./lib.mjs";

const args = process.argv.slice(2);
const code = args[0] === "-f" ? fs.readFileSync(args[1], "utf8") : args.join(" ");
const s = await attach(Number(process.env.UX_PORT ?? 9333));
const page = s.page;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
try {
  const r = await new AsyncFunction("s", "page", "report", code)(s, page, report);
  if (r !== undefined) console.log(typeof r === "string" ? r : JSON.stringify(r, null, 1));
} finally {
  if (s.errors.length) console.log("console:\n  " + s.errors.join("\n  "));
  await s.browser.close();
}
