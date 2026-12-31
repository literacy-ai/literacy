import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseUpdateInfo } from "electron-updater/out/providers/Provider.js";
import { latest, releaseAssets, releases } from "../app/releaseAssets.mjs";
import { releaseManifest } from "../app/updates.mjs";
import { preflight, selectVersion, setBuildVersion, stage, writeManifests } from "../scripts/release.mjs";
import { previousCommit } from "../scripts/buildPrevious.mjs";

test("upgrades use the latest stable desktop release on main and the candidate’s history", () => {
  const refs = [];
  const git = (command, ...args) => {
    if (args[0] === "--is-shallow-repository") return "false";
    if (command === "tag") return "desktop-v3.0.0-beta.1\ndesktop-v2.10.0\ndesktop-v2.9.0";
    if (command === "rev-parse") {
      assert.equal(args[1], "refs/tags/desktop-v2.10.0^{commit}");
      return "release";
    }
    if (command === "merge-base") refs.push(args);
  };
  assert.deepEqual(previousCommit(git), { sha: "release", version: "2.10.0" });
  assert.deepEqual(refs, [["--is-ancestor", "release", "refs/remotes/origin/main"], ["--is-ancestor", "release", "HEAD"]]);
  assert.equal(previousCommit(cmd => cmd === "tag" ? "" : "false"), undefined);
  assert.throws(() => previousCommit(() => "true"), /full history/);
  assert.throws(() => previousCommit((cmd, ...args) => {
    if (cmd === "merge-base") throw new Error("Tag outside main");
    return git(cmd, ...args);
  }), /outside main/);
});

test("dry runs and manual releases advance Desktop independently when the package version trails its tag", () => {
  const tags = ["desktop-v1.9.9", "desktop-v1.10.2", "v9.0.0", "desktop-v2.0.0-rc.1"];
  assert.equal(selectVersion([], "", "0.3.0"), "0.3.0");
  assert.equal(selectVersion(tags, "", "0.3.0"), "1.10.3");
  assert.equal(selectVersion(tags, "", "1.10.2"), "1.10.3");
  assert.equal(selectVersion(tags, "", "2.0.0"), "2.0.0");
  assert.equal(selectVersion(tags, "1.11.0", "0.3.0"), "1.11.0");
  for (const version of ["1.10.2", "1.1.0", "2.0.0-beta.1", "2.03.0", "2.0.0\nother=bad"]) {
    assert.throws(() => selectVersion(tags, version, "0.3.0"));
  }
  assert.throws(() => selectVersion([], "0.2.9", "0.3.0"));
});

test("candidate and previous archive use their planned versions in both desktop manifests", async t => {
  const dir = await mkdtemp(join(tmpdir(), "literacy-version-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = join(dir, "package.json"), lock = join(dir, "package-lock.json");
  const initial = { name: "desktop", version: "0.3.0" };
  const dependency = { version: "0.1.0" };
  await writeFile(manifest, JSON.stringify(initial));
  await writeFile(lock, JSON.stringify({ ...initial, packages: { "": initial, dep: dependency } }));
  for (const version of ["1.4.9", "1.5.0"]) {
    setBuildVersion(dir, version);
    const expected = { ...initial, version };
    assert.deepEqual(JSON.parse(await readFile(manifest)), expected);
    assert.deepEqual(JSON.parse(await readFile(lock)), { ...expected, packages: { "": expected, dep: dependency } });
  }
  assert.throws(() => setBuildVersion(dir, "1.4.8"), /below/);
  await writeFile(manifest, JSON.stringify(initial));
  assert.throws(() => setBuildVersion(dir, "1.6.0"));
});

test("publication requires explicit activation, public main and an increasing desktop version", () => {
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "literacy-ai/literacy",
    GITHUB_REF: "refs/heads/main", DESKTOP_RELEASES: "enabled", GITHUB_SHA: "abc", DRY_RUN: "false",
  };
  const gh = (_, path) => path.endsWith("/main") ? "abc" : path.includes("/tags?") ? "desktop-v0.1.0\told" : assert.fail(path);
  const auto = { ...env, GITHUB_EVENT_NAME: "push", DESKTOP_VERSION: "3.2.1" };
  assert.equal(preflight(auto, gh), auto.DESKTOP_VERSION);
  assert.throws(() => preflight({ ...auto, DESKTOP_VERSION: "" }, gh));
  assert.throws(() => preflight(auto, (cmd, path) =>
    path.includes("/tags?") ? "desktop-v3.2.1\told" : gh(cmd, path)), /Increase/);
  for (const run of [env, auto]) {
    preflight(run, gh);
    assert.throws(() => preflight(run, (cmd, path) =>
      path.includes("/tags?") ? "desktop-v0.1.0\tabc" : gh(cmd, path)), /already/);
    for (const overrides of [{ DRY_RUN: "true" }, { DRY_RUN: undefined }, { DESKTOP_RELEASES: "" }, { GITHUB_REF: "refs/heads/feature" },
      { GITHUB_REPOSITORY: "other/repo" }, { GITHUB_SHA: "moved" }, { GITHUB_EVENT_NAME: "pull_request" }]) {
      assert.throws(() => preflight({ ...run, ...overrides }, gh));
    }
  }
});

test("six installer targets use stable filenames and platform-specific update manifests", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "literacy-release-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const out = join(tmp, "release");
  const version = "3.4.5";
  const targets = [];
  for (const os of ["darwin", "linux", "win32"]) for (const arch of ["x64", "arm64"]) {
    const files = {
      darwin: ["Literacy-" + arch + ".dmg", "Literacy-3.4.5-mac-" + arch + ".zip"],
      linux: ["Literacy-3.4.5-linux-" + (arch === "x64" ? "x86_64" : arch) + ".AppImage"],
      win32: ["Literacy-3.4.5-win-" + arch + ".exe"],
    }[os];
    for (const file of files) await writeFile(join(tmp, file), file);
    stage(tmp, out, os, arch, version, false);
    targets.push({ ...releaseAssets(os, arch), files });
    if (targets.length === 1) await assert.rejects(writeManifests(out, version), /Incomplete/);
  }
  await writeManifests(out, version);
  const site = await readFile(new URL("../../website/index.html", import.meta.url), "utf8");
  assert.ok(site.includes(`href="${releases}latest"`), "Link to the latest release without JavaScript");
  const downloads = Array.from(site.matchAll(/href="([^"]+\/releases\/latest\/download\/[^"]+)"/g), match => match[1]);
  assert.deepEqual(downloads.sort(), targets.map(({ installer }) => latest + installer).sort());
  for (const { manifest, installer, update, files } of targets) {
    assert.equal(await readFile(join(out, installer), "utf8"), files[0]);
    const url = latest + manifest;
    const data = await releaseManifest(url,
      async path => new Response(await readFile(join(out, path.slice(latest.length)))));
    const info = parseUpdateInfo(data, manifest, new URL(url));
    assert.equal(info.version, version);
    const bytes = files.at(-1);
    assert.equal(await readFile(join(out, update), "utf8"), bytes);
    assert.deepEqual(info.files, [{ url: update, size: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") }]);
  }
  assert.equal((await readFile(join(out, "SHA256SUMS"), "utf8")).trim().split("\n").length, 8);
});
