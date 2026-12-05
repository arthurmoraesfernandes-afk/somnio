// Manual releases, one OS at a time, pinned to the tag `v<version>`:
//
//   git tag v<version> && git push origin v<version>   # on a reviewed commit of main
//   node apps/desktop/scripts/release.mjs               # on each OS: build, verify, upload to the draft
//   node apps/desktop/scripts/release.mjs --finalize    # check every OS's assets, then publish
//
// Builds never talk to GitHub (`--publish never`); only verified files are uploaded, with one token,
// to one draft release, and a published release is never modified. Needs GH_TOKEN (or a signed-in
// GitHub CLI) with write access. `--finalize --allow-missing=mac` publishes without an OS's assets
// (that OS then gets no update).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(desktop, "../..");
const releaseDir = path.join(desktop, "release");
const config = JSON.parse(fs.readFileSync(path.join(desktop, "electron-builder.json"), "utf8"));
const { owner, repo } = config.publish[0];
const version = JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8")).version;
const tag = `v${version}`;
const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === name || a.startsWith(`${name}=`));

/** Expected assets per OS, keyed by the update manifest that lists the updatable ones. */
const ASSETS = {
  win: { manifest: "latest.yml", files: [`Somnio-Setup-${version}.exe`, `Somnio-Setup-${version}.exe.blockmap`] },
  mac: {
    manifest: "latest-mac.yml",
    files: ["arm64", "x64"].flatMap((a) => [`Somnio-${version}-mac-${a}.dmg`, `Somnio-${version}-mac-${a}.zip`, `Somnio-${version}-mac-${a}.zip.blockmap`]),
  },
  linux: { manifest: "latest-linux.yml", files: [`Somnio-${version}-linux-x86_64.AppImage`, `Somnio-${version}-linux-amd64.deb`] },
};
const thisOs = { win32: "win", darwin: "mac", linux: "linux" }[process.platform];

// No shell anywhere: paths with spaces stay single arguments.
const run = (file, argv, opts = {}) => execFileSync(file, argv, { stdio: "inherit", ...opts });
const out = (file, argv) => execFileSync(file, argv, { encoding: "utf8" }).trim();
const node = (script, argv, opts) => run(process.execPath, [script, ...argv], opts);
const npmCli = process.env.npm_execpath && /\.c?js$/.test(process.env.npm_execpath) ? process.env.npm_execpath : null;
const npm = (argv, opts) => (npmCli ? node(npmCli, argv, opts) : run(process.platform === "win32" ? "npm.cmd" : "npm", argv, { ...opts, shell: process.platform === "win32" }));

function token() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try {
    return out("gh", ["auth", "token"]);
  } catch {
    throw new Error("set GH_TOKEN or sign in with `gh auth login`");
  }
}
const auth = token();

