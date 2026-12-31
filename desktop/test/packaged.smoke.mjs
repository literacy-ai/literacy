// Exercise the actual packaged app with two disposable server origins. Never use a personal profile.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, get } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import pkg from "../package.json" with { type: "json" };
import { readBuildInfo } from "../../shared/buildInfo.mjs";
import { launchPackaged, oncePerRelease, perOS, updateBuild } from "./packagedPath.mjs";

const workspaceHTML = '<main class="lit-app"><p>Section one</p><p>Section two</p><button data-change-server>Change server…</button></main>';

async function fixture(t, unavailable = () => false, body = workspaceHTML) {
  const server = createServer((req, res) => {
    if (req.url === "/auth/config") return res.end(JSON.stringify({ devLogin: true }));
    if (unavailable()) return res.writeHead(503).end("Temporary outage");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<title>Test workspace</title><div id="root">${body}</div>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

async function client(t) {
  const profile = await mkdtemp(join(tmpdir(), "literacy-test-"));
  let app;
  const launch = async dist => {
    app = await launchPackaged(profile, dist);
    return app;
  };
  t.after(async () => {
    await app?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  // The recovery view also appears in Playwright's window list during startup.
  const workspace = async url => {
    const page = () => app.windows().find(w => w.url().startsWith(url + "/"));
    await expect.poll(() => !!page(), { timeout: 20000 }).toBe(true);
    return page();
  };
  const connect = async (setup, url) => {
    // The previous release and direct server changes may show the address field at once.
    await setup.locator("#choose-server:visible, input:visible").waitFor();
    const choose = setup.locator("#choose-server");
    if (await choose.isVisible()) await choose.click();
    await setup.locator("input").fill(url);
    await setup.getByText("Connect", { exact: true }).click();
    const page = await workspace(url);
    await expect.poll(() => setup.isClosed()).toBe(true);
    await expect(page).toHaveTitle("Test workspace");
    return page;
  };
  return { profile, launch, workspace, connect };
}

// Cancel and Escape close the native window synchronously. Electron can
// destroy the picker before Playwright acknowledges that input.
async function cancelPicker(picker, action) {
  assert.equal(picker.isClosed(), false);
  try {
    await action();
  } catch (error) {
    if (!picker.isClosed() || !error.message.includes("Target page, context or browser has been closed")) throw error;
  }
  await expect.poll(() => picker.isClosed()).toBe(true);
}

// Exercise replacement of the app on a real, populated profile. No OS
// installer runs. CI uses the candidate twice only for the first release.
const previous = process.env.LITERACY_UPGRADE_FROM;
if (previous) perOS("desktop upgrade keeps server sign-in, local notes and attachments", { timeout: 90000 }, async t => {
  const server = await fixture(t, undefined, '<main class="lit-app"><button data-change-server="local">Go local</button></main>');
  const { launch, connect, workspace, profile } = await client(t);
  const old = await launch(previous);
  const version = await old.evaluate(({ app }) => app.getVersion());
  t.diagnostic(`Desktop ${version} → ${pkg.version}`);
  const page = await connect(await old.firstWindow(), server);
  await page.evaluate(() => { document.cookie = "session=upgrade; path=/; max-age=600"; });

  const picker = old.waitForEvent("window");
  await page.getByText("Go local").click();
  await (await picker).locator("#local").click();
  const local = () => old.windows().find(w => w.url().startsWith("http://127.0.0.1:") && w !== page);
  await expect.poll(() => !!local(), { timeout: 20000 }).toBe(true);
  const editor = local();
  // A new workspace opens on its Welcome page.
  await editor.locator(".lit-sidebar-compose").click();
  await editor.locator(".lit-title").fill("Field notes");
  await editor.locator(".lit-title").press("Enter");
  await editor.locator(".lit-editor:not(.lit-loading) .bn-editor").waitFor();
  await editor.keyboard.insertText("Kingfisher שלום");
  await editor.keyboard.press("Enter");
  await editor.keyboard.type("/file");
  await expect(editor.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText("File");
  await editor.keyboard.press("Enter");
  await editor.locator(".bn-panel input[type=file]").setInputFiles({
    name: "field.txt", mimeType: "text/plain", buffer: Buffer.from("Pond"),
  });
  const file = editor.locator('.bn-block-content[data-name="field.txt"]');
  await expect(file).toHaveAttribute("data-url", /^\/uploads\//);
  const note = { url: editor.url(), file: await file.getAttribute("data-url") };
  await expect.poll(() => editor.evaluate(() =>
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
  await old.close();
  assert.equal(existsSync(join(profile, "OnDevice/database/data/postmaster.pid")), false);
  const candidate = await launch();
  assert.equal(await candidate.evaluate(({ app }) => app.getVersion()), pkg.version);
  const reopened = await workspace(new URL(note.url).origin);
  await reopened.locator(".lit-sidebar").waitFor();
  await reopened.goto(note.url);
  await expect(reopened.locator(".lit-editor .bn-editor")).toContainText("Kingfisher שלום");
  await expect(reopened.locator('.bn-block-content[data-name="field.txt"]')).toHaveAttribute("data-url", note.file);
  assert.equal(await reopened.evaluate(async path => (await fetch(path)).text(), note.file), "Pond");
  const switcher = candidate.waitForEvent("window");
  await reopened.locator("button.lit-workspace").click();
  await reopened.locator(".lit-ws-menu [data-change-server]").click();
  const setup = await switcher;
  await expect(setup.locator("input")).toHaveValue(server);
  await connect(setup, server);
  const restored = await workspace(server);
  await expect(restored).toHaveTitle("Test workspace");
  assert.equal(await restored.evaluate(() => document.cookie), "session=upgrade");
});

perOS("the packaged client isolates the server, sessions and browser", { timeout: 45000 }, async t => {
  let down = false;
  const first = await fixture(t, () => down);
  const { launch, workspace, connect, profile } = await client(t);
  let app = await launch();
  const setup = await app.firstWindow();
  const choose = setup.getByRole("button", { name: "Connect to a server" });
  const address = setup.locator("input");
  const active = () => setup.evaluate(() => document.activeElement.id);
  await expect(choose).toBeVisible();
  await expect(address).toBeHidden();
  await choose.click();
  assert.equal(await active(), "url");
  await address.fill("http://example.org");
  await address.press("Escape");
  assert.equal(await active(), "choose-server");
  await expect(address).toBeHidden();
  await choose.click();
  await expect(address).toHaveValue("http://example.org");
  await setup.getByRole("button", { name: "Back" }).click();
  assert.equal(await active(), "choose-server");
  await choose.click();
  await setup.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(setup.getByRole("status")).toContainText("HTTPS");
  const page = await connect(setup, first);
  assert.equal(await page.evaluate(() => typeof window.require + typeof window.process + typeof window.connection),
    "undefinedundefinedundefined");
  assert.match(await page.evaluate(() => navigator.userAgent), /LiteracyDesktop\/1/);
  // Menu actions work even after dragging a column has left focus on the body.
  // On macOS the new window may still be in the background after setup.
  // Wait for native focus before sending a menu action to the workspace.
  await expect.poll(() => app.evaluate(({ BrowserWindow }, url) =>
    BrowserWindow.getAllWindows().some(win => win.isVisible() && win.webContents.getURL() === url),
  page.url())).toBe(true);
  await app.evaluate(({ app, BrowserWindow }, url) => {
    if (process.platform === "darwin") app.focus({ steal: true });
    BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url).focus();
  }, page.url());
  await expect.poll(() => app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL())).toBe(page.url());
  const edit = label => app.evaluate(async ({ Menu }, label) => {
    const menu = Menu.getApplicationMenu().items.find(item => item.label === "Edit");
    await menu.submenu.items.find(item => item.label === label).click();
  }, label);
  await page.evaluate(() => {
    for (const action of ["undo", "redo"]) document.addEventListener("literacy:" + action, event => {
      if (document.activeElement.tagName === "INPUT") return;
      event.preventDefault();
      document.body.dataset.history = (document.body.dataset.history || "") + action;
    });
  });
  await edit("Undo");
  await edit("Redo");
  await expect(page.locator("body")).toHaveAttribute("data-history", "undoredo");
  await page.evaluate(() => document.body.appendChild(document.createElement("input")).focus());
  await page.keyboard.type("draft");
  await edit("Undo");
  await expect(page.locator("input")).toHaveValue("");
  await edit("Redo");
  await expect(page.locator("input")).toHaveValue("draft");
  await expect(page.locator("body")).toHaveAttribute("data-history", "undoredo");
  await page.evaluate(() => { document.cookie = "test=1; max-age=180"; });
  await app.close();
  down = true;
  app = await launch();
  const failure = () => app.windows().find(w => w.url().endsWith("/offline.html"));
  await expect.poll(() => !!failure()).toBe(true);
  await expect(failure().getByRole("heading")).toHaveText("Can’t reach your server");
  await expect(failure().locator("#address")).toHaveText(first);
  await expect(failure().locator("#change")).toHaveText("Local or server");
  down = false;
  await failure().getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => !!failure()).toBe(false);
  const reopened = await workspace(first);
  await expect(reopened).toHaveURL(first + "/");
  assert.equal(await reopened.evaluate(() => document.cookie), "test=1");
  await expect(reopened.locator("html")).toHaveAttribute("data-local-workspaces");
  assert.equal(existsSync(join(profile, "OnDevice")), false);
  if (process.platform === "darwin") {
    const titlebar = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      return { inset: win.getWindowButtonPosition(), barHeight: win.getBounds().height - win.getContentBounds().height };
    });
    assert.deepEqual(titlebar.inset, { x: 14, y: 13 });
    assert.equal(titlebar.barHeight, 0);
  }
});

perOS("Find on Page routes the Edit menu to the active workspace", { timeout: 30000 }, async t => {
  const url = await fixture(t, undefined, `<main class="lit-app"><input type="search"></main>`);
  const { launch, connect } = await client(t);
  const app = await launch();
  const page = await connect(await app.firstWindow(), url);
  await page.evaluate(() => document.addEventListener("literacy:find-page", () => {
    document.querySelector("input").focus();
  }));
  await app.evaluate(({ app, BrowserWindow }) => {
    if (process.platform === "darwin") app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0].focus();
  });
  await expect.poll(() => app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL())).toBe(page.url());
  await app.evaluate(({ Menu }) => {
    const edit = Menu.getApplicationMenu().items.find(item => item.label === "Edit");
    edit.submenu.items.find(item => item.label === "Find on Page…").click();
  });
  await expect(page.getByRole("searchbox")).toBeFocused();
  await expect(page.locator("html")).not.toHaveAttribute("data-desktop-find");
});

perOS("New Window shares sign-in but keeps navigation and tabs independent", { timeout: 30000 }, async t => {
  const url = await fixture(t);
  const { launch, connect } = await client(t);
  const app = await launch();
  const first = await connect(await app.firstWindow(), url);
  await first.evaluate(() => {
    document.cookie = "session=test; path=/";
    sessionStorage.setItem("tabs", "first");
    history.pushState(null, "", "/p/first");
  });

  const source = await app.browserWindow(first);
  await source.evaluate(win => win.setSize(910, 580));
  await expect.poll(() => source.evaluate(win => win.getSize())).toEqual([910, 580]);
  const accelerator = await app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu().items.find(item => item.label === "File");
    const command = file.submenu.items.find(item => item.label === "New Window");
    command.click();
    return command.accelerator;
  });
  assert.equal(accelerator, "CmdOrCtrl+Shift+N");
  const windows = () => app.windows().filter(w => w.url().startsWith(url + "/"));
  await expect.poll(() => windows().length).toBe(2);
  const second = windows().find(w => w !== first);
  await expect(second).toHaveTitle("Test workspace");
  const menuWindow = await app.browserWindow(second);
  await expect.poll(() => menuWindow.evaluate(win => win.getSize())).toEqual([910, 580]);
  assert.equal(await second.evaluate(() => document.cookie), "session=test");
  assert.equal(await second.evaluate(() => sessionStorage.getItem("tabs")), null);
  await second.evaluate(() => {
    sessionStorage.setItem("tabs", "second");
    history.pushState(null, "", "/p/second");
  });
  await expect(first).toHaveURL(url + "/p/first");
  assert.equal(await first.evaluate(() => sessionStorage.getItem("tabs")), "first");
  const closeCommand = await app.evaluate(({ Menu, BrowserWindow }, title) => {
    const file = Menu.getApplicationMenu().items.find(item => item.label === "File");
    const command = file.submenu.items.find(item => item.label === "Close Window");
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith(title));
    command.click(undefined, win);
    return command.accelerator;
  }, "/p/second");
  assert.equal(closeCommand, "CmdOrCtrl+Shift+W");
  await expect.poll(() => windows().length).toBe(1);
  await expect(first).toHaveURL(url + "/p/first");
  await first.reload();
  await expect(first.locator(".lit-app")).toBeVisible();
  assert.equal(await first.evaluate(() => sessionStorage.getItem("tabs")), "first");

  // A bare Xvfb display has no window manager to handle maximize.
  if (process.platform !== "linux") {
    await source.evaluate(win => win.maximize());
    await expect.poll(() => source.evaluate(win => win.isMaximized())).toBe(true);
  } else {
    await source.evaluate(win => win.setSize(800, 500));
  }
  // Send through Electron's input path. CDP key events bypass native shortcuts.
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.focus();
    const modifiers = [process.platform === "darwin" ? "meta" : "control", "shift"];
    for (const type of ["keyDown", "keyUp"]) win.webContents.sendInputEvent({ type, keyCode: "N", modifiers });
  });
  await expect.poll(() => windows().length).toBe(2);
  const third = windows().find(w => w !== first);
  await expect(third.locator(".lit-app")).toBeVisible();
  const shortcutWindow = await app.browserWindow(third);
  if (process.platform !== "linux") {
    await expect.poll(() => shortcutWindow.evaluate(win => win.isMaximized())).toBe(true);
  } else {
    await expect.poll(() => shortcutWindow.evaluate(win => win.getSize())).toEqual([800, 500]);
  }
  const sourceSize = await source.evaluate(win => win.getSize());
  await expect.poll(() => shortcutWindow.evaluate(win => win.getSize())).toEqual(sourceSize);
  assert.equal(await shortcutWindow.evaluate(win => win.isFullScreen()), false);
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith("/p/first"));
    win.focus();
    const modifiers = [process.platform === "darwin" ? "meta" : "control", "shift"];
    for (const type of ["keyDown", "keyUp"]) win.webContents.sendInputEvent({ type, keyCode: "W", modifiers });
  });
  await expect.poll(() => windows().length).toBe(1);
  await expect(third.locator(".lit-app")).toBeVisible();

  if (process.platform === "darwin") {
    const area = await app.evaluate(({ screen, BrowserWindow }) =>
      screen.getDisplayMatching(BrowserWindow.getAllWindows()[0].getBounds()).workArea);
    await shortcutWindow.evaluate((win, bounds) => {
      win.unmaximize();
      win.setBounds(bounds);
    }, area);
    await expect.poll(() => shortcutWindow.evaluate(win => win.getBounds())).toEqual(area);
    await app.evaluate(({ Menu }) => {
      const file = Menu.getApplicationMenu().items.find(item => item.label === "File");
      file.submenu.items.find(item => item.label === "New Window").click();
    });
    await expect.poll(() => windows().length).toBe(2);
    const fourth = await app.browserWindow(windows().find(w => w !== third));
    await expect.poll(() => fourth.evaluate(win => win.getBounds())).toEqual(area);
    assert.equal(await fourth.evaluate(win => win.isFullScreen()), false);
  }
});

