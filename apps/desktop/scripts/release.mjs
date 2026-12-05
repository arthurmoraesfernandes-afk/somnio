// Manual releases, one OS at a time, pinned to the tag `v<version>`:
//
//   git tag v<version> && git push origin v<version>   # on a reviewed commit of main
//   node apps/desktop/scripts/release.mjs               # on each OS: build, verify, upload to the draft
//   node apps/desktop/scripts/release.mjs --finalize    # check every OS's assets, then publish
//
// Builds never talk to GitHub (`--publish never`); only verified files are uploaded, with one token,
// to one draft release, and a published release is never modified. Run one step at a time: GitHub
// has no conditional upload, so uploads and --finalize must not overlap. Needs GH_TOKEN (or a signed-in
// GitHub CLI) with write access. `--finalize --allow-missing=mac` publishes without an OS's assets
// (that OS then gets no update).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import yaml from "js-yaml";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(desktop, "../..");
const releaseDir = path.join(desktop, "release");
const config = JSON.parse(fs.readFileSync(path.join(desktop, "electron-builder.json"), "utf8"));
const { owner, repo } = config.publish[0];
const version = JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8")).version;
const tag = `v${version}`;
const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === name || a.startsWith(`${name}=`));

/** Expected assets per OS: its update manifest, every file, and exactly what the manifest lists. */
const ASSETS = {
  win: {
    manifest: "latest.yml",
    files: [`Somnio-Setup-${version}.exe`, `Somnio-Setup-${version}.exe.blockmap`],
    updates: [`Somnio-Setup-${version}.exe`],
  },
  mac: {
    manifest: "latest-mac.yml",
    files: ["arm64", "x64"].flatMap((a) => [`Somnio-${version}-mac-${a}.dmg`, `Somnio-${version}-mac-${a}.zip`, `Somnio-${version}-mac-${a}.zip.blockmap`]),
    updates: ["arm64", "x64"].map((a) => `Somnio-${version}-mac-${a}.zip`),
  },
  linux: {
    manifest: "latest-linux.yml",
    files: [`Somnio-${version}-linux-x86_64.AppImage`, `Somnio-${version}-linux-amd64.deb`],
    updates: [`Somnio-${version}-linux-x86_64.AppImage`],
  },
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
  if (!res.ok) throw Object.assign(new Error(`${method} ${url}: ${res.status} ${await res.text()}`), { status: res.status });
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

/**
 * The commit `tag` points at in the repository receiving the release (annotated tags peeled),
 * which must also be reachable from that repository's main.
 */
async function tagCommit() {
  let ref;
  try {
    ref = (await api("GET", `/git/ref/tags/${tag}`)).object;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  while (ref.type === "tag") ref = (await api("GET", `/git/tags/${ref.sha}`)).object;
  const cmp = await api("GET", `/compare/${ref.sha}...main`);
  if (cmp.status !== "ahead" && cmp.status !== "identical") throw new Error(`${tag} (${ref.sha}) is not on ${owner}/${repo} main`);
  return ref.sha;
}

/** The draft records the commit its assets were built from, so every OS uploads from the same one. */
function pinOf(release) {
  const body = release.body ?? "";
  const pins = [...body.matchAll(/<!-- somnio-build: ([0-9a-f]{40}) -->/g)];
  if (pins.length > 1 || (pins.length === 0 && body.includes("somnio-build"))) throw new Error(`draft ${tag} has an ambiguous build pin`);
  return pins[0]?.[1] ?? null;
}

/** SHA-512 (base64) and size of a release asset, streamed. */
async function assetDigest(asset) {
  const res = await fetch(asset.url, { headers: { authorization: `Bearer ${auth}`, accept: "application/octet-stream", "user-agent": "somnio-release" } });
  if (!res.ok) throw new Error(`download ${asset.name}: ${res.status}`);
  const hash = createHash("sha512");
  let size = 0;
  for await (const chunk of res.body) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha512: hash.digest("base64"), size };
}


if (flag("--finalize")) {
  const allow = new Set((flag("--allow-missing")?.split("=")[1] ?? "").split(",").filter(Boolean));
  const commit = await tagCommit();
  if (!commit) throw new Error(`tag ${tag} is not on ${owner}/${repo}`);
  const release = await findRelease();
  if (!release) throw new Error(`no release for ${tag}`);
  if (!release.draft) {
    console.log(`${tag} is already published`);
    process.exit(0);
  }
  if (pinOf(release) !== commit) throw new Error(`draft was built from ${pinOf(release) ?? "an unrecorded commit"}, tag is at ${commit}`);
  const assets = new Map(release.assets.map((a) => [a.name, a]));
  const problems = [];
  const included = Object.entries(ASSETS).filter(([os]) => !allow.has(os));
  const known = new Set(included.flatMap(([, a]) => [a.manifest, ...a.files]));
  for (const name of assets.keys()) if (!known.has(name)) problems.push(`unexpected asset ${name}`);
  let complete = 0;
  for (const [os, { manifest, files, updates }] of Object.entries(ASSETS)) {
    const mine = [manifest, ...files];
    if (allow.has(os)) {
      // Leaving an OS out is only safe when nothing of it is on the draft.
      for (const f of mine) if (assets.has(f)) problems.push(`${os}: --allow-missing, but ${f} is on the draft`);
      continue;
    }
    for (const f of mine) {
      const a = assets.get(f);
      if (!a) problems.push(`${os}: missing ${f}`);
      else if (a.state !== "uploaded" || a.size === 0) problems.push(`${os}: ${f} is ${a.state}, ${a.size} bytes`);
    }
    if (!assets.has(manifest)) continue;
    const res = await fetch(assets.get(manifest).url, { headers: { authorization: `Bearer ${auth}`, accept: "application/octet-stream", "user-agent": "somnio-release" } });
    if (!res.ok) {
      problems.push(`${os}: download ${manifest}: ${res.status}`);
      continue;
    }
    let info;
    try {
      info = yaml.load(await res.text());
    } catch (e) {
      problems.push(`${os}: ${manifest} is not YAML: ${e.message}`);
      continue;
    }
    if (!Array.isArray(info?.files) || !info.files.every((f) => f && typeof f.url === "string" && typeof f.sha512 === "string" && Number.isInteger(f.size))) {
      problems.push(`${os}: ${manifest} has no well-formed files list`);
      continue;
    }
    if (info.version !== version) problems.push(`${os}: ${manifest} is for ${info.version}, not ${version}`);
    const listed = info.files.map((f) => f.url);
    if (JSON.stringify([...listed].sort()) !== JSON.stringify([...updates].sort())) problems.push(`${os}: ${manifest} lists [${listed.join(", ")}], expected [${updates.join(", ")}]`);
    for (const entry of info.files) {
      const a = assets.get(entry.url);
      if (!a) continue;
      process.stdout.write(`checking ${entry.url}... `);
      const got = await assetDigest(a);
      console.log("done");
      if (got.size !== entry.size || got.sha512 !== entry.sha512) problems.push(`${os}: ${entry.url} does not match ${manifest} (size ${got.size}/${entry.size}, sha512 ${got.sha512 === entry.sha512 ? "ok" : "differs"})`);
    }
    if (!problems.some((p) => p.startsWith(`${os}:`))) complete++;
  }
  if (!complete) problems.push("no OS is complete");
  if (problems.length) throw new Error(`not publishing ${tag}:\n  ${problems.join("\n  ")}`);
  if ((await tagCommit()) !== commit) throw new Error(`tag ${tag} moved during verification`);
  await api("PATCH", `/releases/${release.id}`, { draft: false, make_latest: "true" });
  console.log(`published ${release.html_url}`);
  process.exit(0);
}

// --- build, verify and upload this OS's installers ---
if (process.platform !== "darwin" && process.arch !== "x64") throw new Error(`${process.platform} releases are built on x64 hosts (this is ${process.arch})`);
const commit = await tagCommit();
if (!commit) throw new Error(`push the tag to ${owner}/${repo} first: git tag ${tag} && git push origin ${tag}`);
// Uploads always come from a clean checkout of exactly the tagged commit.
if (out("git", ["-C", root, "status", "--porcelain"])) throw new Error("working tree is not clean");
if (out("git", ["-C", root, "rev-parse", "HEAD"]) !== commit) throw new Error(`HEAD is not ${tag} (${commit}); run git checkout ${tag}`);
let release = await findRelease();
if (release && !release.draft) throw new Error(`${tag} is already published; bump the version`);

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
node(path.join(desktop, "scripts/verify-package.mjs"), ["--release"], { env: buildEnv });

// Upload: create the draft pinned to the tag's commit, then replace assets only while it is a draft.
release ??= await api("POST", "/releases", { tag_name: tag, target_commitish: commit, name: `Somnio ${version}`, draft: true, body: `<!-- somnio-build: ${commit} -->` });
if (!pinOf(release)) {
  // A draft from elsewhere: pin it only while it holds nothing that could come from another commit.
  if (release.assets.length) throw new Error(`draft ${tag} has assets but no recorded build commit; delete them or the draft`);
  release = await api("PATCH", `/releases/${release.id}`, { body: `${release.body ?? ""}\n<!-- somnio-build: ${commit} -->`.trim() });
}
if (pinOf(release) !== commit) throw new Error(`draft ${tag} was built from ${pinOf(release)}, but the tag is now at ${commit}`);
const { manifest, files } = ASSETS[thisOs];
for (const name of [...files, manifest]) {
  const current = await api("GET", `/releases/${release.id}`);
  if (!current.draft) throw new Error(`${tag} was published during the upload; stopping`);
  if (pinOf(current) !== commit) throw new Error(`draft ${tag} was re-pinned during the upload; stopping`);
  const existing = current.assets.find((a) => a.name === name);
  if (existing) await api("DELETE", `/releases/assets/${existing.id}`);
  const data = fs.readFileSync(path.join(releaseDir, name));
  const uploadUrl = current.upload_url.replace(/\{.*\}$/, `?name=${encodeURIComponent(name)}`);
  await api("POST", uploadUrl, data, { "content-type": "application/octet-stream", "content-length": String(data.length) });
  console.log(`uploaded ${name}`);
}
console.log(`${thisOs} assets are on the draft ${tag}; run --finalize once every OS is uploaded`);
