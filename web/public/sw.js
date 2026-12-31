// Literacy's service worker: shows push notifications and opens what a clicked one is about.
// It caches nothing and never handles page requests (no fetch handler).
// The message format is PushMessage in shared/types.ts; the server sends it from server/features/push.ts.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let msg = null;
  try {
    msg = event.data ? event.data.json() : null;
  } catch {}
  // Browsers expect a notification for every push, so an unreadable one still shows something.
  const title = (msg && msg.title) || "Literacy";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: (msg && msg.body) || "",
      tag: (msg && msg.tag) || undefined,
      renotify: !!(msg && msg.tag),
      icon: "/icon-192.png",
      dir: "auto",
      data: (msg && msg.open) || null,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const open = event.notification.data;
  event.waitUntil(
    (async () => {
      // An open Literacy window shows it (no reload); otherwise a new one opens at the page.
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const win = windows.find((w) => w.focused) || windows.find((w) => w.visibilityState === "visible") || windows[0];
      if (win) {
        try {
          await win.focus();
        } catch {}
        if (open) win.postMessage({ type: "literacy:push-open", open });
        return;
      }
      let url = "/";
      if (open && open.pageId) {
        const q = new URLSearchParams({ push: open.id });
        if (open.blockId) q.set("push-block", open.blockId);
        if (open.threadId) q.set("push-thread", open.threadId);
        url = `/p/${encodeURIComponent(open.pageId)}?${q}`;
      }
      await self.clients.openWindow(url);
    })(),
  );
});

// The browser replaced the subscription (keys rotated or expired): tell the server about the new one.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const options = event.oldSubscription && event.oldSubscription.options;
      const sub = event.newSubscription || (options ? await self.registration.pushManager.subscribe(options) : null);
      if (!sub) return;
      await fetch("/api/push/subscription", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sub),
      });
    })().catch(() => {}),
  );
});