perOS("a late background reload or connection error leaves focus in the updating window", { timeout: 30000 }, async t => {
  let down = false;
  const url = await fixture(t, () => down);
  const { launch, connect } = await client(t);
  const app = await launch();
  const first = await connect(await app.firstWindow(), url);
  await app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu().items.find(item => item.label === "File");
    file.submenu.items.find(item => item.label === "New Window").click();
  });
  const other = () => app.windows().find(page => page !== first && page.url() === url + "/");
  await expect.poll(() => !!other()).toBe(true);
  const second = other();
  const front = await app.browserWindow(first);
  const back = await app.browserWindow(second);
  await expect.poll(() => back.evaluate(win => win.isVisible())).toBe(true);
  await front.evaluate(win => win.focus());
  const focused = () => front.evaluate(win => win.isFocused() && win.webContents.isFocused());
  await expect.poll(focused).toBe(true);

  // The update initiator reloads first. Other windows may wait on a pending save.
  await first.reload();
  await expect.poll(focused).toBe(true);
  await second.reload();
  await expect.poll(() => back.evaluate(win => win.contentView.children.length)).toBe(0);
  await expect.poll(focused).toBe(true);

  down = true;
  await second.reload();
  const recovery = () => app.windows().find(page => page.url().endsWith("/offline.html"));
  await expect.poll(() => !!recovery()).toBe(true);
  await expect(recovery().getByRole("heading")).toHaveText("Can’t reach your server");
  await expect.poll(focused).toBe(true);
});

