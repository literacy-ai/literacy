import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { EventMessage, User } from "../shared/types.ts";
import { levelsForUsers, outsideWorkspace, q } from "./db.ts";
import { afterCommit } from "./pg.ts";

// Events only flow to the client. The browser sends control frames (e.g. pong).
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
const clients = new Map<WebSocket, User>();
const alive = new WeakSet<WebSocket>();
/** The browser session each socket was opened with ("log out of all devices" keeps the caller's). */
const sessionOf = new WeakMap<WebSocket, string>();
/** Sockets whose window is in front and focused: the person is looking at Literacy (lib/events.ts sends it). */
const active = new WeakSet<WebSocket>();

/** Someone has Literacy in front of them on this server: a push notification would only repeat what they see. */
export function isLookingAtApp(userId: string): boolean {
  for (const [ws, user] of clients) if (user.id === userId && ws.readyState === ws.OPEN && active.has(ws)) return true;
  return false;
}

/** The person has a Literacy window open (in front or not) on this server. */
export function hasOpenWindow(userId: string): boolean {
  for (const [ws, user] of clients) if (user.id === userId && ws.readyState === ws.OPEN) return true;
  return false;
}

// Ping every 30 s: proxies (e.g. nginx) drop idle sockets after a few
// minutes, and a client that stopped answering is cleaned up instead of piling up.
setInterval(() => {
  for (const ws of clients.keys()) {
    if (!alive.has(ws)) {
      ws.terminate();
      clients.delete(ws);
      continue;
    }
    alive.delete(ws);
    try {
      ws.ping();
    } catch {}
  }
}, 30_000).unref();

export function handleEventsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, user: User, sessionId?: string) {
  wss.handleUpgrade(req, socket, head, (ws) => {
    clients.set(ws, user);
    if (sessionId) sessionOf.set(ws, sessionId);
    alive.add(ws);
    ws.on("pong", () => alive.add(ws));
    // The only messages browsers send: "active" or "inactive" when their window gains or loses focus.
    ws.on("message", (data) => {
      const text = String(data);
      if (text === "active") active.add(ws);
      else if (text === "inactive") active.delete(ws);
    });
    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
  });
}

function disconnectWhere(matches: (userId: string, session: string | undefined) => boolean) {
  for (const [ws, user] of clients) {
    if (!matches(user.id, sessionOf.get(ws))) continue;
    clients.delete(ws);
    try {
      ws.close(4401, "Signed out");
    } catch {
      ws.terminate();
    }
  }
}

export function disconnectSession(sessionId: string) {
  disconnectWhere((_, session) => session === sessionId);
}

/** Close every /events socket for a user, optionally keeping one device signed in. */
export function disconnectUser(userId: string, exceptSession?: string) {
  disconnectWhere((id, session) => id === userId && (!exceptSession || session !== exceptSession));
}

type Listener = (msg: EventMessage) => void | Promise<void>;
const serverListeners: Listener[] = [];

/** Server-side subscribers see every change event too (one at a time, in order). */
export function onEmit(fn: Listener) {
  serverListeners.push(fn);
}

// Events go out in the order they were emitted: one queue for server listeners (the inbox)
// and one for browsers, so slow listener work never holds up what browsers see.
let listenerQueue: Promise<void> = Promise.resolve();
let socketQueue: Promise<void> = Promise.resolve();

/**
 * Tell every connected browser that something changed (so it refetches, or patches its cache
 * for "rows"). Inside a transaction it goes out once the transaction commits (never when it
 * rolls back), so nobody refetches before the change is visible.
 */
export function emit(msg: EventMessage) {
  // Who may hear about it is decided for each person on their own, never within the
  // workspace an API token of the person who caused the change is bound to.
  afterCommit(() =>
    outsideWorkspace(() => {
      listenerQueue = listenerQueue.then(() => runListeners(msg));
      socketQueue = socketQueue.then(() => deliver(msg));
    }),
  );
}

/** Wait until every event emitted so far was handled (tests, shutdown). */
export async function eventsSettled() {
  await Promise.all([listenerQueue, socketQueue]);
}

async function runListeners(msg: EventMessage) {
  for (const l of serverListeners) {
    try {
      await l(msg);
    } catch (e) {
      console.error("event listener failed", e);
    }
  }
}

async function deliver(msg: EventMessage) {
  const open = [...clients].filter(([ws]) => ws.readyState === ws.OPEN);
  if (!open.length) return;
  let filter: (userId: string) => string | null;
  try {
    filter = await payloads(msg, [...new Set(open.map(([, u]) => u.id))]);
  } catch (e) {
    console.error("event filter failed", e);
    return;
  }
  // What each user may receive is decided once per user, not per socket.
  const perUser = new Map<string, string | null>();
  for (const [ws, user] of open) {
    if (ws.readyState !== ws.OPEN) continue;
    let out = perUser.get(user.id);
    if (out === undefined) perUser.set(user.id, (out = filter(user.id)));
    if (out !== null) ws.send(out);
  }
}

/**
 * The message as each user may see it (null: skip them). Events about a page only go to people
 * with access to it; "rows" drops rows they cannot see. At most two queries for all users.
 */
async function payloads(msg: EventMessage, userIds: string[]): Promise<(userId: string) => string | null> {
  const data = JSON.stringify(msg);
  switch (msg.type) {
    case "favorites":
    case "shared":
      return (u) => (msg.userId === u ? data : null);
    case "page":
    case "database":
    case "presence": {
      const id = msg.type === "presence" ? msg.pageId : msg.id;
      const level = await levelsForUsers([id], userIds);
      return (u) => (level(id, u) ? data : null);
    }
    case "rows": {
      const level = await levelsForUsers([msg.databaseId, ...msg.rows.map((r) => r.id)], userIds);
      return (u) => {
        if (!level(msg.databaseId, u)) return null;
        // A permanently deleted row has no remaining grants. Deletion sends
        // a separate database invalidation, so drop any queued contents.
        const rows = msg.rows.filter((r) => level(r.id, u));
        if (!rows.length) return null;
        return rows.length === msg.rows.length ? data : JSON.stringify({ ...msg, rows });
      };
    }
    case "tree":
    case "access": {
      // Only people in that workspace (a change elsewhere is none of their business).
      if (!msg.workspaceId) return () => data;
      const inside = new Set(
        await q.values<string>("SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND user_id = ANY($2::text[])", [
          msg.workspaceId,
          userIds,
        ]),
      );
      return (u) => (inside.has(u) ? data : null);
    }
    default: {
      // Events added by other features: when one names a user, only that user gets it.
      const to = (msg as { userId?: unknown }).userId;
      return (u) => (typeof to === "string" && to !== u ? null : data);
    }
  }
}
