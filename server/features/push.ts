// Push notifications: what lands in someone's Inbox also shows as a system notification on the
// browsers where they turned notifications on, with the Inbox's own sentence ("Maya Chen
// mentioned you in Launch plan") and the comment or text.
//
// Two ways to get there, both only while the person isn't looking at Literacy:
// - Web Push, to subscribed browsers, even with Literacy closed.
// - A "notify" event to their open Literacy windows, which show it themselves (web/src/lib/push.ts).
//   This is how the desktop apps notify, and browsers without a push service (Brave by default).
//
// - The Inbox decides who is notified (access, Settings > Notifications); this only delivers what
//   it stored. Nothing is sent while the person has Literacy in front of them (focused window).
// - Each browser's subscription belongs to the session that made it: signing out removes it.
// - Delivery is best effort and never retried. The Inbox is the record; a missed push loses nothing.
// - The server's signing keys are made on first use and kept in the database (push_keys).
import { Router } from "express";
import { q, outsideWorkspace } from "../db.ts";
import { afterCommit, outsideTransaction } from "../pg.ts";
import { sessionIdFromCookieHeader } from "../auth.ts";
import { emit, hasOpenWindow, isLookingAtApp } from "../events.ts";
import { PUBLIC_URL } from "./agent/common.ts";
import { allowedEndpoint, newPushKeys, sendPush, validKeys, type PushKeys, type PushTarget } from "../webPush.ts";
import { inboxText, type InboxItem, type InboxType } from "../../shared/inbox.ts";
import type { PushMessage } from "../../shared/types.ts";

export const pushRouter = Router();

/** Browsers per person; the oldest goes when a new one subscribes. */
const MAX_PER_USER = 20;

let keys: Promise<PushKeys> | null = null;

/** The server's VAPID key pair: made once, then always the same (subscriptions are bound to it). */
function pushKeys(): Promise<PushKeys> {
  keys ??= (async () => {
    const fresh = newPushKeys();
    await q.run("INSERT INTO push_keys (id, public_key, private_key, created_at) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO NOTHING", [
      fresh.publicKey,
      fresh.privateKey,
      Date.now(),
    ]);
    // Another server may have made them first: everyone uses the stored pair.
    const row = await q.one<{ public_key: string; private_key: string }>("SELECT public_key, private_key FROM push_keys WHERE id = 1");
    return { publicKey: row!.public_key, privateKey: row!.private_key };
  })().catch((e) => {
    keys = null;
    throw e;
  });
  return keys;
}

/** The public key browsers subscribe with. */
pushRouter.get("/push/key", async (req, res) => {
  if (req.authVia !== "session") return res.status(404).json({ error: "Push notifications are off on this server." });
  res.set("Cache-Control", "private, no-store").json({ publicKey: (await pushKeys()).publicKey });
});