perOS("quitting restores only open windows with their own identities and sizes", { timeout: 45000 }, async t => {
  const url = await fixture(t);
  const { launch, connect } = await client(t);
  let app = await launch();
  const first = await connect(await app.firstWindow(), url);
  const windows = () => app.windows().filter(page => page.url().startsWith(url + "/"));
  const openWindow = async () => {
    const existing = windows();
    await app.evaluate(({ Menu }) => {
      const file = Menu.getApplicationMenu().items.find(item => item.label === "File");
      file.submenu.items.find(item => item.label === "New Window").click();
    });
    await expect.poll(windows).toHaveLength(existing.length + 1);
    const page = windows().find(page => !existing.includes(page));
    await expect(page.locator(".lit-app")).toBeVisible();
    return page;
  };
  const second = await openWindow();
  const third = await openWindow();
  const identity = page => page.evaluate(() => document.documentElement.dataset.desktopWindow);
  const ids = await Promise.all([first, second, third].map(identity));
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, 3);
  const sizes = new Map([[ids[0], [910, 580]], [ids[2], [800, 500]]]);
  for (const page of [first, third]) {
    const win = await app.browserWindow(page);
    const size = sizes.get(await identity(page));
    await win.evaluate((win, [width, height]) => win.setSize(width, height), size);
    await expect.poll(() => win.evaluate(win => win.getSize())).toEqual(size);
  }
  // Closing the middle window must not renumber the last one.
  await second.close();
  await expect.poll(windows).toHaveLength(2);
  const front = await app.browserWindow(first);
  await front.evaluate(win => win.focus());
  await expect.poll(() => front.evaluate(win => win.isFocused())).toBe(true);
  const closed = app.waitForEvent("close");
  await app.evaluate(({ app }) => { setImmediate(() => app.quit()); });
  await closed;

  app = await launch();
  await expect.poll(windows).toHaveLength(2);
  for (const page of windows()) {
    await expect(page.locator(".lit-app")).toBeVisible();
    const id = await identity(page);
    assert.ok(sizes.has(id), "unexpected or duplicate restored window");
    const win = await app.browserWindow(page);
    await expect.poll(() => win.evaluate(win => win.getSize())).toEqual(sizes.get(id));
    if (id === ids[0]) await expect.poll(() => win.evaluate(win => win.isFocused())).toBe(true);
    sizes.delete(id);
  }
  assert.equal(sizes.size, 0);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 2);
});

