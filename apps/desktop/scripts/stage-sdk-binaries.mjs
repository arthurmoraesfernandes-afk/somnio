// npm installs only the host's own Claude SDK and node-pty binary packages. A macOS build makes
// both arm64 and x64 apps, so fetch the other architecture's packages into node_modules before
// packaging; each app then keeps only its own (see the "files" filter in electron-builder.json).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const wanted = process.platform === "darwin" ? ["darwin-arm64", "darwin-x64"] : [];

for (const [scopeName, pkg] of [
  ["@anthropic-ai", "claude-agent-sdk"],
  ["@lydell", "node-pty"],
]) {
  const scope = path.join(root, "node_modules", scopeName);
  const version = JSON.parse(fs.readFileSync(path.join(scope, pkg, "package.json"), "utf8")).version;
  for (const target of wanted) {
    const name = `${pkg}-${target}`;
    const dest = path.join(scope, name);
    if (fs.existsSync(path.join(dest, "package.json"))) continue;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-sdk-"));
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const tgz = execFileSync(npm, ["pack", "--silent", `${scopeName}/${name}@${version}`, "--pack-destination", tmp], { encoding: "utf8" }).trim().split("\n").pop();
    fs.mkdirSync(dest, { recursive: true });
    execFileSync("tar", ["-xzf", path.join(tmp, tgz), "--strip-components=1", "-C", dest]);
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`staged ${scopeName}/${name}@${version}`);
  }
}
