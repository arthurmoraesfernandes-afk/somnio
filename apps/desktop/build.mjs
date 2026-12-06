import fs from "node:fs";

import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  target: "node22",
  sourcemap: true,
  external: ["electron", "electron-updater", "@anthropic-ai/claude-agent-sdk", "@lydell/node-pty", "bufferutil", "utf-8-validate"],
};

await build({
  ...common,
  format: "esm",
  entryPoints: ["src/main.ts"],
  outfile: "dist/main.mjs",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
await build({ ...common, format: "cjs", entryPoints: ["src/preload.ts"], outfile: "dist/preload.cjs" });
// Tray icon, read at runtime from next to main.mjs (dist/** is what gets packaged).
fs.copyFileSync("build/icon.png", "dist/tray.png");
console.log("desktop built");