/** This browser turned notifications on (or opened Literacy again): keep its subscription for this session. */
pushRouter.post("/push/subscription", async (req, res) => {
  const session = sessionIdFromCookieHeader(req.headers.cookie);
  if (req.authVia !== "session" || !session) return res.status(403).json({ error: "Turn on notifications in a signed-in browser." });
  const { endpoint, keys: k } = (req.body ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (!allowedEndpoint(endpoint) || !validKeys(k?.p256dh, k?.auth)) return res.status(400).json({ error: "This browser's notification service isn't supported." });
  const userId = req.user!.id;
  await q.run(
    `INSERT INTO push_subscriptions (endpoint, user_id, session_id, p256dh, auth, created_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
     WHERE (push_subscriptions.user_id, push_subscriptions.session_id, push_subscriptions.p256dh, push_subscriptions.auth)
       IS DISTINCT FROM (EXCLUDED.user_id, EXCLUDED.session_id, EXCLUDED.p256dh, EXCLUDED.auth)`,
    [endpoint, userId, session, k!.p256dh, k!.auth, Date.now()],
  );
  await q.run(
    `DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint NOT IN
       (SELECT endpoint FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT ${MAX_PER_USER})`,
    [userId],
  );
  res.json({ ok: true });
});

/** This browser turned notifications off. */
pushRouter.delete("/push/subscription", async (req, res) => {
  const endpoint = (req.body ?? {}).endpoint;
  if (typeof endpoint === "string") await q.run("DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2", [endpoint, req.user!.id]);
  res.json({ ok: true });
});

/** Whether this browser is subscribed for this person (Settings shows it). */
pushRouter.post("/push/status", async (req, res) => {
  const endpoint = (req.body ?? {}).endpoint;
  const on = typeof endpoint === "string" && !!(await q.value("SELECT 1 FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2", [endpoint, req.user!.id]));
  res.json({ subscribed: on });
});

/** A notification was clicked: it is read, in whichever workspace it is. */
pushRouter.post("/push/opened", async (req, res) => {
  const id = (req.body ?? {}).id;
  if (typeof id !== "string" || id.length > 64) return res.status(400).json({ error: "Missing notification." });
  const changed = await q.run("UPDATE notifications SET read_at = $1 WHERE id = $2 AND user_id = $3 AND read_at IS NULL", [Date.now(), id, req.user!.id]);
  if (changed) emit({ type: "inbox", userId: req.user!.id });
  res.json({ ok: true });
});

/** Settings > Notifications > Send a test notification: to every browser of this person. */
pushRouter.post("/push/test", async (req, res) => {
  const subs = await q.all<PushTarget>("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1", [req.user!.id]);
  if (!subs.length) return res.status(409).json({ error: "Turn on notifications in this browser first." });
  const message: PushMessage = { title: "Notifications are on", body: "This is how Literacy lets you know about mentions, replies and invites.", tag: "test" };
  const results = await deliver(subs, message);
  res.json({ sent: results.filter((r) => r === "sent").length, browsers: subs.length });
});

export type StoredNotification = {
  id: string;
  userId: string;
  actorId: string | null;
  type: InboxType;
  pageId: string;
  blockId: string | null;
  threadId: string | null;
  snippet: string;
  meta: InboxItem["meta"];
};

/** New Inbox notifications (just stored): push them once the transaction that stored them commits. */
export function pushNotifications(list: StoredNotification[]) {
  if (!list.length) return;
  afterCommit(() => {
    void outsideWorkspace(() => outsideTransaction(() => pushNow(list))).catch((e) => console.error("[push] failed", e));
  });
}

async function pushNow(list: StoredNotification[]) {
  // Only people not looking at Literacy right now, with a subscription or an open window.
  const away = [...new Set(list.map((n) => n.userId))].filter((u) => !isLookingAtApp(u));
  if (!away.length) return;
  const subs = await q.all<PushTarget & { user_id: string }>(
    "SELECT endpoint, user_id, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1::text[])",
    [away],
  );
  const byUser = new Map<string, PushTarget[]>();
  for (const s of subs) byUser.set(s.user_id, [...(byUser.get(s.user_id) ?? []), s]);
  const windows = new Set(away.filter(hasOpenWindow));
  const wanted = list.filter((n) => byUser.has(n.userId) || windows.has(n.userId));
  if (!wanted.length) return;
  const [pages, actors] = await Promise.all([
    q.all<{ id: string; title: string }>("SELECT id, title FROM pages WHERE id = ANY($1::text[])", [[...new Set(wanted.map((n) => n.pageId))]]),
    q.all<{ id: string; name: string }>("SELECT id, name FROM users WHERE id = ANY($1::text[])", [[...new Set(wanted.flatMap((n) => (n.actorId ? [n.actorId] : [])))]]),
  ]);
  const title = new Map(pages.map((p) => [p.id, p.title]));
  const name = new Map(actors.map((a) => [a.id, a.name]));
  await Promise.all(
    wanted.map((n) => {
      const message: PushMessage = {
        title: sentence(n, n.actorId ? name.get(n.actorId) : undefined, title.get(n.pageId) ?? ""),
        body: n.snippet.length > 200 ? `${n.snippet.slice(0, 199).trimEnd()}…` : n.snippet,
        // One notification per page on screen: a newer one replaces it.
        tag: `page:${n.pageId}`,
        open: { id: n.id, pageId: n.pageId, blockId: n.blockId, threadId: n.threadId },
      };
      // Windows of a subscribed browser leave it to the push (lib/push.ts), so it shows once.
      if (windows.has(n.userId)) emit({ type: "notify", userId: n.userId, message });
      const to = byUser.get(n.userId);
      return to ? deliver(to, message) : undefined;
    }),
  );
}

/** The Inbox's sentence: "Maya Chen mentioned you in Launch plan". */
function sentence(n: StoredNotification, actor: string | undefined, page: string) {
  type Item = Parameters<typeof inboxText>[0];
  return inboxText({ type: n.type, meta: n.meta, actor: actor ? ({ name: actor } as Item["actor"]) : null, page: { title: page } as Item["page"] });
}

/** Send to each browser; forget the ones whose subscription is gone. */
async function deliver(subs: PushTarget[], message: PushMessage) {
  const k = await pushKeys();
  const results = await Promise.all(subs.map((s) => sendPush(s, message, k, PUBLIC_URL)));
  const gone = subs.filter((_, i) => results[i] === "gone").map((s) => s.endpoint);
  if (gone.length) await q.run("DELETE FROM push_subscriptions WHERE endpoint = ANY($1::text[])", [gone]);
  return results;
}
