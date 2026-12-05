// npm installs only the host's own Claude SDK binary package. A macOS build makes both arm64 and
// x64 apps, so fetch the other architecture's package into node_modules before packaging; each
// app then keeps only its own (see the "files" filter in electron-builder.json).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const scope = path.join(root, "node_modules/@anthropic-ai");
const version = JSON.parse(fs.readFileSync(path.join(scope, "claude-agent-sdk/package.json"), "utf8")).version;
const wanted = process.platform === "darwin" ? ["darwin-arm64", "darwin-x64"] : [];

for (const target of wanted) {
  const name = `claude-agent-sdk-${target}`;
  const dest = path.join(scope, name);
  if (fs.existsSync(path.join(dest, "package.json"))) continue;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "somnio-sdk-"));
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const tgz = execFileSync(npm, ["pack", "--silent", `@anthropic-ai/${name}@${version}`, "--pack-destination", tmp], { encoding: "utf8" }).trim().split("\n").pop();
  fs.mkdirSync(dest, { recursive: true });
  execFileSync("tar", ["-xzf", path.join(tmp, tgz), "--strip-components=1", "-C", dest]);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`staged @anthropic-ai/${name}@${version}`);
}
