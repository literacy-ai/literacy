// The same packaged app as the connected-server tests. No preinstalled server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect } from "@playwright/test";
import { WebSocket } from "ws";
import { launchOnly, launchPackaged, oncePerRelease, packagedPath, updateBuild } from "./packagedPath.mjs";

const executablePath = packagedPath();

// Exercise the real restart path without fetching an update or running an
// installer. The stub records exactly what is still open at handoff time.
async function restartForUpdate(app, page, lock) {
  await app.evaluate(({ app, autoUpdater, BrowserWindow, dialog }, lock) => {
    const load = process.getBuiltinModule("module").createRequire(app.getAppPath() + "/package.json");
    const updater = load("electron-updater").autoUpdater;
    updater.autoInstallOnAppQuit = false;
    updater.quitAndInstall = () => {
      app.install = { windows: BrowserWindow.getAllWindows().length, database: load("node:fs").existsSync(lock) };
    };
    dialog.showMessageBoxSync = () => { app.stayed = true; return 0; };
    if (process.platform === "darwin") app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0].focus();
    (process.platform === "darwin" ? autoUpdater : updater).emit("update-downloaded", {});
  }, lock);
  // Keep the guard in place until the simulated save finishes, as the editor does.
  await page.evaluate(() => {
    window.onbeforeunload = event => {
      event.preventDefault();
      event.returnValue = true;
    };
  });
  const restart = page.locator("button.lit-update-badge[data-install-desktop-update]");
  await restart.click();
  await expect.poll(() => app.evaluate(({ app }) => app.stayed)).toBe(true);
  assert.ok(existsSync(lock));
  assert.equal(await app.evaluate(({ app }) => app.install), undefined);
  await page.evaluate(() => { window.onbeforeunload = null; });
  await restart.click();
  await expect.poll(() => app.evaluate(({ app }) => app.install), { timeout: 15000 })
    .toEqual({ windows: 0, database: false });
}

oncePerRelease("a missing local store never becomes a blank workspace on restart", { timeout: 45000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), "Literacy missing "));
  const server = "https://notes.example.test";
  await writeFile(join(profile, "server.txt"), "on-device\n" + server + "\n");
  // Register cleanup before a cold launch can time out and leave Electron open.
  const launching = launchPackaged(profile);
  t.after(async () => {
    const app = await launching.catch(() => null);
    await app?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  const app = await launching;
  const setup = await app.firstWindow();
  await expect(setup.locator("#local-status")).toContainText("Restore the full OnDevice folder");
  await expect(setup.locator("#local")).toHaveText("Open local workspaces");
  await expect(setup.locator("input")).toBeHidden();
  await setup.getByRole("button", { name: "Connect to a server" }).click();
  await expect(setup.locator("input")).toHaveValue(server);
  assert.equal(existsSync(join(profile, "OnDevice")), false);
});