perOS("packaged builds publish their version and only forward trusted, uncanceled update clicks", { timeout: 30000 }, async t => {
  const url = await fixture(t, undefined, `<main class="lit-app">
    <script type="module">document.body.dataset.bootVersion = document.documentElement.dataset.desktopVersion</script>
    <button data-check-desktop-update>Check</button>
    <button data-install-desktop-update><span>Restart</span></button>
  </main>`);
  const { launch, connect } = await client(t);
  const app = await launch();
  const page = await connect(await app.firstWindow(), url);
  await expect(page.locator("body")).toHaveAttribute("data-boot-version", pkg.version);
  await expect(page.locator("html")).toHaveAttribute("data-desktop-version", pkg.version);
  const { commit } = readBuildInfo();
  if (commit) await expect(page.locator("html")).toHaveAttribute("data-desktop-commit", commit);
  await expect(page.locator("html")).toHaveAttribute("data-desktop-update", updateBuild ? "idle" : "disabled");
  await app.evaluate(({ BrowserWindow, dialog }) => {
    const page = BrowserWindow.getAllWindows()[0].webContents;
    page.attempts = [];
    for (const action of ["check", "install"]) page.ipc.on(action + "-desktop-update", () => page.attempts.push(action));
    dialog.showMessageBox = async () => page.attempts.push("dialog");
  });
  const attempts = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.attempts);
  if (updateBuild) {
    await page.evaluate(() => window.addEventListener("literacy:check-updates", () => {
      document.body.dataset.menuState = document.documentElement.dataset.desktopUpdate;
    }));
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items
      .find(item => item.label === "Check for Updates…").click());
    await expect(page.locator("body")).toHaveAttribute("data-menu-state", "checking");
    await expect(page.locator("html")).toHaveAttribute("data-desktop-update", "error");
    assert.deepEqual(await attempts(), []); // The workspace presents one result, with no second native dialog.
  }
  const button = page.getByRole("button", { name: "Restart" });
  await button.evaluate(node => {
    document.documentElement.setAttribute("data-desktop-update", "ready");
    node.click(); // A script cannot request a restart or authorize an install.
    node.addEventListener("click", e => e.preventDefault(), { once: true });
  });
  await button.click(); // A pending save vetoes the action.
  await page.getByRole("button", { name: "Check" }).click();
  await expect.poll(attempts).toEqual(["check"]);
  await button.click();
  await expect.poll(attempts).toEqual(["check", "install"]);
  assert.equal(page.isClosed(), false);
});

