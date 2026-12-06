// Starts the built Electron app against the demo HOME and keeps it running with a CDP port, so
// journey scripts can attach and detach (lib.mjs). Run under xvfb:
//   xvfb-run -a -s "-screen 0 2000x1400x24" node scripts/ux/launch.mjs [home] [port]
// Writes <home>/../launch.json with the port once the window is up. Ctrl+C to stop.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
const { _electron } = createRequire(import.meta.url)("playwright"); // global install in cloud sessions

const home = path.resolve(process.argv[2] ?? "/tmp/ux/home");
const port = Number(process.argv[3] ?? 9333);
const root = path.resolve(import.meta.dirname, "../..");
const env = { ...process.env, HOME: home, SOMNIO_HOME: path.join(home, ".somnio"), SOMNIO_DISABLE_AUTO_UPDATE: "1" };
for (const k of Object.keys(env)) if (k.startsWith("CLAUDE_CODE_") || k === "ANTHROPIC_BASE_URL") delete env[k];
if (process.env.SOMNIO_CLAUDE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = process.env.SOMNIO_CLAUDE_OAUTH_TOKEN;

const app = await _electron.launch({
  executablePath: path.join(root, "node_modules/electron/dist/electron"),
  args: [path.join(root, "apps/desktop"), "--no-sandbox", `--remote-debugging-port=${port}`],
  env,
  cwd: home,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
// Control port (CDP port + 1): GET /size?w=&h= resizes the real window; /eval?js= runs code in the main process.
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  try {
    if (u.pathname === "/size") {
      const [w, h] = [Number(u.searchParams.get("w")), Number(u.searchParams.get("h"))];
      await app.evaluate(({ BrowserWindow }, [w, h]) => { const win = BrowserWindow.getAllWindows().find((b) => b.isVisible()); win.unmaximize(); win.setMinimumSize(320, 240); win.setSize(w, h); }, [w, h]);
    } else if (u.pathname === "/eval") {
      const r = await app.evaluate((electron, js) => eval(js), u.searchParams.get("js"));
      return res.end(JSON.stringify(r ?? null));
    }
    res.end("ok");
  } catch (e) { res.statusCode = 500; res.end(String(e)); }
}).listen(port + 1, "127.0.0.1");
fs.writeFileSync(path.join(path.dirname(home), "launch.json"), JSON.stringify({ port, pid: app.process().pid }));
console.log(`somnio up, CDP :${port}`);
app.process().stdout?.on("data", (d) => process.stdout.write(d));
app.process().stderr?.on("data", (d) => process.stderr.write(d));
app.on("close", () => process.exit(0));
process.on("SIGINT", () => app.close().finally(() => process.exit(0)));
process.on("SIGTERM", () => app.close().finally(() => process.exit(0)));
