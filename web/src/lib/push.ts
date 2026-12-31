// System notifications for what lands in the Inbox: turning them on and off, keeping the server's
// copy of the push subscription current, and opening what a clicked notification is about.
//
// Two ways they arrive (server/features/push.ts):
// - Web Push: the service worker (public/sw.js) shows them, even with Literacy closed.
// - "live": an open Literacy window shows them itself, from a "notify" event (lib/events.ts). The
//   desktop apps work this way (Electron has no push service), and so do browsers whose push
//   service is off (Brave, unless "Use Google services for push messaging" is on).
//
// Each browser is turned on per person: if someone else signs in here, notifications stay off
// until they turn them on themselves. The desktop apps are on unless turned off.
import { useEffect, useSyncExternalStore } from "react";
import { api, keys, onDevice, queryClient, type Bootstrap } from "./api";
import { isDesktopWindow } from "./shortcuts";
import { isMobileApp } from "./mobileApp";
import { currentPageId, openPage } from "./router";
import { focusInPage } from "../features/inbox/focus";
import { useUnreadCount } from "../features/inbox/data";
import { useWorkspaces } from "../features/workspaces/common";
import type { PushMessage } from "../../../shared/types";

/**
 * - unsupported: this browser (or the phone app, or on-device mode) can't show notifications.
 * - install: iPhone or iPad in a browser tab: Literacy must be added to the Home Screen first.
 * - blocked: the person (or the browser) said no; only the browser's site settings can undo it.
 * - off: for the signed-in person, in this browser or app.
 * - on: Web Push, even with Literacy closed.
 * - live: shown by open Literacy windows only (the desktop apps, browsers without push).
 */
export type PushState = "unsupported" | "install" | "blocked" | "off" | "on" | "live";

const isIos = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
const standalone = () => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

const desktop = isDesktopWindow();

function canNotify() {
  return !onDevice && !isMobileApp() && isSecureContext && "Notification" in window;
}

function canPush() {
  return canNotify() && !desktop && "serviceWorker" in navigator && "PushManager" in window;
}

/**
 * Per person: "1" turned on with Web Push, "live" turned on but this browser's push service
 * failed, "0" turned off in a desktop app (on by default there). Nothing: off in a browser.
 */
const flagKey = (userId: string) => `lit:push-on:${userId}`;
const flag = () => (user ? localStorage.getItem(flagKey(user)) : null);
function setFlag(value: string | null) {
  if (!user) return;
  if (value === null) localStorage.removeItem(flagKey(user));
  else localStorage.setItem(flagKey(user), value);
}

let user: string | null = null;
let state: PushState = "unsupported";
const listeners = new Set<() => void>();

function set(next: PushState) {
  if (next === state) return;
  state = next;
  for (const l of listeners) l();
}

function base(): PushState {
  if (onDevice || isMobileApp()) return "unsupported";
  if (!canNotify()) return !desktop && isIos() && !standalone() ? "install" : "unsupported";
  return Notification.permission === "denied" ? "blocked" : "off";
}

async function worker(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return navigator.serviceWorker.ready;
}

/** The browser's current state for the signed-in person. */
async function refresh() {
  const b = base();
  if (b !== "off" || !user) return set(b);
  const f = flag();
  const granted = Notification.permission === "granted";
  if (desktop) return set(granted && f !== "0" ? "live" : "off");
  if (granted && f === "live") return set("live");
  const sub = granted && f === "1" && canPush() ? await (await worker()).pushManager.getSubscription() : null;
  set(sub ? "on" : "off");
}