oncePerRelease("working on this computer needs confirmation and preserves the server session", { timeout: 45000 }, async t => {
  const server = await fixture(t, undefined, '<main class="lit-app"><button data-change-server="local">Work on this computer…</button></main>');
  const { profile, launch, connect } = await client(t);
  const app = await launch();
  const page = await connect(await app.firstWindow(), server);
  await page.evaluate(() => { document.cookie = "test=1; max-age=180"; });
  const change = async source => {
    const picker = app.waitForEvent("window");
    await source.locator("button[data-change-server]").click();
    return picker;
  };
  const cancelled = await change(page);
  await expect(cancelled.locator("input")).toBeHidden();
  await cancelPicker(cancelled, () => cancelled.locator("#cancel").click());
  assert.equal((await readFile(join(profile, "server.txt"), "utf8")).trim(), server);
  const picker = await change(page);
  await picker.getByRole("button", { name: "Create a local workspace" }).click();
  await expect.poll(() => picker.isClosed(), { timeout: 20000 }).toBe(true);
  const local = app.windows().find(w => w.url().startsWith("http://127.0.0.1:"));
  await expect(local.locator(".lit-sidebar")).toBeVisible();
  assert.equal(await local.evaluate(() => document.cookie.includes("test=1")), false);
  await local.locator("button.lit-workspace").click();
  const returning = await change(local);
  await expect(returning.locator("input")).toHaveValue(server);
  await expect(returning.locator("#local")).toBeHidden();
  const back = await connect(returning, server);
  assert.equal(await back.evaluate(() => document.cookie), "test=1");
  const again = await change(back);
  await expect(again.locator("#local")).toHaveText("Open local workspaces");
  await again.close();
});

