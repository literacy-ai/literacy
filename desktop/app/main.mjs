import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell, webContents } from "electron";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { allowedDownload, localNavigation, partition, serverOrigin, webURL } from "./policy.mjs";
import { localRuntime } from "./localRuntime.mjs";
import { backupSettings, limits, readBackupFile, saveBackupFile } from "./backupSettings.mjs";
import { installRecovery } from "./recovery.mjs";
import pkg from "../package.json" with { type: "json" };
import { desktopSignInError, discoverLocalServer } from "./discovery.mjs";
import { desktopSignIn } from "./signIn.mjs";
import { releaseAssets, releaseURL } from "./releaseAssets.mjs";
import { configureUpdates, scheduleUpdates } from "./updates.mjs";
import { newWindowId, readWindows, saveWindows, snapshot, tabDropTarget, tabWindowFrame, windowFrame } from "./windows.mjs";
import { allowPermission, badgeText, dotBitmap, throttle, totalUnread, unreadCount, unreadLabel } from "./notifications.mjs";

// Keep server sessions and window IDs in one fixed profile. Never use
// Application Support/Literacy, which self-hosters may use.
const profile = app.commandLine.getSwitchValue("user-data-dir");
const directory = profile || join(app.getPath("appData"), "Literacy Desktop");
mkdirSync(directory, { recursive: true, mode: 0o700 });
app.setPath("userData", directory);
app.setPath("sessionData", directory);
const noSandbox = app.commandLine.hasSwitch("no-sandbox");
app.enableSandbox();
// Keep the database and its backups out of Windows roaming profiles. An
// explicit user-data-dir must isolate everything, including packaged tests.
const localDirectory = !profile && process.platform === "win32" && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, "Literacy Desktop") : directory;
const localData = join(localDirectory, "OnDevice");
const localVersion = join(localData, "database", "data", "PG_VERSION");
const local = pkg.literacyLocal && localRuntime(localData, () => {
  const windows = [...workspaces.values()].filter(w => w.onDevice);
  if (!windows.length) {
    dialog.showErrorBox("Local workspace stopped unexpectedly", "Some edits may not have been saved. Reopen Literacy to check your drafts.");
  }
  for (const w of windows) w.recovery.disconnected();
}, backupStatus);
let warned;
function backupStatus(status) {
  if (status?.error && warned !== status.error) {
    void dialog.showMessageBox({ type: "warning", message: "Couldn’t back up local workspaces",
      detail: status.error + "\n\nOpen Literacy → Local Backups to review the folder and storage limit." });
  }
  warned = status?.error;
}
async function manageBackups() {
  try {
    const settings = backupSettings(localDirectory);
    const status = readBackupFile(localDirectory, "backup-status");
    const { response } = await dialog.showMessageBox({
      message: "Local backups",
      detail: [
        status?.error, status?.time ? "Last backup: " + new Date(status.time).toLocaleString() : "No backup yet.",
        "Once a day when data changes. Up to seven days plus one pre-upgrade copy.",
        "Storage limit: " + settings.limit + " GiB. The newest daily and upgrade copies are protected.",
        "Folder: " + join(settings.parent, "Literacy Backups"),
        "These copies include private files and are unencrypted. Choose a private folder on another drive for protection against device loss.",
      ].filter(Boolean).join("\n\n"),
      buttons: ["Done", "Choose Folder…", "Storage Limit…", ...(status?.folder ? ["Show Last Backup"] : [])],
      defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response === 3) {
      if (await shell.openPath(status.folder)) throw Error();
    } else if (response === 1) {
      const { filePaths } = await dialog.showOpenDialog({ title: "Choose a private folder for future backups",
        properties: ["openDirectory", "createDirectory"] });
      if (!filePaths.length) return;
      settings.parent = filePaths[0];
    } else if (response === 2) {
      const { response: index } = await dialog.showMessageBox({ message: "Backup storage limit",
        buttons: [...limits.map(size => size + " GiB"), "Cancel"], noLink: true,
        defaultId: limits.indexOf(settings.limit), cancelId: limits.length });
      if (!limits[index]) return;
      settings.limit = limits[index];
    } else return;
    if (response !== 3) {
      // On Windows the local profile needn't exist until the first local workspace.
      mkdirSync(localDirectory, { recursive: true, mode: 0o700 });
      saveBackupFile(localDirectory, "local-backups", settings);
    }
  } catch {
    dialog.showErrorBox("Can’t open backup settings", "Check the backup drive and the app’s storage permissions.");
  }
}

async function reconnectLocal(origin) {
  if (!current?.onDevice || !existsSync(localVersion) || await local.start() !== origin) throw new Error("Local store unavailable");
  for (const w of workspaces.values()) if (w.onDevice) w.recovery.reconnected();
}
const config = join(directory, "server.txt");
const layoutFile = join(directory, "windows.json");
const setupFile = join(import.meta.dirname, "connect.html");
// Only admitted workspace windows belong here. The server picker can stage
// a hidden window, which must not receive workspace privileges until accepted.
const workspaces = new Map();
const configuredSessions = new WeakSet();
let current; // most recently focused workspace, for native menu actions
let setup;
let openingLocal;
let updates;
let draining = false;
const prefs = { sandbox: true, nodeIntegration: false, contextIsolation: true, webviewTag: false };
const mac = process.platform === "darwin";
const titleBar = {
  titleBarStyle: "hidden",
  ...(mac ? { trafficLightPosition: { x: 14, y: 13 } } : {
    autoHideMenuBar: true, titleBarOverlay: { height: 39 },
  }),
  ...(process.platform === "linux" && app.isPackaged && { icon: join(process.resourcesPath, "icon.png") }),
};
const background = () => nativeTheme.shouldUseDarkColors ? "#191919" : "#ffffff";

// Keep the previous server address as a suggestion while working locally.
// Never save credentials or send the address to the local workspace.
function savedServer(previous = false) {
  try {
    const [value, last] = readFileSync(config, "utf8").trim().split(/\r?\n/);
    if (value === "on-device") return previous ? serverOrigin(last) : local ? value : null;
    return serverOrigin(value);
  }
  catch { return null; }
}

function showApp() {
  if (draining || updates?.restarting) return;
  const win = setup || current?.win;
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  newWindow();
}

function admit(workspace) {
  const { win } = workspace;
  workspaces.set(win.webContents, workspace);
  current = workspace;
  raise(win.webContents);
  win.on("focus", () => {
    current = workspace;
    raise(win.webContents);
  });
  if (unread.size) showUnread(); // give a new Windows taskbar button the dot
}

function newWindow(source = current?.win) {
  if (draining || updates?.restarting) return;
  if (setup) return showApp();
  const origin = current?.origin || savedServer();
  if (!origin || origin === "on-device") return connect();
  // Fill the same display's work area without creating another macOS Space.
  // For manually resized windows copy the actual frame, including its position.
  openWindow(origin, source ? windowFrame(source) : {}, true, current?.onDevice);
}

function openWindow(origin, { id, bounds, maximized }, foreground = true, onDevice = false, path = "/") {
  admit(createWorkspace(origin, bounds, id, onDevice, path));
  const { win: workspace, recovery } = current;
  recovery.start(() => {
    if (maximized) workspace.maximize();
    if (foreground) workspace.show();
    else workspace.showInactive();
  });
}

function connect(action) {
  if (draining || updates?.restarting) return;
  if (setup) return showApp();
  if (workspaces.size > 1) {
    void dialog.showMessageBox(current.win, {
      message: "Close the other Literacy windows before switching.",
      detail: "All windows must use the same connection.",
    });
    return;
  }
  current?.cancelSignIn();
  const fromLocal = current ? current.onDevice : savedServer() === "on-device";
  const resume = !current && fromLocal && action !== "choose";
  const offerLocal = local && !current?.onDevice && action !== "server";
  const existing = offerLocal && (fromLocal || existsSync(join(localData, "initialized")) || existsSync(localVersion));
  const device = !offerLocal ? "" : existing ? "open" : "create";
  // A server page can ask for the picker, but only a click in the bundled
  // picker can create or open the user's local workspaces.
  const localOnly = !!(device && action === "local" && current);
  const win = new BrowserWindow({
    ...titleBar, width: 462, height: localOnly ? 390 : device && current ? 540 : 426, useContentSize: true, resizable: false,
    backgroundColor: background(), show: false,
    webPreferences: { ...prefs, preload: join(import.meta.dirname, "connect.cjs") },
  });
  setup = win;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", e => e.preventDefault());
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => { setup = undefined; });
  const server = (fromLocal ? savedServer(true) : current?.origin || savedServer()) || "";
  if (!server) {
    win.webContents.ipc.handleOnce("discover", event =>
      event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === win.webContents.getURL()
        && event.senderFrame.url.split("?")[0] === pathToFileURL(setupFile).href ? discoverLocalServer() : null);
  }
  win.loadFile(setupFile, { query: {
    server, device, resume: resume ? "1" : "", changing: current ? "1" : "",
    localOnly: localOnly ? "1" : "", fromLocal: current?.onDevice ? "1" : "",
  } });
}

