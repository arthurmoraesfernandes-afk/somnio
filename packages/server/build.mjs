// Bundles the server into one ESM file. The Claude Agent SDK stays external because it
// resolves its own platform binary relative to its package directory.
import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: true,
  external: ["@anthropic-ai/claude-agent-sdk", "@lydell/node-pty", "bufferutil", "utf-8-validate"],
  banner: {
    js: "import { createRequire as __somnioCreateRequire } from 'node:module'; const require = __somnioCreateRequire(import.meta.url);",
  },
};

await build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist/somnio-server.mjs" });
await build({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/index.mjs" });
console.log("server built");