async function api(method, url, body, headers = {}) {
  const res = await fetch(url.startsWith("https://") ? url : `https://api.github.com/repos/${owner}/${repo}${url}`, {
    method,
    headers: { authorization: `Bearer ${auth}`, accept: "application/vnd.github+json", "user-agent": "somnio-release", ...headers },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

/** The release for `tag`, drafts included, following pagination. */
async function findRelease() {
  for (let page = 1; ; page++) {
    const list = await api("GET", `/releases?per_page=100&page=${page}`);
    const hit = list.find((r) => r.tag_name === tag);
    if (hit) return api("GET", `/releases/${hit.id}`);
    if (list.length < 100) return null;
  }
}

/** The commit the remote tag points at (peeled for annotated tags). */
function remoteTagCommit() {
  const lines = out("git", ["-C", root, "ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).split("\n").filter(Boolean);
  const peeled = lines.find((l) => l.endsWith("^{}")) ?? lines[0];
  return peeled?.split(/\s+/)[0] ?? null;
}

/** Names listed under `files:` in an electron-builder update manifest. */
const manifestFiles = (text) => [...text.matchAll(/^\s*-\s*url:\s*(\S+)\s*$/gm)].map((m) => m[1]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

if (flag("--finalize")) {
  const allow = new Set((flag("--allow-missing")?.split("=")[1] ?? "").split(",").filter(Boolean));
  const commit = remoteTagCommit();
  if (!commit) throw new Error(`tag ${tag} is not on origin`);
  const release = await findRelease();
  if (!release) throw new Error(`no release for ${tag}`);
  if (!release.draft) {
    console.log(`${tag} is already published`);
    process.exit(0);
  }
  if (release.target_commitish !== commit) throw new Error(`draft targets ${release.target_commitish}, tag is at ${commit}`);
  const assets = new Map(release.assets.map((a) => [a.name, a]));
  const problems = [];
  for (const [os, { manifest, files }] of Object.entries(ASSETS)) {
    if (allow.has(os)) continue;
    for (const f of [manifest, ...files]) if (!assets.has(f)) problems.push(`${os}: missing ${f}`);
    if (!assets.has(manifest)) continue;
    const res = await fetch(assets.get(manifest).url, { headers: { authorization: `Bearer ${auth}`, accept: "application/octet-stream", "user-agent": "somnio-release" } });
    const text = await res.text();
    if (!new RegExp(`^version:\\s*${escapeRe(version)}\\s*$`, "m").test(text)) problems.push(`${os}: ${manifest} is not for ${version}`);
    for (const name of manifestFiles(text)) {
      const size = Number(new RegExp(`url:\\s*${escapeRe(name)}\\s*\\n(?:\\s+\\w+:.*\\n)*?\\s+size:\\s*(\\d+)`).exec(text)?.[1]);
      const asset = assets.get(name);
      if (!asset) problems.push(`${os}: ${manifest} lists ${name}, which is not uploaded`);
      else if (size && asset.size !== size) problems.push(`${os}: ${name} is ${asset.size} bytes, manifest says ${size}`);
    }
  }
  if (problems.length) throw new Error(`not publishing ${tag}:\n  ${problems.join("\n  ")}`);
  await api("PATCH", `/releases/${release.id}`, { draft: false, make_latest: "true" });
  console.log(`published ${release.html_url}`);
  process.exit(0);
}

// --- build, verify and upload this OS's installers ---
if (process.platform !== "darwin" && process.arch !== "x64") throw new Error(`${process.platform} releases are built on x64 hosts (this is ${process.arch})`);
const commit = remoteTagCommit();
if (!commit) throw new Error(`push the tag first: git tag ${tag} && git push origin ${tag}`);
if (!flag("--force")) {
  if (out("git", ["-C", root, "status", "--porcelain"])) throw new Error("working tree is not clean (--force overrides)");
  if (out("git", ["-C", root, "rev-parse", "HEAD"]) !== commit) throw new Error(`HEAD is not ${tag} (${commit}); check out the tag (--force overrides)`);
}
let release = await findRelease();
if (release && !release.draft) throw new Error(`${tag} is already published; bump the version`);
if (release && release.target_commitish !== commit) throw new Error(`draft ${tag} targets ${release.target_commitish}, not ${commit}`);

// Builds get no GitHub credentials and never publish.
const buildEnv = { ...process.env };
for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GITHUB_RELEASE_TOKEN", "EP_PRE_RELEASE", "EP_PRELEASE", "EP_DRAFT"]) delete buildEnv[k];
fs.rmSync(releaseDir, { recursive: true, force: true });
node(path.join(desktop, "scripts/stage-sdk-binaries.mjs"), [], { env: buildEnv });
npm(["run", "build"], { cwd: root, env: buildEnv });
const builderCli = path.join(root, "node_modules/electron-builder/cli.js");
const builder = (...a) => node(builderCli, ["--config", "electron-builder.json", "--publish", "never", ...a], { cwd: desktop, env: buildEnv });
if (process.platform === "darwin") {
  // Without a Developer ID (CSC_LINK), sign ad hoc so Apple silicon launches the app; the app
  // keeps its own updates off until it is Developer ID signed.
  if (!process.env.CSC_LINK) buildEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  builder("--mac", ...(process.env.CSC_LINK ? [] : ["-c.mac.identity=-"]));
} else if (process.platform === "linux") {
  // The deb goes first so the AppImage pass writes latest-linux.yml with only the AppImage, the one
  // Linux package the updater installs.
  builder("--linux", "deb", "--x64");
  builder("--linux", "AppImage", "--x64");
} else {
  builder("--win", "--x64");
}
node(path.join(desktop, "scripts/verify-package.mjs"), ["--release"]);

// Upload: create the draft pinned to the tag's commit, then replace assets only while it is a draft.
release ??= await api("POST", "/releases", { tag_name: tag, target_commitish: commit, name: `Somnio ${version}`, draft: true, generate_release_notes: true });
const { manifest, files } = ASSETS[thisOs];
for (const name of [...files, manifest]) {
  const current = await api("GET", `/releases/${release.id}`);
  if (!current.draft) throw new Error(`${tag} was published during the upload; stopping`);
  const existing = current.assets.find((a) => a.name === name);
  if (existing) await api("DELETE", `/releases/assets/${existing.id}`);
  const data = fs.readFileSync(path.join(releaseDir, name));
  const uploadUrl = current.upload_url.replace(/\{.*\}$/, `?name=${encodeURIComponent(name)}`);
  await api("POST", uploadUrl, data, { "content-type": "application/octet-stream", "content-length": String(data.length) });
  console.log(`uploaded ${name}`);
}
console.log(`${thisOs} assets are on the draft ${tag}; run --finalize once every OS is uploaded`);
