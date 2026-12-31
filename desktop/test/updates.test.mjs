import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { configureUpdates, releaseManifest, scheduleUpdates } from "../app/updates.mjs";
import { latest, releaseAssets, releases, releaseURL } from "../app/releaseAssets.mjs";

test("the manifest is read without credentials and its size is bounded", async () => {
  const url = latest + releaseAssets("darwin", "arm64").manifest;
  const body = "version: 1.0.1\n";
  function read(path, data = body) {
    return releaseManifest(path, (target, options) => {
      assert.equal(target, url);
      assert.equal(options.redirect, "follow");
      assert.equal(options.credentials, "omit");
      return new Response(data);
    });
  }
  assert.equal(await read(url), body);
  await assert.rejects(read(url, "x".repeat(256 * 1024 + 1)), /Oversized/);
});

test("the configured updater accepts only newer stable releases from the release feed", async t => {
  // Exercise the real provider and version comparison without Electron, disk or network.
  const require = createRequire(import.meta.url);
  const id = require.resolve("electron");
  const app = { getVersion: () => "1.0.0", isPackaged: true, whenReady: async () => {} };
  require.cache[id] = { loaded: true, exports: { app, autoUpdater: new EventEmitter() } };
  t.after(() => { delete require.cache[id]; });
  const assets = releaseAssets(process.platform, process.arch);
  const { updater } = await configureUpdates();
  assert.equal(updater.requestHeaders == null, true);
  assert.ok(updater.autoDownload && updater.autoInstallOnAppQuit && updater.disableWebInstaller);
  assert.equal(updater.allowDowngrade || updater.allowPrerelease, false);
  updater.forceDevUpdateConfig = true;
  updater.autoDownload = false;
  updater.getOrCreateStagingUserId = async () => "00000000-0000-0000-0000-000000000000";

  let version = "1.0.1";
  const file = { url: assets.update, sha512: Buffer.alloc(64).toString("base64") };
  let metadata = { files: [file] };
  t.mock.method(globalThis, "fetch", async (path, options) => {
    const manifest = latest + assets.manifest;
    assert.equal(path, manifest);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "follow");
    assert.equal(options.headers, undefined);
    return new Response(JSON.stringify({ version, ...metadata }));
  });
  // Never consult a server for authorization. The manifest's version pins the
  // artifact even if GitHub advances "latest" during the download.
  const result = await updater.checkForUpdates();
  assert.equal(result.isUpdateAvailable, true);
  const provider = await updater.clientPromise;
  assert.equal(provider.resolveFiles(result.updateInfo)[0].url.href,
    releases + "download/desktop-v1.0.1/" + assets.update);
  for (version of ["1.0.0", "0.9.0"]) {
    assert.equal((await updater.checkForUpdates()).isUpdateAvailable, false);
  }
  version = "2.0.0-beta.1";
  await assert.rejects(updater.checkForUpdates(), /stable/);
  version = "2.0.0";
  for (metadata of [
    ...["wrong-platform.zip", "../test.zip", "https://other.example/test.zip"].map(url => ({ files: [{ ...file, url }] })),
    { files: [file, file] }, { files: [] }, { files: [{ ...file, sha512: "" }] }, { files: [file], packages: {} },
  ]) {
    await assert.rejects(updater.checkForUpdates(), /artifact/);
  }
});

test("an unsigned Mac build offers each new version once and never downloads it", async t => {
  const require = createRequire(import.meta.url);
  const id = require.resolve("electron");
  require.cache[id] = { loaded: true, exports: { app: { getVersion: () => "1.0.0", isPackaged: true, whenReady: async () => {} }, autoUpdater: new EventEmitter() } };
  t.after(() => { delete require.cache[id]; });
  const offers = [];
  const configured = await configureUpdates(version => offers.push(version));
  assert.equal(configured.updater.autoDownload || configured.updater.autoInstallOnAppQuit, false);

  const updater = new EventEmitter();
  let version = "1.0.1";
  updater.checkForUpdates = async () => ({ isUpdateAvailable: version !== "1.0.0", updateInfo: { version }, downloadPromise: null });
  const states = [];
  const updates = scheduleUpdates({ ...configured, updater, installer: updater }, state => states.push(state));
  t.after(updates.stop);
  await updates.refresh();
  await updates.refresh();
  assert.deepEqual(offers, ["1.0.1"]);
  await updates.refresh(true);
  assert.deepEqual(offers, ["1.0.1", "1.0.1"]);
  version = "1.0.2";
  await updates.refresh();
  assert.equal(offers.at(-1), "1.0.2");
  assert.deepEqual(new Set(states), new Set(["checking", "idle"]));
  await updates.restart(assert.fail);
  version = "1.0.0";
  await updates.refresh(true);
  assert.equal(updates.state, "current");
  assert.equal(offers.length, 3);
  assert.equal(releaseURL("1.0.2", releaseAssets("darwin", "arm64").installer),
    releases + "download/desktop-v1.0.2/Literacy-mac-arm64.dmg");
});

