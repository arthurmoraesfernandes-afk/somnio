// After electron-builder: every packaged app must carry exactly one Claude SDK binary, for its
// own platform and architecture, and the release folder must hold the installers and the update
// metadata the auto-updater reads. Prints artifact sizes. With --release it also requires the
// update manifests to list only what the updater installs (CI builds the deb separately).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const release = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../release");
const version = JSON.parse(fs.readFileSync(path.join(release, "../package.json"), "utf8")).version;
const strict = process.argv.includes("--release");
const fail = (msg) => {
  console.error(`verify-package: ${msg}`);
  process.exitCode = 1;
};

const apps = {
  win32: [["win-unpacked/resources", "win32-x64"]],
  darwin: [
    ["mac-arm64/Somnio.app/Contents/Resources", "darwin-arm64"],
    ["mac/Somnio.app/Contents/Resources", "darwin-x64"],
  ],
  linux: [["linux-unpacked/resources", "linux-x64"]],
}[process.platform];

for (const [resources, target] of apps) {
  const pty = path.join(release, resources, "app.asar.unpacked/node_modules/@lydell");
  const ptyPkgs = fs.existsSync(pty) ? fs.readdirSync(pty).filter((d) => d.startsWith("node-pty-")) : [];
  if (!fs.existsSync(path.join(pty, "node-pty"))) fail(`${resources}: no unpacked @lydell/node-pty`);
  else if (ptyPkgs.length !== 1 || ptyPkgs[0] !== `node-pty-${target}`) fail(`${resources}: expected only node-pty-${target}, found [${ptyPkgs.join(", ")}]`);
  const scope = path.join(release, resources, "app.asar.unpacked/node_modules/@anthropic-ai");
  if (!fs.existsSync(scope)) {
    fail(`${resources}: no unpacked @anthropic-ai modules`);
    continue;
  }
  const binaries = fs.readdirSync(scope).filter((d) => d.startsWith("claude-agent-sdk-"));
  if (binaries.length !== 1 || binaries[0] !== `claude-agent-sdk-${target}`) fail(`${resources}: expected only claude-agent-sdk-${target}, found [${binaries.join(", ")}]`);
  const exe = path.join(scope, `claude-agent-sdk-${target}`, process.platform === "win32" ? "claude.exe" : "claude");
  if (!fs.existsSync(exe)) fail(`${resources}: missing ${path.relative(scope, exe)}`);
  else if (process.platform !== "win32" && !(fs.statSync(exe).mode & 0o111)) fail(`${resources}: ${path.relative(scope, exe)} is not executable`);
  else if (target === `${process.platform}-${process.arch}`) {
    // The bundled CLI is the fallback when no claude resolves on PATH: it must run on its own.
    try {
      const out = execFileSync(exe, ["--version"], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: "" } }).trim();
      console.log(`bundled claude ${out} (${target})`);
    } catch (e) {
      fail(`${resources}: bundled claude --version failed: ${e.message}`);
    }
  }
}

const expected = {
  win32: [`Somnio-Setup-${version}.exe`, `Somnio-Setup-${version}.exe.blockmap`, "latest.yml"],
  darwin: ["arm64", "x64"].flatMap((a) => [`Somnio-${version}-mac-${a}.dmg`, `Somnio-${version}-mac-${a}.zip`, `Somnio-${version}-mac-${a}.zip.blockmap`]).concat("latest-mac.yml"),
  linux: [`Somnio-${version}-linux-x86_64.AppImage`, `Somnio-${version}-linux-amd64.deb`, "latest-linux.yml"],
}[process.platform];
for (const f of expected) {
  const p = path.join(release, f);
  if (!fs.existsSync(p)) fail(`missing ${f}`);
  else if (fs.statSync(p).size === 0) fail(`empty ${f}`);
  else console.log(`${(fs.statSync(p).size / 1048576).toFixed(1).padStart(8)} MiB  ${f}`);
}
/** File names listed under `files:` in an electron-builder update manifest. */
function manifestFiles(name) {
  const p = path.join(release, name);
  if (!fs.existsSync(p)) return [];
  return [...fs.readFileSync(p, "utf8").matchAll(/^\s*-\s*url:\s*(\S+)\s*$/gm)].map((m) => m[1]);
}
if (process.platform === "darwin") {
  // The private-feed updater can't tell a dmg from a zip by URL, so the manifest must hold only the two zips.
  const want = ["arm64", "x64"].map((a) => `Somnio-${version}-mac-${a}.zip`).sort();
  const got = manifestFiles("latest-mac.yml").sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`latest-mac.yml lists [${got.join(", ")}], expected [${want.join(", ")}]`);
}
if (process.platform === "linux" && strict) {
  const want = [`Somnio-${version}-linux-x86_64.AppImage`];
  const got = manifestFiles("latest-linux.yml");
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`latest-linux.yml lists [${got.join(", ")}], expected only the AppImage`);
}
if (process.platform === "win32") {
  const got = manifestFiles("latest.yml");
  if (JSON.stringify(got) !== JSON.stringify([`Somnio-Setup-${version}.exe`])) fail(`latest.yml lists [${got.join(", ")}]`);
}
