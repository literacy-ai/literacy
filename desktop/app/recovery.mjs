import { WebContentsView } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isLoopback, localNavigation } from "./policy.mjs";

const file = join(import.meta.dirname, "offline.html");
const loadTimeout = 12000;

// During a switch the splash screen can still turn into a connection error.
// Wait for the workspace or an interactive sign-in form in the hidden window.
function waitForWorkspace() {
  return new Promise(resolve => {
    const observer = new MutationObserver(check);
    function check() {
      const root = document.getElementById("root");
      const failed = root?.querySelector(".lit-login [role=alert]");
      const opened = root?.querySelector(".lit-app, .lit-ws-none, .lit-login-dev, button[data-start-sign-in], button[data-demo-login]");
      if (!opened && root && !failed) return;
      observer.disconnect();
      resolve(!!opened && !failed);
    }
    observer.observe(document, { childList: true, subtree: true });
    check();
  });
}

// Cover a main-document navigation before Chromium can paint a network error.
// Edits, background requests, embedded sites and in-app routes stay in the web app.
export function installRecovery(win, origin, changeServer, canWorkLocally, restart, path = "/") {
  const onDevice = !!restart;
  let resumeEditor = false;
  const page = win.webContents;
  let target = origin + path;
  let view;
  let mounted = false;
  let timer;
  let state;
  let attempt = 0;
  let checking;
  let initialShow;

  // A timeout can leave the main page without a first paint. Show the
  // error using the same foreground policy as a normal first paint.
  function reveal() {
    const show = initialShow;
    initialShow = undefined;
    show?.();
  }

  function resize() {
    const [width, height] = win.getContentSize();
    view?.setBounds({ x: 0, y: 0, width, height });
  }

  function dismiss() {
    clearTimeout(timer);
    const old = view;
    view = undefined;
    mounted = false;
    if (!old) return;
    if (!win.isDestroyed()) win.contentView.removeChildView(old);
    if (!old.webContents.isDestroyed()) old.webContents.close();
  }

  function update() {
    if (!view || !mounted) return;
    const ui = view.webContents;
    ui.send("connection-state", state, origin, isLoopback(origin), canWorkLocally, onDevice);
    if (state !== "loading") {
      reveal();
      if (win.isFocused()) ui.focus();
    }
  }

  function cover() {
    if (view) return;
    view = new WebContentsView({ webPreferences: {
      partition: "literacy-recovery", sandbox: true, nodeIntegration: false,
      contextIsolation: true, preload: join(import.meta.dirname, "offline.cjs"),
    } });
    const ui = view.webContents;
    ui.setWindowOpenHandler(() => ({ action: "deny" }));
    ui.on("will-frame-navigate", e => e.preventDefault());
    ui.ipc.on("reconnect", (event, action) => {
      if (view?.webContents !== ui || event.senderFrame !== ui.mainFrame ||
        ui.getURL() !== pathToFileURL(file).href) return;
      if (action === "ready") {
        mounted = true;
        return update();
      }
      if (state === "loading") return;
      if (action === "change") changeServer();
      if (action === "retry") retry();
    });
    win.contentView.addChildView(view);
    resize();
    ui.loadFile(file).catch(() => {
      // Closing a loading view cancels its navigation.
      if (view?.webContents === ui) dismiss();
    });
  }

  function fail(reason = "offline") {
    if (win.isDestroyed()) return;
    clearTimeout(timer);
    state = reason;
    if (checking) return checking(false);
    cover();
    update();
  }

  async function retry() {
    if (!restart) return load();
    state = "loading";
    update();
    try {
      await restart(origin);
      if (state === "loading" && !win.isDestroyed()) load();
    } catch { fail(); }
  }

  function begin(url) {
    resumeEditor = false;
    target = url;
    attempt++;
    state = "loading";
    if (checking) return; // The picker owns the deadline and any error during a switch.
    cover();
    update();
    clearTimeout(timer);
    timer = setTimeout(() => {
      fail();
      page.stop();
    }, loadTimeout);
  }

  function load() {
    const next = target;
    page.loadURL(next).catch(error => {
      if (error.code !== "ERR_ABORTED" && target === next && state === "loading") fail();
    });
  }

  page.on("did-start-navigation", e => {
    if (e.isMainFrame && !e.isSameDocument && localNavigation(e.url, origin)) begin(e.url);
  });
  page.on("did-navigate", (_event, _url, status) => {
    if (status >= 400) fail();
  });
  page.on("did-fail-load", (_event, code, _description, url, main) => {
    if (main && code !== -3 && state === "loading" && url === target) fail();
  });
  page.on("dom-ready", async () => {
    if (state !== "loading") return;
    const id = attempt;
    // A proxy may respond with a 200 error page, or the JS bundle may be missing.
    const ready = checking
      ? await page.executeJavaScriptInIsolatedWorld(1001, [{ code: `(${waitForWorkspace})()` }]).catch(() => false)
      : await page.executeJavaScript(`document.documentElement.hasAttribute('data-desktop') || document.documentElement.hasAttribute('data-desktop-mac') ||
          !!document.querySelector('#root > *') || location.pathname.startsWith('/auth/')`).catch(() => false);
    if (id !== attempt || state !== "loading" || win.isDestroyed()) return;
    if (!ready) return fail();
    state = "ready";
    dismiss();
    if (checking) checking(true);
    // An update reloads every window. Focusing a background WebContents
    // would bring its window to the front just because it finished last.
    else if (win.isFocused()) page.focus();
  });
  page.on("render-process-gone", () => { resumeEditor = false; fail("crashed"); });
  win.on("resize", resize);
  win.once("closed", () => {
    checking?.(false);
    dismiss();
  });
  return {
    start(show) {
      initialShow = show;
      win.once("ready-to-show", reveal);
      load();
    },
    async loadHidden() {
      const { promise, resolve } = Promise.withResolvers();
      checking = resolve;
      // The first local workspace must also create the account and starter
      // pages. Allow slow machines to finish. Cancel and load errors stay immediate.
      const deadline = setTimeout(() => resolve(false), onDevice ? 90_000 : loadTimeout);
      try {
        load();
        return await promise;
      } finally {
        checking = undefined;
        clearTimeout(deadline);
      }
    },
    covered: () => !!view,
    disconnected() {
      // The document is still alive. Let its sockets reconnect without
      // navigating away from edits the server hasn't received yet.
      resumeEditor = state === "ready";
      fail();
    },
    reconnected() {
      if (!resumeEditor) return;
      resumeEditor = false;
      state = "ready";
      dismiss();
      if (win.isFocused()) page.focus();
    },
    reload: () => view ? retry() : page.reload(),
  };
}
