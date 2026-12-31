// The server page gets no IPC API. Send only fixed actions from real clicks.
const { ipcRenderer } = require("electron");
if (process.isMainFrame) {
  // The web app can resume tabs before its first render after a native update.
  const windowId = process.argv.find(arg => arg.startsWith("--literacy-window="))?.split("=")[1];
  const version = process.argv.find(arg => arg.startsWith("--literacy-desktop-version="))?.split("=")[1];
  const commit = process.argv.find(arg => arg.startsWith("--literacy-desktop-commit="))?.split("=")[1];
  function publishCapabilities() {
    if (!document.documentElement) return false;
    document.documentElement.setAttribute("data-desktop-new-window", "");
    document.documentElement.setAttribute("data-desktop-close-window", "");
    document.documentElement.setAttribute("data-desktop-tab-windows", "");
    if (process.argv.includes("--literacy-local-workspaces")) document.documentElement.setAttribute("data-local-workspaces", "");
    if (process.argv.includes("--literacy-on-device")) document.documentElement.setAttribute("data-on-device", "");
    if (windowId) document.documentElement.dataset.desktopWindow = windowId;
    if (version) document.documentElement.setAttribute("data-desktop-version", version);
    if (/^[a-f0-9]{40}$/.test(commit)) document.documentElement.setAttribute("data-desktop-commit", commit);
    document.documentElement.setAttribute("data-desktop-sign-in", "idle");
    watchUnread();
    return true;
  }
  // Pass only a plain count, and only when it changes.
  let unread = 0;
  function reportUnread() {
    const value = document.documentElement.getAttribute("data-inbox-unread");
    const count = /^\d+$/.test(value ?? "") ? Math.min(Number(value), 9999) : 0;
    if (count === unread) return;
    unread = count;
    ipcRenderer.send("inbox-unread", count);
  }
  function watchUnread() {
    new MutationObserver(reportUnread).observe(document.documentElement, {
      attributes: true, attributeFilter: ["data-inbox-unread"],
    });
    reportUnread();
  }
  if (!publishCapabilities()) {
    const observer = new MutationObserver(() => { if (publishCapabilities()) observer.disconnect(); });
    observer.observe(document, { childList: true });
  }
  // Electron ignores window.focus() from a notification click. Main limits
  // how often this can raise the window.
  window.addEventListener("literacy:focus-window", () => ipcRenderer.send("focus-window"));
  // "Move tab to new window", and tabs dragged off the strip (PageTabs). Only right after a
  // real click, key press or mouse action, and only for a page of this server.
  let gesture = 0;
  for (const type of ["click", "keydown", "pointerdown", "pointermove", "pointerup"]) {
    window.addEventListener(type, event => { if (event.isTrusted) gesture = Date.now(); }, true);
  }
  const movedPath = path => typeof path === "string" && /^\/p\/[a-z0-9]{1,64}\?moved=[a-f0-9]{32}$/.test(path);
  const request = event => {
    if (Date.now() - gesture > 2000 || typeof event.detail !== "string") return null;
    try { return JSON.parse(event.detail) ?? null; } catch { return null; }
  };
  window.addEventListener("literacy:tab-window", event => {
    const path = request(event)?.path;
    if (!movedPath(path)) return;
    gesture = 0;
    ipcRenderer.send("tab-window", path);
  });
  const finite = (...values) => values.every(Number.isFinite);
  window.addEventListener("literacy:tab-drag", event => {
    const { phase, path, workspace, self, x, y, dx, dy } = request(event) ?? {};
    if (!finite(x, y)) return;
    if (phase === "out" && movedPath(path) && typeof workspace === "string" && /^[\w-]{1,64}$/.test(workspace) && finite(dx, dy)) {
      ipcRenderer.send("tab-drag", { phase, path, workspace, self: self === true, x, y, dx, dy });
    } else if (phase === "move" || phase === "end") ipcRenderer.send("tab-drag", { phase, x, y });
  });
  // While a tab is dragged in another window: where this window's strip is, and the tab over it.
  ipcRenderer.on("tab-bar", () => {
    const r = document.querySelector(".lit-tabs-bar")?.getBoundingClientRect();
    ipcRenderer.send("tab-bar", r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null);
  });
  const tell = name => (_event, detail) => {
    window.dispatchEvent(new CustomEvent(name, { detail: detail ? JSON.stringify(detail) : "" }));
  };
  ipcRenderer.on("tab-hover", tell("literacy:tab-hover"));
  ipcRenderer.on("tab-drop", tell("literacy:tab-drop"));
  // This window took a dropped tab: the window it came from can close.
  window.addEventListener("literacy:tab-taken", event => {
    if (typeof event.detail === "string" && /^[a-f0-9]{32}$/.test(event.detail)) ipcRenderer.send("tab-taken", event.detail);
  });
  // The last tab moved to another window. Main closes this window only if another remains.
  window.addEventListener("literacy:close-window", () => ipcRenderer.send("close-empty-window"));
  ipcRenderer.on("desktop-sign-in-state", (_event, state) => {
    document.documentElement?.setAttribute("data-desktop-sign-in", state);
  });
  ipcRenderer.on("desktop-update-state", (_event, state) => {
    document.documentElement?.setAttribute("data-desktop-update", state);
  });
  ipcRenderer.on("find:open", () => document.dispatchEvent(new Event("literacy:find-page")));
  ipcRenderer.on("check-updates", () => window.dispatchEvent(new Event("literacy:check-updates")));
  window.addEventListener("DOMContentLoaded", () => {
    document.documentElement.setAttribute("data-change-server", "");
  });
  document.addEventListener("click", event => {
    const button = event.target.closest?.("button[data-change-server]");
    if (event.isTrusted && button && !button.disabled) {
      ipcRenderer.send("change-server", button.dataset.changeServer);
    }
  }, true);
  // Bubble after the web app has checked for pending saves.
  window.addEventListener("click", event => {
    if (!event.isTrusted || event.defaultPrevented) return;
    const button = event.target.closest?.("button:enabled");
    if (button?.hasAttribute("data-check-desktop-update")) ipcRenderer.send("check-desktop-update");
    else if (button?.hasAttribute("data-install-desktop-update")) ipcRenderer.send("install-desktop-update");
    else if (button?.hasAttribute("data-start-sign-in")) ipcRenderer.send("start-sign-in");
    else if (button?.hasAttribute("data-cancel-sign-in")) ipcRenderer.send("cancel-sign-in");
  });
}
