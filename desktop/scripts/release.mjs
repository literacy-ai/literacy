// The final, protected job publishes the release. It needs no npm dependencies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, createReadStream, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { releaseAssets } from "../app/releaseAssets.mjs";

const repository = "literacy-ai/literacy";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const targets = ["darwin", "win32", "linux"].flatMap(os => ["arm64", "x64"].map(arch => [os, arch]));
const run = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();

const numeric = new Intl.Collator("en", { numeric: true });
export function latestDesktop(tags) {
  return tags.filter(tag => tag.startsWith("desktop-v")).map(tag => tag.slice("desktop-v".length))
    .filter(version => stable.test(version)).sort(numeric.compare).at(-1);
}

// A manual run can still ship a higher version from package.json. Otherwise,
// keep incrementing the last published patch without committing version bumps.
export function selectVersion(tags, planned, floor = pkg.version) {
  const latest = latestDesktop(tags);
  let version = planned || floor;
  if (!planned && latest && numeric.compare(floor, latest) <= 0) {
    const [major, minor, patch] = latest.split(".");
    version = major + "." + minor + "." + (Number(patch) + 1);
  }
  assert.match(version, stable);
  assert(version.split(".").every(n => Number.isSafeInteger(Number(n))));
  assert(numeric.compare(version, floor) >= 0, "Release version below desktop/package.json");
  assert(!latest || numeric.compare(version, latest) > 0, "Increase the desktop version above " + latest);
  return version;
}

// Electron, the packaging tests and the staging script all read package.json.
// Only update disposable build checkouts, including the previous upgrade fixture.
export function setBuildVersion(dir, version) {
  const file = join(dir, "package.json"), lockFile = join(dir, "package-lock.json");
  const source = JSON.parse(readFileSync(file));
  const lock = JSON.parse(readFileSync(lockFile));
  assert.equal(source.version, lock.version);
  assert.equal(source.version, lock.packages[""].version);
  assert.match(version, stable);
  assert(numeric.compare(version, source.version) >= 0, "Desktop version below package.json");
  source.version = lock.version = lock.packages[""].version = version;
  writeFileSync(file, JSON.stringify(source, null, 2) + "\n");
  writeFileSync(lockFile, JSON.stringify(lock, null, 2) + "\n");
}

// Translate electron-builder's native names into permanent website links.
// Never upload the complete build directory, logs, block maps or credentials.
export function stage(dist, out, platform, arch, version, dryRun) {
  const { installer, update } = releaseAssets(platform, arch);
  const mac = platform === "darwin";
  const linux = platform === "linux";
  const cpu = linux && arch === "x64" ? "x86_64" : arch;
  const name = "Literacy-" + version + "-";
  const source = mac ? "Literacy-" + arch + ".dmg" :
    linux ? name + "linux-" + cpu + ".AppImage" : name + "win-" + cpu + ".exe";
  mkdirSync(out, { recursive: true });
  const stageOne = (file, target) => {
    const path = join(dist, file);
    const stat = lstatSync(path);
    assert(stat.isFile() && stat.size > 0, "Missing desktop build " + file);
    copyFileSync(path, join(out, target));
  };
  stageOne(source, installer);
  if (mac && !dryRun) stageOne(name + "mac-" + cpu + ".zip", update);
}

// Write each platform's update manifest and the checksums next to the installers.
export async function writeManifests(out, version) {
  assert.match(version, stable);
  const assets = targets.map(([os, arch]) => releaseAssets(os, arch));
  const files = [...new Set(assets.flatMap(a => [a.installer, a.update]))].sort();
  assert.deepEqual(readdirSync(out).sort(), files, "Incomplete or unexpected desktop release assets");
  const checksums = [];
  const metadata = new Map();
  for (const file of files) {
    const path = join(out, file);
    const stat = lstatSync(path);
    assert(stat.isFile() && stat.size > 0, "Invalid installer " + file);
    const sha512 = createHash("sha512"), sha256 = createHash("sha256");
    for await (const block of createReadStream(path)) {
      sha512.update(block);
      sha256.update(block);
    }
    checksums.push(sha256.digest("hex") + "  " + file);
    metadata.set(file, { url: file, size: stat.size, sha512: sha512.digest("base64") });
  }
  for (const { manifest, update } of assets) {
    // JSON is also valid YAML for electron-updater.
    writeFileSync(join(out, manifest), JSON.stringify({ version, files: [metadata.get(update)] }) + "\n");
  }
  writeFileSync(join(out, "SHA256SUMS"), checksums.join("\n") + "\n");
}

export function preflight(env, gh = run) {
  const manual = env.GITHUB_EVENT_NAME === "workflow_dispatch";
  assert(env.DRY_RUN === "false" && env.GITHUB_ACTIONS === "true"
    && (manual || (env.GITHUB_EVENT_NAME === "push" && env.DESKTOP_VERSION))
    && env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main"
    && env.DESKTOP_RELEASES === "enabled", "Desktop publishing is disabled");
  const path = "repos/" + repository;
  assert.equal(gh("api", path + "/git/ref/heads/main", "--jq", ".object.sha"), env.GITHUB_SHA);
  const listing = gh("api", path + "/tags?per_page=100", "--paginate", "--jq",
    '.[] | select(.name | startswith("desktop-v")) | [.name, .commit.sha] | @tsv');
  const tags = listing.split("\n").filter(Boolean).map(line => {
    const [tag, sha] = line.split("\t");
    assert(sha && tag.startsWith("desktop-v"), "Missing desktop tag commit");
    if (stable.test(tag.slice("desktop-v".length))) {
      assert.notEqual(sha, env.GITHUB_SHA, "This commit already has a desktop release");
    }
    return tag;
  });
  return selectVersion(tags, env.DESKTOP_VERSION);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, out] = process.argv;
  if (command === "prepare") {
    assert(process.env.GITHUB_ACTIONS === "true" && (process.env.DESKTOP_VERSION || process.env.DRY_RUN === "true"));
    const tags = execFileSync("git", ["tag", "--list", "desktop-v*"], { encoding: "utf8" }).split("\n");
    const version = selectVersion(tags, process.env.DESKTOP_VERSION);
    setBuildVersion(join(import.meta.dirname, ".."), version);
    console.log("Building Desktop " + version);
  } else if (command === "stage") {
    assert.equal(process.platform + "-" + process.arch, process.env.DESKTOP_TARGET);
    stage(join(import.meta.dirname, "../dist"), out, process.platform, process.arch, pkg.version, process.env.DRY_RUN === "true");
  } else if (command === "preflight") {
    appendFileSync(process.env.GITHUB_OUTPUT, "version=" + preflight(process.env) + "\n");
  } else if (command === "publish") {
    const { GITHUB_SHA } = process.env;
    const version = process.env.DESKTOP_VERSION;
    await writeManifests(out, version);
    assert.equal(preflight(process.env), version);
    const tag = "desktop-v" + version;
    run("release", "create", tag, "--repo", repository, "--target", GITHUB_SHA, "--latest",
      "--title", "Literacy Desktop " + version, "--notes", "Choose your platform and processor. Mac users should install the DMG. If your system shows a warning, see the [installation guide](https://github.com/literacy-ai/literacy/blob/main/desktop/README.md#install-and-connect).",
      ...readdirSync(out).map(file => join(out, file)));
  } else throw new Error("Expected prepare, stage, preflight or publish.");
}
