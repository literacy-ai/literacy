import { useSyncExternalStore } from "react";
import { onDevice, queryClient } from "./api";
import { hasPendingSaves, onPendingSaves } from "./pendingSaves";
import { isDesktopWindow } from "./shortcuts";

const valid = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{16}$/.test(id);
const build = document.querySelector<HTMLMetaElement>('meta[name="literacy-version"]')?.content;
// The local UI and its backend ship in the desktop installer. There is no
// separate web release to discover, even after reconnecting the event socket.
const webVersion = !onDevice && valid(build) ? build : undefined;

type WebUpdate = { available: boolean; status: "idle" | "checking" | "current" | "error" };
let web: WebUpdate = { available: false, status: "idle" };
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
function notify() {
  listeners.forEach(fn => fn());
}
function publish(next: WebUpdate) {
  web = next;
  notify();
}

let lastCheck = 0;
let pending: Promise<WebUpdate> | undefined;
export const serverBuildKey = ["server-build"] as const;

// The version in the loaded HTML is authoritative for this window. Comparing
// against the last poll instead would miss a deployment while a tab was asleep.
export function checkWebUpdate(): Promise<WebUpdate> {
  if (!webVersion) return Promise.resolve(web);
  if (pending) return pending;
  // Only an open About panel subscribes. A backend-only rollout
  // changes this revision without changing the web fingerprint or reload badge.
  void queryClient.invalidateQueries({ queryKey: serverBuildKey });
  lastCheck = Date.now();
  publish({ ...web, status: "checking" });
  pending = fetch("/version.json", {
    cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10000),
  }).then(async response => {
    if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) throw new Error();
    const { version } = await response.json();
    if (!valid(version)) throw new Error();
    const available = version !== webVersion;
    publish({ available, status: available ? "idle" : "current" });
  }).catch(() => {
    // A deployment or a missing connection can temporarily interrupt a check.
    // Keep a known update visible, but never reload on an unconfirmed result.
    publish({ ...web, status: "error" });
  }).then(() => web).finally(() => { pending = undefined; });
  return pending;
}

// The installed client owns the feed, verification and installation. A manual
// check must get a fresh reply, even when the previous result was "current".
let acknowledgment: "checking" | "error" | undefined;
let deadline: number | undefined;
const nativeState = () => isDesktopWindow() ? document.documentElement.dataset.desktopUpdate ?? "disabled" : null;

export function checkForUpdates() {
  const native = nativeState();
  if (!native || native === "disabled") return void checkWebUpdate();
  if (acknowledgment === "checking") return;
  acknowledgment = "checking";
  deadline = window.setTimeout(() => {
    acknowledgment = "error";
    notify();
  }, 10_000);
  // The preload accepts only trusted clicks on enabled buttons at window
  // bubble time. Wait until that click has finished before updating React.
  window.setTimeout(() => {
    void checkWebUpdate();
    notify();
  }, 0);
}

// Windows on one server share an origin and session, but each has its own
// loaded version, workspace, tabs and pending writes. Never broadcast page data.
let windows: BroadcastChannel | undefined;
export function reloadAllWindows() {
  windows?.postMessage("reload");
  location.reload();
}

function listenForReloads() {
  if (!webVersion || typeof BroadcastChannel === "undefined") return;
  const channel = windows = new BroadcastChannel("literacy:updates");
  let waiting: (() => void) | undefined;
  let timeout: number | undefined;
  function cancel() {
    clearTimeout(timeout);
    waiting?.();
    waiting = undefined;
  }
  async function apply() {
    const result = await checkWebUpdate();
    if (windows !== channel || result.status === "error" || updateState() !== "reload") return;
    if (!hasPendingSaves()) {
      cancel();
      location.reload(); // Never echo the request back to the other windows.
    } else if (!waiting) {
      waiting = onPendingSaves(() => {
        if (hasPendingSaves()) return;
        cancel();
        void apply(); // Confirm the server is still reachable after the save.
      });
      // Leave the badge available instead of surprising someone much later.
      timeout = window.setTimeout(cancel, 30_000);
    }
  }
  channel.onmessage = e => { if (e.data === "reload") void apply(); };
  return () => {
    cancel();
    channel.close();
    windows = undefined;
  };
}

export function watchUpdates() {
  const stopReloads = listenForReloads();
  const refresh = () => { void checkWebUpdate(); };
  const check = () => {
    if (!document.hidden && Date.now() - lastCheck >= 30_000) refresh();
  };
  const interval = webVersion && window.setInterval(check, 5 * 60_000);
  if (webVersion) {
    window.addEventListener("focus", check);
    window.addEventListener("online", refresh);
    window.addEventListener("vite:preloadError", refresh);
    document.addEventListener("visibilitychange", check);
  }
  let observer: MutationObserver | undefined;
  if (isDesktopWindow()) {
    observer = new MutationObserver(records => {
      if (records.some(r => r.attributeName === "data-desktop-update")) {
        clearTimeout(deadline);
        acknowledgment = undefined;
      }
      notify();
    });
    observer.observe(document.documentElement, {
      attributes: true, attributeFilter: ["data-desktop-update", "data-desktop-version"],
    });
    // The desktop menu has already started the installed client check.
    if (webVersion) window.addEventListener("literacy:check-updates", refresh);
  }
  return () => {
    stopReloads?.();
    clearInterval(interval);
    clearTimeout(deadline);
    acknowledgment = undefined;
    observer?.disconnect();
    window.removeEventListener("literacy:check-updates", refresh);
    window.removeEventListener("focus", check);
    window.removeEventListener("online", refresh);
    window.removeEventListener("vite:preloadError", refresh);
    document.removeEventListener("visibilitychange", check);
  };
}

// One decision for About, the badge and the final check before a reload.
// A restart also loads the latest web app. Never interrupt a download to reload.
type UpdateState = "idle" | "current" | "checking" | "downloading" | "reload" | "restart"
  | "error" | "disabled" | "development";

export function updateState(): UpdateState {
  const native = nativeState();
  if (native === "ready") return "restart";
  if (native === "downloading") return "downloading";
  if (native === "checking" || acknowledgment === "checking" || web.status === "checking") return "checking";
  if (web.available) return "reload";
  // An error or an unknown native state must not imply that both checks succeeded.
  if ((native && !["current", "idle", "disabled"].includes(native)) ||
      acknowledgment === "error" || web.status === "error") return "error";
  if (!webVersion && !onDevice && (!native || native === "disabled")) return "development";
  if (native === "disabled") return "disabled";
  if ((!webVersion || web.status === "current") && (!native || native === "current")) return "current";
  return "idle";
}

const desktopVersion = () => isDesktopWindow() ? document.documentElement.dataset.desktopVersion : undefined;
const serverStatus = () => web.status;

export function useUpdates() {
  const state = useSyncExternalStore(subscribe, updateState);
  const version = useSyncExternalStore(subscribe, desktopVersion);
  // A build that cannot update itself still checks the server: what that check found.
  const server = useSyncExternalStore(subscribe, serverStatus);
  return { state, version, server, desktop: isDesktopWindow() };
}