perOS("canceling local startup cannot stop a new attempt or lose the window's tabs", { timeout: 45000 }, async t => {
  const first = await fixture(t, () => false, '<main class="lit-app"><button data-change-server="local">Go local</button></main>');
  const { profile, launch, connect } = await client(t);
  const app = await launch();
  const page = await connect(await app.firstWindow(), first);
  const windowId = await page.evaluate(() => document.documentElement.dataset.desktopWindow);
  assert.ok(windowId);
  const open = async () => {
    const picker = app.waitForEvent("window");
    await page.getByText("Go local").click();
    const win = await picker;
    await win.locator("#local").click();
    return win;
  };
  const canceled = await open();
  await expect.poll(() => readFile(join(profile, "OnDevice/port"), "utf8").catch(() => ""), { intervals: [20] }).toBeTruthy();
  await cancelPicker(canceled, () => canceled.locator("#cancel").click());
  const retry = await open();
  await expect.poll(() => retry.isClosed(), { timeout: 18000 }).toBe(true);
  const local = app.windows().find(w => w.url().startsWith("http://127.0.0.1:"));
  await expect(local.locator(".lit-sidebar")).toBeVisible();
  assert.equal(await local.evaluate(() => document.documentElement.dataset.desktopWindow), windowId);
  assert.equal(await local.evaluate(async () => (await fetch("/auth/config")).status), 200);
});

