#!/usr/bin/env node
import { exec } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startServer } from "./server.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = arg("web") ?? process.env.SOMNIO_WEB_DIR ?? path.resolve(here, "../../../apps/web/dist");

const server = await startServer({
  port: Number(arg("port") ?? process.env.SOMNIO_PORT ?? 4317),
  host: arg("host") ?? process.env.SOMNIO_HOST ?? "127.0.0.1",
  dataDir: arg("data") ?? undefined,
  webDir,
  token: arg("token") ?? process.env.SOMNIO_TOKEN,
});

console.log(`Somnio is running at ${server.url}`);
if (process.argv.includes("--open")) {
  const cmd = process.platform === "win32" ? `start "" "${server.url}"` : process.platform === "darwin" ? `open ${server.url}` : `xdg-open ${server.url}`;
  exec(cmd, { windowsHide: true }, () => undefined);
}

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await server.close().catch(() => undefined);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