test(launchOnly
  ? "the packaged app opens a local workspace and shuts down its database"
  : "on-device workspaces are private, survive restarts and stop with the last window", { timeout: 90000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), "Literacy local "));
  const lock = join(profile, "OnDevice", "database", "data", "postmaster.pid");
  let app;
  t.after(async () => {
    // Closing the last window may already have disposed Playwright's process handle.
    await app?.close();
    if (!existsSync(lock)) await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  async function workspace() {
    const find = () => app.windows().find(w => w.url().startsWith("http://127.0.0.1:"));
    await expect.poll(() => !!find(), { timeout: 20000 }).toBe(true);
    const page = find();
    page.setDefaultTimeout(8000);
    await page.locator(".lit-sidebar").waitFor();
    return page;
  }
  app = await launchPackaged(profile);
  const setup = await app.firstWindow();
  assert.equal(existsSync(lock), false);
  await expect(setup.locator("input")).toBeHidden();
  await setup.getByRole("button", { name: "Work on this computer" }).click();
  const page = await workspace();
  const origin = new URL(page.url()).origin;
  assert.ok(existsSync(lock));
  if (launchOnly) {
    await app.close();
    app = undefined;
    assert.equal(existsSync(lock), false);
    await assert.rejects(fetch(origin));
    return;
  }
  assert.equal((await fetch(origin + "/auth/config")).status, 403);
  assert.equal((await fetch(origin + "/auth/local", { method: "POST" })).status, 403);
  const ws = new WebSocket(origin.replace("http:", "ws:") + "/events", { origin });
  await new Promise((resolve, reject) => {
    ws.on("unexpected-response", (_, res) => {
      res.resume();
      if (res.statusCode === 403) resolve();
      else reject(new Error("Unexpected response " + res.statusCode));
    });
    ws.on("open", () => reject(new Error("Untrusted socket accepted")));
    ws.on("error", reject);
  });
  // Simulate the OS losing Wi-Fi without cutting off loopback too.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    window.dispatchEvent(new Event("offline"));
  });
  // A new workspace opens on its Welcome page.
  await page.locator(".lit-sidebar-compose").click();
  await page.locator(".lit-title").fill("Travel notes");
  await page.locator(".lit-title").press("Enter");
  const editor = page.locator(".lit-editor:not(.lit-loading) .bn-editor");
  await editor.waitFor();
  await page.keyboard.insertText("Kingfisher שלום");
  await expect(editor).toContainText("Kingfisher");
  await expect(page.locator(".lit-offline")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
  await expect(page.locator(".lit-topbar-link")).toBeVisible();
  await expect(page.locator(".lit-inbox-btn")).toHaveCount(0);
  await page.locator("button.lit-workspace").click();
  const menu = page.locator(".lit-ws-menu");
  await expect(menu).toContainText("On this computer");
  await expect(menu).not.toContainText(/Invite members|API & AI agents/);
  await expect(menu.locator("[data-change-server]")).toHaveText("Connect to a server…");
  await menu.getByText("Settings", { exact: true }).click();
  await expect(page.locator("#lit-ws-tab-notifications")).toHaveCount(0);
  await page.getByRole("tab", { name: "Import & export" }).click();
  await expect(page.getByRole("button", { name: "Download .literacy" })).toBeVisible();
  await page.locator("#lit-ws-tab-about").click();
  if (!updateBuild) await expect(page.locator("#lit-ws-panel")).toContainText("Automatic updates are unavailable in this build");
  await expect(page.locator("[data-check-desktop-update]")).toHaveCount(updateBuild ? 1 : 0);
  await expect(page.locator("#lit-ws-tab-members, #lit-ws-tab-connections")).toHaveCount(0);
  await page.locator("#lit-ws-tab-server").click();
  await expect(page.locator("#lit-ws-panel")).toContainText("Local or server");
  await expect(page.locator("#lit-ws-panel")).toContainText("Local Backups");
  const details = await app.evaluate(async ({ dialog, Menu }) => {
    const show = dialog.showMessageBox;
    const { promise, resolve } = Promise.withResolvers();
    dialog.showMessageBox = async opts => { resolve(opts); return { response: 0 }; };
    try {
      Menu.getApplicationMenu().items[0].submenu.items.find(i => i.label === "Local Backups…").click();
      return await promise;
    } finally { dialog.showMessageBox = show; }
  });
  assert.match(details.detail, /5 GiB/);
  assert.deepEqual(details.buttons.slice(1, 3), ["Choose Folder…", "Storage Limit…"]);
  await expect(page.locator("#lit-ws-panel")).not.toContainText("127.0.0.1");
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-ws-settings")).toHaveCount(0);
  const id = new URL(page.url()).pathname.split("/")[2];
  await expect.poll(() => page.evaluate(async id =>
    (await (await fetch("/api/search?q=Kingfisher")).text()).includes(id), id), { timeout: 10000 }).toBe(true);

  const result = await page.evaluate(async id => {
    async function post(url, data) {
      const response = await fetch(url, { method: "POST", ...(data instanceof FormData ? { body: data }
        : { body: JSON.stringify(data), headers: { "Content-Type": "application/json" } }) });
      if (!response.ok) throw Error(url + ": " + await response.text());
      return response.json();
    }
    const db = await post("/api/pages", { title: "Packing", kind: "database" });
    const row = await post("/api/databases/" + db.id + "/rows", { title: "Hat" });
    const form = new FormData();
    form.append("file", new Blob(["Offline"], { type: "text/plain" }), "packing.txt");
    const file = await post("/api/uploads?pageId=" + id, form);
    const backup = await fetch("/api/export", { method: "POST" });
    const restore = new FormData();
    restore.append("file", await backup.blob(), "Notes.literacy");
    const copy = await post("/api/import", restore);
    return { url: file.url, row: row.id, copy: copy.workspaceId };
  }, id);
  assert.ok(result.url && result.row && result.copy);
  await expect.poll(() => page.evaluate(() =>
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
  const windowId = await page.locator("html").getAttribute("data-desktop-window");
  assert.ok(windowId);
  if (updateBuild) await restartForUpdate(app, page, lock);
  await app.close();
  assert.equal(existsSync(lock), false);
  assert.equal((await readFile(join(profile, "server.txt"), "utf8")).trim(), "on-device");
  // Restore to the original path. Keep the source so we know the test exercised
  // the backup, including its private database credential, port and uploads.
  const status = JSON.parse(await readFile(join(profile, "backup-status.json"), "utf8"));
  assert.ok(status.time, status.error);
  const [snapshot] = await readdir(status.folder);
  await rename(join(profile, "OnDevice"), join(profile, "Original"));
  await cp(join(status.folder, snapshot, "OnDevice"), join(profile, "OnDevice"), { recursive: true });
  app = await launchPackaged(profile);
  const reopened = await workspace();
  assert.equal(new URL(reopened.url()).origin, origin);
  await expect(reopened.locator("html")).toHaveAttribute("data-desktop-window", windowId);
  await reopened.goto(origin + "/p/" + id);
  await expect(reopened.locator(".lit-editor .bn-editor")).toContainText("Kingfisher שלום");
  assert.equal(await reopened.evaluate(async url => (await fetch(url)).text(), result.url), "Offline");
  const local = join(dirname(executablePath), process.platform === "darwin" ? "../Resources/local" : "resources/local");
  const ctl = join(local, "postgres/bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl");
  await reopened.evaluate(() => { window.beforeDisconnect = true; });
  execFileSync(ctl, ["stop", "-D", dirname(lock), "-m", "fast", "-w", "-t", "10"]);
  const cover = () => app.windows().find(p => p.url().endsWith("/offline.html"));
  await expect.poll(() => !!cover()).toBe(true);
  await cover().locator("#retry").click();
  await expect.poll(() => !cover() && existsSync(lock), { timeout: 15000 }).toBe(true);
  assert.equal(await reopened.evaluate(() => window.beforeDisconnect), true);
  assert.equal(await reopened.evaluate(async url => (await fetch(url)).text(), result.url), "Offline");
  await reopened.close();
  await expect.poll(() => existsSync(lock), { timeout: 10000 }).toBe(false);
  await assert.rejects(fetch(origin));
});