test("overlapping checks share a download and only a verified update is ready for quit", async t => {
  const updater = new EventEmitter();
  const installer = new EventEmitter();
  let checks = 0;
  updater.checkForUpdates = async () => {
    checks++;
    return { isUpdateAvailable: true, downloadPromise: Promise.resolve() };
  };
  const states = [];
  const updates = scheduleUpdates({ updater, installer }, state => states.push(state));
  t.after(updates.stop);
  assert.equal(updates.state, "idle");
  const first = updates.refresh();
  // A menu check opens About immediately. Don't show an old result while we wait.
  assert.equal(updates.state, "checking");
  await Promise.all([first, updates.refresh()]);
  assert.equal(checks, 1);
  assert.deepEqual(states, ["checking", "downloading"]);
  updater.emit("update-downloaded"); // The ZIP alone cannot authorize a macOS installation.
  await updates.restart(assert.fail);
  assert.equal(updates.state, "downloading");
  updater.emit("error", new Error("Verification failed"));
  assert.equal(updates.state, "error");
  await updates.refresh();
  assert.equal(checks, 2);
  installer.emit("update-downloaded");
  await updates.refresh();
  assert.equal(checks, 2);
  assert.equal(updates.state, "ready");
  assert.deepEqual(states, ["checking", "downloading", "error", "checking", "downloading", "ready"]);
});

test("a stale check cannot clear a native verification or error", async t => {
  const updater = new EventEmitter();
  updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
  const updates = scheduleUpdates({ updater, installer: updater });
  t.after(updates.stop);
  const first = updates.refresh();
  updater.emit("error", new Error("Unavailable"));
  await first;
  assert.equal(updates.state, "error");
  const retry = updates.refresh();
  updater.emit("update-downloaded");
  await retry;
  assert.equal(updates.state, "ready");
});

test("a restart waits for the editor to close and can be canceled, retried or interrupted", async t => {
  const updater = new EventEmitter();
  const install = updater.quitAndInstall = t.mock.fn();
  const updates = scheduleUpdates({ updater, installer: updater });
  t.after(updates.stop);
  await updates.restart(assert.fail);
  updater.emit("update-downloaded");
  await updates.restart(async () => false);
  assert.equal(updates.restarting, false);
  assert.equal(updates.state, "ready");
  const closing = Promise.withResolvers();
  const attempt = updates.restart(() => closing.promise);
  assert.equal(updates.restarting, true);
  await updates.restart(assert.fail);
  updater.emit("error", new Error("No longer available"));
  closing.resolve(true);
  await attempt;
  assert.equal(install.mock.callCount(), 0);
  assert.equal(updates.restarting, false);
  updater.emit("update-downloaded");
  await updates.restart(async () => true);
  await updates.restart(assert.fail);
  assert.equal(install.mock.callCount(), 1);
  assert.deepEqual(install.mock.calls[0].arguments, [true, true]);
  assert.equal(updates.restarting, true);
});

test("missing native verification and installer errors leave the updater retryable", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const updater = new EventEmitter();
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, downloadPromise: Promise.resolve() });
  updater.quitAndInstall = () => { throw new Error("Installer unavailable"); };
  const updates = scheduleUpdates({ updater, installer: updater });
  t.after(updates.stop);
  await updates.refresh();
  t.mock.timers.tick(180000);
  assert.equal(updates.state, "error");
  await updates.refresh();
  updater.emit("update-downloaded");
  await updates.restart(async () => true);
  assert.equal(updates.state, "error");
  assert.equal(updates.restarting, false);
  await updates.refresh();
  assert.equal(updates.state, "downloading");
});

test("automatic checks retry silently after a failure and stop on quit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const updater = new EventEmitter();
  let checks = 0;
  updater.checkForUpdates = async () => {
    if (++checks === 1) throw new Error("Offline");
    return { isUpdateAvailable: false };
  };
  const updates = scheduleUpdates({ updater, installer: updater });
  const interval = 60 * 60 * 1000;
  assert.equal(checks, 0);
  t.mock.timers.tick(15000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 1);
  assert.equal(updates.state, "error");
  t.mock.timers.tick(interval - 15000);
  assert.equal(checks, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.state, "current");
  updates.stop();
  t.mock.timers.tick(interval);
  assert.equal(checks, 2);
});