oncePerRelease("changing servers keeps the current workspace until the next one opens", { timeout: 45000 }, async t => {
  const first = await fixture(t);
  const second = await fixture(t);
  const { profile, launch, workspace, connect } = await client(t);
  const app = await launch();
  const page = await connect(await app.firstWindow(), first);
  await page.evaluate(() => { document.cookie = "test=1; max-age=180"; });
  const next = app.waitForEvent("window");
  await app.evaluate(({ Menu }, label) => Menu.getApplicationMenu().items[0].submenu.items
    .find(item => item.label === label).click(), "Local or Server…");
  const change = await next;
  await expect(change.locator("input")).toHaveValue(first);
  const saved = async () => (await readFile(join(profile, "server.txt"), "utf8")).trim();
  const original = async () => {
    assert.equal(page.isClosed(), false);
    assert.equal(await saved(), first);
    assert.equal(await page.evaluate(() => document.cookie), "test=1");
  };
  await original();
  await cancelPicker(change, () => change.keyboard.down("Escape"));

  const openPicker = async () => {
    const picker = app.waitForEvent("window");
    await page.getByRole("button", { name: "Change server…" }).click();
    const win = await picker;
    await expect(win.locator("input")).toHaveValue(first);
    return win;
  };
  // The config endpoint works even if the actual app fails.
  const picker = await openPicker();
  const broken = await fixture(t, () => true);
  await picker.locator("input").fill(broken);
  await picker.getByRole("button", { name: "Connect" }).click();
  await expect(picker.getByRole("status")).toContainText("Couldn’t open");
  await original();

  // The real app can load its shell but fail while fetching a session.
  const retry = await fixture(t, () => false, '<div class="lit-login"><div role="alert">Unavailable</div>' +
    '<button class="lit-login-btn">Retry</button><button class="lit-login-btn" data-change-server>Change</button></div>');
  await picker.locator("input").fill(retry);
  await picker.getByRole("button", { name: "Connect" }).click();
  await expect(picker.getByRole("status")).toContainText("Couldn’t open");
  await original();

  // Cancel while the new server is still starting up.
  const slow = await fixture(t, () => false, '<div class="lit-splash"></div>');
  await picker.locator("input").fill(slow);
  await picker.getByRole("button", { name: "Connect" }).click();
  const waiting = await workspace(slow);
  await original();
  await cancelPicker(picker, () => picker.getByRole("button", { name: "Cancel" }).click());
  await expect.poll(() => waiting.isClosed()).toBe(true);
  await original();

  // A successful connection still respects the editor's unsynced changes guard.
  await page.evaluate(() => {
    window.onbeforeunload = event => {
      event.preventDefault();
      event.returnValue = true;
    };
  });
  await app.evaluate(({ dialog }) => {
    const show = dialog.showMessageBoxSync;
    dialog.showMessageBoxSync = () => {
      dialog.showMessageBoxSync = show;
      return 0; // Stay
    };
  });
  const stay = await openPicker();
  await stay.locator("input").fill(second);
  await stay.getByRole("button", { name: "Connect" }).click();
  await expect.poll(() => stay.isClosed()).toBe(true);
  await original();
  await page.evaluate(() => { window.onbeforeunload = null; });

  const other = await connect(await openPicker(), second);
  assert.equal(page.isClosed(), true);
  assert.equal(await saved(), second);
  assert.equal(await other.evaluate(() => document.cookie), "");
});