ipcMain.handle("connect", async (event, input) => {
  const win = setup;
  if (!win || event.senderFrame !== win.webContents.mainFrame ||
    event.senderFrame.url.split("?")[0] !== pathToFileURL(setupFile).href) return;
  if (input === null && local) {
    // The saved choice survives even if the entire OnDevice folder goes missing.
    const reopening = savedServer() === "on-device";
    if (reopening && !existsSync(localVersion)) {
      return "Local workspaces are missing. Restore the full OnDevice folder from a backup.";
    }
    openingLocal = win;
    try {
      const origin = await local.start();
      if (setup !== win) return;
      if (!current && reopening) {
        restoreWindows(origin, true);
        win.close();
        return;
      }
      return await switchTo(win, origin, true);
    } catch (error) {
      return error.message;
    } finally {
      if (openingLocal === win) {
        openingLocal = undefined;
        if (!current?.onDevice) await local.stop();
      }
    }
  }
  const origin = typeof input === "string" && serverOrigin(input);
  if (!origin) return "Enter an HTTPS server address without a path, or a local HTTP address.";
  if (current?.origin === origin && !current.recovery.covered()) return win.close();
  try {
    const response = await fetch(origin + "/auth/config", { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!response.ok) return "Check the server address and try again.";
    const error = desktopSignInError(origin, await response.json());
    if (error) return error;
  } catch {
    return "Couldn’t reach Literacy. Check the address and make sure the server is running.";
  }
  if (setup !== win) return;
  return switchTo(win, origin, false);
});

async function switchTo(win, origin, onDevice) {
  if (current?.origin === origin && current.onDevice === onDevice && !current.recovery.covered()) return win.close();
  // A valid /auth/config alone doesn't mean the app, JS or workspace can load.
  // Stage a new isolated session while the current editor stays live.
  // The same logical window keeps its tabs in each destination's isolated session.
  const next = createWorkspace(origin, undefined, current?.id, onDevice);
  const cancel = () => {
    if (!next.win.isDestroyed()) next.win.destroy();
  };
  win.once("closed", cancel);
  const temp = config + ".tmp";
  let staged = false;
  try {
    if (!await next.recovery.loadHidden() || setup !== win) {
      return onDevice ? "Couldn’t open local workspaces. Please try again." : "Couldn’t open Literacy on that server. Check the address and try again.";
    }
    try {
      const destination = onDevice ? ["on-device", savedServer(true)].filter(Boolean).join("\n") : origin;
      writeFileSync(temp, destination + "\n", { mode: 0o600 });
      staged = true;
    } catch {
      return "Couldn’t save your choice. Check the app’s storage permissions.";
    }
    win.hide();
    if (current && !await current.closeWorkspace()) {
      win.close();
      return;
    }
    if (setup !== win || next.win.isDestroyed()) return;
    admit(next);
    try {
      renameSync(temp, config);
      staged = false;
    } catch {
      dialog.showErrorBox("Couldn’t save your choice", "Your workspace is open, but Literacy won’t remember it when you restart.");
    }
    win.off("closed", cancel);
    win.close();
    next.win.show();
    next.win.webContents.focus();
    next.sendUpdateState();
  } finally {
    win.off("closed", cancel);
    if (!next.win.isDestroyed() && !workspaces.has(next.win.webContents)) cancel();
    if (staged) rmSync(temp, { force: true });
  }
}

// Inbox unread counts reported by each workspace page, shown on the app icon.
const unread = new Map();
let overlay;
function showUnread() {
  const count = totalUnread(unread.values());
  if (mac) app.dock?.setBadge(badgeText(count));
  else if (process.platform === "linux") app.setBadgeCount(count); // Unity-style launchers only
  else if (process.platform === "win32") {
    // Windows has no app badge, only an overlay on each taskbar button.
    overlay ??= nativeImage.createFromBitmap(dotBitmap(32), { width: 32, height: 32, scaleFactor: 2 });
    for (const { win } of workspaces.values()) {
      if (!win.isDestroyed()) win.setOverlayIcon(count ? overlay : null, count ? unreadLabel(count) : "");
    }
  }
}
function setUnread(contents, count) {
  if ((unread.get(contents) ?? 0) === count) return;
  if (count) unread.set(contents, count);
  else unread.delete(contents);
  showUnread();
}

// A notification click runs window.focus() in the page, which Electron
// doesn't pass on to the window. The preload asks instead.
const focusAllowed = throttle(2000);
// Each request also needs its own click, key press or mouse action (workspace.cjs).
const tabWindowAllowed = throttle(250);

// Workspace windows, most recently focused first: roughly front to back.
let focusOrder = [];
function raise(contents) {
  focusOrder = [contents, ...focusOrder.filter(c => c !== contents && workspaces.has(c))];
}

// A tab dragged off its strip (PageTabs): a window follows the cursor, either one opened
// for the tab or, for a window's only tab, that window itself. Released over another
// window's strip, the tab moves there. One drag at a time.
let tabDrag = null;
// Windows sent a dropped tab, until they confirm taking it: token -> { target, drag, timer }.
const tabDrops = new Map();

function tabDragWindows(drag) {
  return [...new Set([...focusOrder, ...workspaces.keys()])].flatMap(contents => {
    const workspace = workspaces.get(contents);
    const win = workspace?.win;
    if (!win || win.isDestroyed() || win === drag.follower || workspace.origin !== drag.origin ||
      !win.isVisible() || win.isMinimized()) return [];
    return [{ key: contents, content: win.getContentBounds(), zoom: contents.getZoomFactor(), bar: drag.bars.get(contents) }];
  });
}

function hoverTab(drag, point) {
  const hit = tabDropTarget(point, tabDragWindows(drag));
  if (drag.over && drag.over !== hit?.key && !drag.over.isDestroyed()) drag.over.send("tab-hover", null);
  drag.over = hit?.key ?? null;
  // Over another strip, the dragged window steps aside so the drop spot shows.
  if (!drag.follower.isDestroyed()) drag.follower.setOpacity(hit ? 0 : 1);
  if (hit) hit.key.send("tab-hover", { ...drag.move, workspace: drag.workspace, x: hit.x });
  return hit;
}

// Released away from any strip: the window stays where it is.
function settleTab(drag) {
  const { follower } = drag;
  if (follower.isDestroyed()) return;
  follower.setOpacity(1);
  follower.show();
  follower.focus();
}

function workspaceSession(origin, onDevice) {
  const ses = session.fromPartition(onDevice ? "persist:literacy-on-device" : partition(origin));
  if (configuredSessions.has(ses)) return ses;
  configuredSessions.add(ses);
  if (onDevice) ses.webRequest.onBeforeSendHeaders(local.authorize);
  // The download event belongs to the shared session, not an individual
  // window. Check the initiating renderer once, including background saves.
  ses.on("will-download", (event, item, source) => {
    if (workspaces.get(source)?.origin !== origin || !allowedDownload(item.getURL(), origin)) event.preventDefault();
    else item.setSaveDialogOptions({ title: "Save file" });
  });
  ses.setPermissionCheckHandler((_contents, permission, _url, details) => allowPermission(permission, details, origin));
  ses.setPermissionRequestHandler((_contents, permission, respond, details) => respond(allowPermission(permission, details, origin)));
  return ses;
}

// External sites never run in the app. Embedded pages may request popups too,
// so ask before passing even a validated HTTP(S) link to the default browser.
async function outside(win, input) {
  const url = webURL(input);
  if (!url || win.isDestroyed()) return;
  const result = await dialog.showMessageBox(win, {
    message: "Open this link in your browser?", detail: url.href,
    buttons: ["Open in Browser", "Cancel"], cancelId: 1, defaultId: 1,
  });
  if (!win.isDestroyed() && result.response === 0) {
    try { await shell.openExternal(url.href); }
    catch { dialog.showErrorBox("Couldn’t open link", "Check your default browser."); }
  }
}

function createWorkspace(origin, bounds = { width: 1320, height: 860 }, id = newWindowId(workspaces.values()), onDevice = false, path = "/") {
  const ses = workspaceSession(origin, onDevice);
  const win = new BrowserWindow({
    ...titleBar, ...bounds, minWidth: 650, minHeight: 440, show: false,
    title: "Literacy", backgroundColor: background(),
    webPreferences: {
      ...prefs, session: ses, navigateOnDragDrop: false, preload: join(import.meta.dirname, "workspace.cjs"),
      additionalArguments: [
        ...(local ? ["--literacy-local-workspaces"] : []),
        ...(onDevice ? ["--literacy-on-device"] : []),
        "--literacy-window=" + id,
        "--literacy-desktop-version=" + pkg.version,
        ...(pkg.literacyCommit ? ["--literacy-desktop-commit=" + pkg.literacyCommit] : []),
      ],
    },
  });
  const contents = win.webContents;
  contents.setUserAgent(contents.getUserAgent() + " LiteracyDesktop/1");
  // Handle the physical key even when the active keyboard layout changes.
  // Consuming the event also suppresses Electron's menu accelerator.
  contents.on("before-input-event", (event, input) => {
    const modifier = mac ? input.meta && !input.control : input.control && !input.meta;
    if (input.type !== "keyDown" || !modifier || !input.shift || input.alt || input.isComposing ||
      !workspaces.has(contents)) return;
    const key = input.code === "KeyN" || input.key.toLowerCase() === "n" ? "n"
      : input.code === "KeyW" || input.key.toLowerCase() === "w" ? "w" : "";
    if (!key) return;
    event.preventDefault();
    if (input.isAutoRepeat) return;
    if (key === "n") newWindow(win);
    else win.close(); // Keep the editor's unsynced-changes guard.
  });
  const recovery = installRecovery(win, origin, connect, !!local, onDevice ? reconnectLocal : undefined, path);
  const fromWorkspace = event => workspaces.has(contents) && event.senderFrame === contents.mainFrame &&
    localNavigation(contents.getURL(), origin) && !recovery.covered();
  contents.ipc.on("change-server", (event, action) => {
    if (fromWorkspace(event)) connect(action);
  });
  contents.ipc.on("inbox-unread", (event, count) => {
    if (fromWorkspace(event)) setUnread(contents, unreadCount(count));
  });
  // A new document starts with no count until its page reports one.
  contents.on("did-navigate", () => setUnread(contents, 0));
  contents.on("render-process-gone", () => setUnread(contents, 0));
  // "Move tab to new window". The page names only the tab's page and a token the new window
  // confirms with.
  const movedPath = path => typeof path === "string" && /^\/p\/([a-z0-9]{1,64})\?moved=([a-f0-9]{32})$/.exec(path);
  contents.ipc.on("tab-window", (event, path) => {
    if (draining || updates?.restarting || setup || !fromWorkspace(event) || !tabWindowAllowed() || !movedPath(path)) return;
    const bounds = tabWindowFrame(windowFrame(win).bounds, screen.getAllDisplays().map(d => d.workArea));
    openWindow(origin, { bounds }, true, onDevice, path);
  });
  // A tab dragged off the strip (see tabDrag). The page measures in CSS pixels; zoom scales
  // them to screen points.
  contents.ipc.on("tab-drag", (event, request) => {
    if (draining || updates?.restarting || setup || !fromWorkspace(event) || !request) return;
    const zoom = contents.getZoomFactor();
    const at = { x: Math.round(request.x * zoom), y: Math.round(request.y * zoom) };
    if (!Number.isSafeInteger(at.x) || !Number.isSafeInteger(at.y)) return;
    if (request.phase === "out") {
      // A drag whose window crashed mid-way doesn't block the next one for long.
      if (tabDrag && Date.now() - tabDrag.started < 60_000) return;
      const match = movedPath(request.path);
      const grabbed = { x: Math.round(request.dx * zoom), y: Math.round(request.dy * zoom) };
      if (!match || !tabWindowAllowed() || typeof request.workspace !== "string" ||
        !Number.isSafeInteger(grabbed.x) || !Number.isSafeInteger(grabbed.y)) return;
      // From the window's frame to the cursor, which stays on the tab as the window follows.
      const frame = win.getBounds();
      const content = win.getContentBounds();
      const grab = { x: grabbed.x + content.x - frame.x, y: grabbed.y + content.y - frame.y };
      let follower = win;
      if (!request.self) {
        const { width, height } = windowFrame(win).bounds;
        openWindow(origin, { bounds: { x: at.x - grab.x, y: at.y - grab.y, width, height } }, false, onDevice, request.path);
        follower = current.win;
        current = workspaces.get(contents); // still the focused window
      }
      tabDrag = {
        source: contents, follower, torn: !request.self, grab, origin, workspace: request.workspace,
        move: { id: match[1], token: match[2] }, bars: new Map(), over: null, started: Date.now(),
      };
      // Where the other windows' strips are.
      for (const other of workspaces.keys()) if (other !== follower.webContents) other.send("tab-bar");
      return;
    }
    const drag = tabDrag;
    if (drag?.source !== contents) return;
    if (!drag.follower.isDestroyed()) drag.follower.setPosition(at.x - drag.grab.x, at.y - drag.grab.y);
    const hit = hoverTab(drag, at);
    if (request.phase !== "end") return;
    tabDrag = null;
    if (!hit) return settleTab(drag);
    hit.key.send("tab-hover", null);
    hit.key.send("tab-drop", { ...drag.move, workspace: drag.workspace, x: hit.x });
    // Should that window not take it (another workspace), the dragged window stays.
    const timer = setTimeout(() => {
      tabDrops.delete(drag.move.token);
      settleTab(drag);
    }, 1500);
    tabDrops.set(drag.move.token, { target: hit.key, drag, timer });
  });
  contents.ipc.on("tab-bar", (event, bar) => {
    if (!tabDrag || !fromWorkspace(event)) return;
    const valid = bar && ["left", "top", "right", "bottom"].every(side => Number.isFinite(bar[side]));
    tabDrag.bars.set(contents, valid ? { left: bar.left, top: bar.top, right: bar.right, bottom: bar.bottom } : undefined);
  });
  contents.ipc.on("tab-taken", (event, token) => {
    const drop = tabDrops.get(token);
    if (drop?.target !== contents || !fromWorkspace(event)) return;
    tabDrops.delete(token);
    clearTimeout(drop.timer);
    const { follower, torn } = drop.drag;
    // A window opened for the tab closes now. A window dragged along with its only tab
    // closes itself once its page lets the tab go (close-empty-window), unless it has
    // unsynced edits: then it shows again.
    if (torn) { if (!follower.isDestroyed()) follower.close(); }
    else setTimeout(() => { if (!follower.isDestroyed()) follower.setOpacity(1); }, 2000);
    win.show();
    win.focus();
  });
  // Its last tab moved to another window. Keep the editor's unsynced-changes guard.
  contents.ipc.on("close-empty-window", event => {
    if (fromWorkspace(event) && workspaces.size > 1) win.close();
  });
  contents.ipc.on("focus-window", event => {
    if (draining || updates?.restarting || !fromWorkspace(event) || win.isFocused() || !focusAllowed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  let signIn;
  function cancelSignIn() {
    if (!signIn) return;
    signIn.abort();
    signIn = undefined;
    if (!contents.isDestroyed() && localNavigation(contents.getURL(), origin)) {
      contents.send("desktop-sign-in-state", "idle");
    }
  }
  contents.on("did-start-navigation", event => { if (event.isMainFrame) cancelSignIn(); });
  contents.on("render-process-gone", cancelSignIn);
  win.once("closed", cancelSignIn);
  contents.ipc.on("cancel-sign-in", event => {
    if (fromWorkspace(event)) cancelSignIn();
  });
  contents.ipc.on("start-sign-in", async event => {
    if (signIn || setup || !fromWorkspace(event) || !win.isFocused()) return;
    const attempt = signIn = new AbortController();
    contents.send("desktop-sign-in-state", "waiting");
    const status = await desktopSignIn({
      origin, signal: attempt.signal,
      open: url => shell.openExternal(url),
      request: (url, options) => ses.fetch(url, options),
      finishing: () => contents.send("desktop-sign-in-state", "finishing"),
    }).catch(() => "failed");
    if (attempt !== signIn) return;
    signIn = undefined;
    if (win.isDestroyed() || !fromWorkspace(event)) return;
    if (status !== "success") return contents.send("desktop-sign-in-state", status);
    recovery.reload();
    showApp();
  });
  const sendUpdateState = () => {
    if (localNavigation(contents.getURL(), origin)) contents.send("desktop-update-state", updates?.state ?? "disabled");
  };
  contents.on("dom-ready", sendUpdateState);
  contents.ipc.on("check-desktop-update", event => {
    if (fromWorkspace(event) && win.isFocused()) void updates?.refresh(true);
  });
  contents.ipc.on("install-desktop-update", async event => {
    if (!updates || setup || !fromWorkspace(event) || !win.isFocused()) return;
    await updates.restart(async () => {
      const layout = snapshot(workspaces.values(), workspaces.get(contents));
      for (const workspace of [...workspaces.values()]) {
        if (!workspace.win.isDestroyed() && !await workspace.closeWorkspace()) return false;
      }
      if (workspaces.size || (local && await local.stop() === false)) return false;
      // The installer closes the windows before Electron emits before-quit.
      saveWindows(layoutFile, layout);
      return true;
    });
    // Reopen the workspace if the installer failed after the window closed.
    if (!current && !updates.restarting) showApp();
  });
  // The system buttons are sized in points. Only send layout information.
  const layout = () => {
    if (!localNavigation(contents.getURL(), origin)) return;
    void contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `
      document.documentElement.toggleAttribute("data-native-fullscreen", ${win.isFullScreen()});
      document.documentElement.style.setProperty("--lit-native-zoom", "${contents.getZoomFactor()}");
    ` }]).catch(() => {}); // The old document can disappear during navigation.
  };
  contents.on("dom-ready", layout);
  win.on("enter-full-screen", layout);
  win.on("leave-full-screen", layout);
  contents.on("zoom-changed", () => setImmediate(() => { if (!win.isDestroyed()) layout(); }));
  win.on("literacy-zoom", layout);
  contents.on("will-navigate", e => {
    if (localNavigation(e.url, origin)) return;
    e.preventDefault();
    if (workspaces.has(contents)) void outside(win, e.url);
  });
  contents.on("will-redirect", e => {
    if (e.isMainFrame && !localNavigation(e.url, origin)) e.preventDefault();
  });
  contents.setWindowOpenHandler(({ url, postBody }) => {
    if (workspaces.has(contents) && !postBody) {
      if (localNavigation(url, origin) && new URL(url).pathname.startsWith("/uploads/")) {
        contents.downloadURL(url);
      } else {
        void outside(win, url);
      }
    }
    return { action: "deny" };
  });
  let onCloseAttempt;
  contents.on("will-prevent-unload", event => {
    const choice = dialog.showMessageBoxSync(win, {
      type: "warning", message: "Some edits haven’t synced yet.",
      detail: "Leaving now could lose your changes.",
      buttons: ["Stay", "Leave Anyway"], defaultId: 0, cancelId: 0,
    });
    if (choice === 1) event.preventDefault(); // Electron uses preventDefault to allow leaving.
    else {
      onCloseAttempt?.(false);
      onCloseAttempt = undefined;
    }
  });
  win.on("closed", () => {
    const admitted = workspaces.delete(contents);
    setUnread(contents, 0);
    if (admitted && onDevice && !workspaces.size) void local.stop();
    if (current?.win === win) current = workspaces.values().next().value;
    onCloseAttempt?.(true);
  });
  return {
    id, win, origin, onDevice, recovery, sendUpdateState, cancelSignIn,
    find() { if (!recovery.covered()) contents.send("find:open"); },
    closeWorkspace() {
      return new Promise(resolve => {
        onCloseAttempt = resolve;
        win.close(); // Keep the editor's unsynced-changes guard.
      });
    },
  };
}

function zoom(delta) {
  if (!current || setup?.isFocused() || current.recovery.covered()) return;
  const page = current.win.webContents;
  page.setZoomLevel(delta ? Math.max(-3, Math.min(5, page.getZoomLevel() + delta)) : 0);
  current.win.emit("literacy-zoom");
}

// Native undo only sees Chromium text fields. Give the workspace first
// chance to handle the Edit menu, including when no text field has focus.
function historyItem(action, label, accelerator) {
  return {
    label, accelerator,
    async click() {
      const page = webContents.getFocusedWebContents();
      if (!page) return;
      if (page === current?.win.webContents && !current.recovery.covered()) {
        try {
          const unhandled = await page.executeJavaScriptInIsolatedWorld(1001, [{
            code: `document.dispatchEvent(new Event("literacy:${action}", {cancelable: true}))`,
          }]);
          if (!unhandled || page !== webContents.getFocusedWebContents()) return;
        } catch {
          return; // The window closed or navigated.
        }
      }
      page[action]();
    },
  };
}

function checkForUpdates() {
  if (!current || setup || current.recovery.covered() || !localNavigation(current.win.webContents.getURL(), current.origin)) {
    void dialog.showMessageBox({ message: "Open a workspace to check for updates." });
    return;
  }
  showApp();
  // Publish the native state before About checks the server. Only the workspace
  // can tell whether both are current, or a single restart will pick up both.
  void updates.refresh(true);
  current.win.webContents.send("check-updates");
}

// macOS won't replace an app that has no publisher signature. Link to the
// installer for the version in the release manifest instead.
let offering = false;
async function offerUpdate(version) {
  if (offering) return;
  offering = true;
  try {
    const { response } = await dialog.showMessageBox({
      message: "Literacy " + version + " is available",
      detail: "Download it, quit Literacy and replace the app in Applications. Your notes and settings stay in place.",
      buttons: ["Download", "Later"], defaultId: 1, cancelId: 1,
    });
    if (response === 0) await shell.openExternal(releaseURL(version, releaseAssets(process.platform, process.arch).installer));
  } catch {
    dialog.showErrorBox("Couldn’t open link", "Check your default browser.");
  } finally {
    offering = false;
  }
}

// Leave tab, editor and database shortcuts (including Cmd+W and Cmd+R) to Literacy.
function applicationMenu() {
  const item = role => ({ role });
  const divider = { type: "separator" };
  return Menu.buildFromTemplate([
    { label: "Literacy", submenu: [
      item("about"),
      ...(updates ? [{ label: "Check for Updates…", click: checkForUpdates }] : []),
      divider, { label: local ? "Local or Server…" : "Change Server…", click: () => connect("choose") },
      ...(local ? [{ label: "Local Backups…", click: manageBackups }] : []),
      ...(mac ? [divider, item("hide"), item("hideOthers"), item("unhide")] : []),
      divider, item("quit"),
    ] },
    { label: "File", submenu: [
      { label: "New Window", accelerator: "CmdOrCtrl+Shift+N", click: () => newWindow() },
      // Cmd+W closes a tab and never the window.
      { label: "Close Window", accelerator: "CmdOrCtrl+Shift+W", click: (_item, win) => win?.close() },
    ] },
    { label: "Edit", submenu: [
      historyItem("undo", "Undo", "CmdOrCtrl+Z"),
      historyItem("redo", "Redo", "CmdOrCtrl+Shift+Z"),
      divider, item("cut"), item("copy"), item("paste"),
      item("pasteAndMatchStyle"), item("selectAll"), divider,
      { label: "Find on Page…", accelerator: "CmdOrCtrl+F", click: () => { if (!setup?.isFocused()) current?.find(); } },
    ] },
    { label: "View", submenu: [
      { label: "Reload", click: () => { if (!setup?.isFocused()) current?.recovery.reload(); } },
      divider,
      { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: () => zoom(0) },
      { label: "Zoom In", accelerator: "CmdOrCtrl+=", click: () => zoom(1) },
      { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: () => zoom(-1) },
      divider, item("togglefullscreen"),
    ] },
    ...(mac ? [{ label: "Window", submenu: [item("minimize"), item("zoom"), divider, item("front")] }] : []),
  ]);
}

function restoreWindows(origin, onDevice = false) {
  const frames = readWindows(layoutFile, origin, screen.getAllDisplays().map(d => d.workArea));
  if (!frames.length) return openWindow(origin, {}, true, onDevice);
  for (const frame of frames) openWindow(origin, frame, frame === frames.at(-1), onDevice);
}

if (process.platform === "linux" && noSandbox) {
  // Some AppImage launchers try disabling sandboxing on unsupported kernels.
  dialog.showErrorBox("Literacy needs a sandbox", "Enable unprivileged user namespaces, or open your server in a browser.");
  app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (process.platform === "win32") app.setAppUserModelId("so.literacy.desktop");
  // Capture before the first close, but only persist after all unsynced-edit
  // prompts have allowed the quit. Individual window closes are not quits.
  let quitting;
  app.on("before-quit", event => {
    if (draining || (updates?.restarting && (workspaces.size || local?.active))) return event.preventDefault();
    quitting = snapshot(workspaces.values(), current);
  });
  app.on("will-quit", event => {
    if (draining) return event.preventDefault();
    if (quitting && !updates?.restarting) saveWindows(layoutFile, quitting);
    // Auto-install runs at process exit. Wait for the last edits, backup
    // and database stop, even on a repeated quit or a canceled startup.
    if (local?.active) {
      event.preventDefault();
      draining = true;
      void local.stop().then(clean => app.exit(clean ? 0 : 1));
    }
  });
  app.on("window-all-closed", () => {
    if (!mac && !setup && !current && !updates?.restarting) app.quit();
  });
  app.on("second-instance", () => { if (app.isReady()) showApp(); });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(applicationMenu());
    const origin = savedServer();
    if (origin && origin !== "on-device") restoreWindows(origin);
    else showApp();
    app.on("activate", showApp);
    if (app.isPackaged && pkg.literacyUpdates && (process.platform !== "linux" || process.env.APPIMAGE)) {
      configureUpdates(pkg.literacyManualUpdates && offerUpdate).then(updater => {
        const broadcast = () => {
          for (const workspace of workspaces.values()) workspace.sendUpdateState();
        };
        updates = scheduleUpdates(updater, broadcast);
        broadcast();
        app.once("will-quit", updates.stop);
        Menu.setApplicationMenu(applicationMenu());
      }).catch(() => console.warn("Desktop updates unavailable."));
    }
  });
}
