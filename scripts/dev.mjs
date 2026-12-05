// Runs the server (with live rebuild) and the Vite dev server together.
import { spawn } from "node:child_process";

const run = (cmd, args, env = {}) => {
  const p = spawn(cmd, args, { stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, ...env } });
  p.on("exit", (code) => process.exit(code ?? 0));
  return p;
};

run("npx", ["tsx", "watch", "packages/server/src/main.ts", "--port", "4317"]);
run("npm", ["run", "dev", "-w", "@somnio/web"]);
console.log("\n  Somnio dev UI: http://localhost:5317\n");