function keyBytes(key: string) {
  const s = atob(key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (key.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

/** Subscribe this browser with the server's key (again, if it changed) and tell the server. */
async function subscribe() {
  const reg = await worker();
  const { publicKey } = await api<{ publicKey: string }>("push/key");
  let sub = await reg.pushManager.getSubscription();
  const current = sub?.options.applicationServerKey;
  if (sub && current && btoa(String.fromCharCode(...new Uint8Array(current))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== publicKey) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await api("push/subscription", { body: sub.toJSON() });
}

/**
 * Turn notifications on (from a click: the browser asks for permission only then).
 * Returns the new state; "blocked" when the person said no.
 */
export async function enablePush(): Promise<PushState> {
  if (!user || base() !== "off") return state;
  // Ask first, while the click still counts as the person's own action.
  const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") {
    await refresh();
    return state;
  }
  if (desktop) setFlag(null);
  else {
    // Without a push service (Brave by default), open windows still show them.
    const pushed = canPush() && (await subscribe().then(() => true, () => false));
    setFlag(pushed ? "1" : "live");
  }
  await refresh();
  return state;
}

/** Brave turns its push service off by default; the person can turn it on in Brave's settings. */
export const isBrave = () => !!(navigator as { brave?: unknown }).brave;

export async function disablePush() {
  if (!user) return;
  setFlag(desktop ? "0" : null);
  if (canPush()) {
    const sub = await (await worker()).pushManager.getSubscription();
    if (sub) {
      await api("push/subscription", { method: "DELETE", body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
  }
  await refresh();
}

/** Settings' test: through Web Push, or shown right here when this window shows them itself. Says what happened. */
export async function sendTestNotification(): Promise<string> {
  const message: PushMessage = { title: "Notifications are on", body: "This is how Literacy lets you know about mentions, replies and invites.", tag: "test" };
  if (state === "live") {
    await show(message);
    return "Sent a test notification";
  }
  const r = await api<{ sent: number; browsers: number }>("push/test", { method: "POST" });
  return r.sent ? `Sent to ${r.sent} ${r.sent === 1 ? "browser" : "browsers"}` : "Couldn’t reach any browser. Try turning notifications off and on.";
}

/** Show a notification from this window: through the service worker when there is one (its click opens the page). */
async function show(message: PushMessage) {
  const options = { body: message.body, tag: message.tag, icon: "/icon-192.png", dir: "auto" as const };
  const reg = !desktop && "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
  if (reg) return reg.showNotification(message.title, { ...options, data: message.open ?? null });
  const n = new Notification(message.title, options);
  n.onclick = () => {
    n.close();
    window.focus();
    // The desktop app brings its window to the front (desktop/app/workspace.cjs).
    window.dispatchEvent(new Event("literacy:focus-window"));
    if (message.open) openFromPush(message.open);
  };
}

/**
 * Something new in the Inbox while the person isn't looking (a "notify" event): show it, once,
 * when this window shows them itself. With Web Push on, the push shows it instead.
 */
export function showLiveNotification(message: PushMessage) {
  if (state !== "live" || (document.visibilityState === "visible" && document.hasFocus())) return;
  // Every open window gets the event: the first to take the lock shows it, the others see it taken.
  const name = `lit-notify:${message.open?.id ?? message.tag}`;
  if (!navigator.locks) return void show(message).catch(() => {});
  void navigator.locks
    .request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      await show(message);
      await new Promise((done) => setTimeout(done, 5000));
    })
    .catch(() => {});
}

export function usePushState(): PushState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** A clicked notification: mark it read and show the page, the block or the comment it is about. */
function openFromPush(open: NonNullable<PushMessage["open"]>) {
  void api("push/opened", { body: { id: open.id } }).catch(() => {});
  if (currentPageId(location.pathname) !== open.pageId) openPage(open.pageId);
  focusInPage(open.pageId, { blockId: open.blockId, threadId: open.threadId });
}

/**
 * Start for the signed-in person: follow the browser's state, resubscribe on every start (the
 * session may be new), and open clicked notifications. Returns a cleanup.
 */
export function startPush(userId: string): () => void {
  user = userId;
  // Opened in a new window by a clicked notification (sw.js): ?push=<id>&push-block=&push-thread=
  const params = new URLSearchParams(location.search);
  const id = params.get("push");
  const pageId = currentPageId(location.pathname);
  if (id && pageId) {
    const blockId = params.get("push-block");
    const threadId = params.get("push-thread");
    for (const k of ["push", "push-block", "push-thread"]) params.delete(k);
    const rest = params.toString();
    history.replaceState(history.state, "", location.pathname + (rest ? `?${rest}` : "") + location.hash);
    openFromPush({ id, pageId, blockId, threadId });
  }

  const onMessage = (e: MessageEvent) => {
    if (e.data?.type === "literacy:push-open" && e.data.open?.pageId) openFromPush(e.data.open);
  };
  // Permission can change in the browser's settings while Literacy is open.
  const onVisible = () => document.visibilityState === "visible" && void refresh();
  if (canPush()) navigator.serviceWorker.addEventListener("message", onMessage);
  document.addEventListener("visibilitychange", onVisible);

  void (async () => {
    await refresh();
    // Turned on before: tell the server again, so it belongs to this session.
    if (state === "on") await subscribe().catch(() => {});
    // Push failed when turned on (e.g. Brave's push service was off): try again, quietly.
    else if (state === "live" && canPush() && (await subscribe().then(() => true, () => false))) {
      setFlag("1");
      await refresh();
    }
  })().catch(() => {});

  return () => {
    if (canPush()) navigator.serviceWorker.removeEventListener("message", onMessage);
    document.removeEventListener("visibilitychange", onVisible);
    user = null;
    set("unsupported");
  };
}

/** Start push for the signed-in person (in the workspace shell). */
export function usePush(userId: string | undefined, loaded: boolean) {
  useEffect(() => (userId ? startPush(userId) : undefined), [userId]);
  // Check again once the sidebar's first load is in.
  useEffect(() => void refresh().catch(() => {}), [loaded]);
  // The desktop app shows the unread count on its icon (desktop/app/workspace.cjs reads it): every
  // workspace's, like the switcher shows them, with this one's own live count.
  const here = useUnreadCount();
  const { list, id } = useWorkspaces();
  const unread = here + list.reduce((sum, w) => sum + (w.id === id ? 0 : w.unread), 0);
  useEffect(() => {
    if (!desktop || !userId) return;
    document.documentElement.dataset.inboxUnread = String(unread);
    return () => void delete document.documentElement.dataset.inboxUnread;
  }, [unread, userId]);
}

// ---------- the prompt that asks people to turn notifications on ----------

const SNOOZE = "lit:push-prompt";
const SNOOZE_DAYS = 7;
const MAX_DISMISSALS = 3;

type Snooze = { until: number; count: number };
function readSnooze(): Snooze {
  try {
    const v = JSON.parse(localStorage.getItem(SNOOZE) ?? "null");
    if (v && typeof v.until === "number" && typeof v.count === "number") return v;
  } catch {}
  return { until: 0, count: 0 };
}

const snoozeListeners = new Set<() => void>();
let snooze = readSnooze();

/** "Not now" on the sidebar card: hidden for a week; after the third time, for good. */
export function snoozePushPrompt() {
  snooze = { until: Date.now() + SNOOZE_DAYS * 86_400_000, count: snooze.count + 1 };
  localStorage.setItem(SNOOZE, JSON.stringify(snooze));
  for (const l of snoozeListeners) l();
}

export function usePushPromptVisible(): boolean {
  const s = usePushState();
  const current = useSyncExternalStore(
    (l) => {
      snoozeListeners.add(l);
      return () => snoozeListeners.delete(l);
    },
    () => snooze,
  );
  return (s === "off" || s === "install") && current.count < MAX_DISMISSALS && Date.now() >= current.until;
}