perOS("desktop sign-in opens only from a trusted click and keeps the session in the workspace", { timeout: 30000 }, async t => {
  const code = randomBytes(32).toString("base64url");
  const calls = [];
  let redirected = false;
  const server = createServer(async (req, res) => {
    if (req.url === "/auth/config") return res.end(JSON.stringify({
      oidc: { label: "Example ID" }, desktopSignIn: true, devLogin: false, demo: false,
    }));
    if (req.url === "/auth/desktop/exchange") {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls.push({ headers: req.headers, method: req.method, body: JSON.parse(body) });
      if (calls.length === 1) return res.writeHead(307, { Location: "/wrong" }).end();
      return res.writeHead(200, {
        "Content-Type": "application/json", "Set-Cookie": "session=test; HttpOnly; SameSite=Lax; Path=/; Max-Age=180",
      }).end('{"ok":true}');
    }
    if (req.url === "/wrong") redirected = true;
    const login = '<button class="lit-login-btn" data-start-sign-in>Continue</button><button data-cancel-sign-in>Cancel</button>';
    const loggedIn = req.headers.cookie === "session=test";
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>Test workspace</title><div id="root">${loggedIn ? workspaceHTML : login}</div>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const { launch, connect } = await client(t);
  const app = await launch();
  await app.evaluate(({ shell }) => {
    globalThis.opened = [];
    shell.openExternal = async url => { globalThis.opened.push(url); };
  });
  const page = await connect(await app.firstWindow(), origin);
  await app.evaluate(({ app, BrowserWindow }) => {
    if (process.platform === "darwin") app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0].focus();
  });
  await expect.poll(() => app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL())).toBe(page.url());
  const state = status => expect(page.locator("html")).toHaveAttribute("data-desktop-sign-in", status);
  const start = page.getByRole("button", { name: "Continue" });
  const opened = () => app.evaluate(() => globalThis.opened);
  await state("idle");
  await start.evaluate(node => {
    node.click();
    node.addEventListener("click", event => event.preventDefault(), { once: true });
  });
  await start.click();
  assert.deepEqual(await opened(), []);
  const begin = async count => {
    await start.click();
    await state("waiting");
    await expect.poll(opened).toHaveLength(count);
    const url = new URL((await opened()).at(-1));
    assert.equal(url.origin + url.pathname, origin + "/auth/desktop/start");
    const p = url.searchParams;
    return {
      callback: `http://127.0.0.1:${p.get("port")}/callback?state=${p.get("state")}&code=${code}`,
      challenge: p.get("challenge"),
    };
  };
  const complete = url => new Promise((resolve, reject) => {
    get(url, res => { res.resume(); res.on("end", resolve); }).on("error", reject);
  });
  const canceled = await begin(1);
  await page.getByRole("button", { name: "Cancel" }).click();
  await state("idle");
  await assert.rejects(complete(canceled.callback));
  const stale = await begin(2);
  await page.reload();
  await state("idle");
  await assert.rejects(complete(stale.callback));
  await complete((await begin(3)).callback);
  await state("failed");
  assert.equal(redirected, false);
  const current = await begin(4);
  await complete(current.callback);
  assert.equal(calls.length, 2);
  const { method, headers, body } = calls[1];
  assert.equal(method, "POST");
  assert.equal(headers["content-type"], "application/json");
  assert.ok(!headers.origin || headers.origin === origin);
  assert.equal(body.code, code);
  assert.equal(createHash("sha256").update(body.verifier).digest("base64url"), current.challenge);
  await expect(page.locator(".lit-app")).toBeVisible();
  assert.equal(await page.evaluate(() => document.cookie), "");
  await page.reload();
  await expect(page.locator(".lit-app")).toBeVisible();
});
