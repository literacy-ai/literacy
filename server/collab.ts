import { Server, type Connection, type Document, type Extension, type Hocuspocus } from "@hocuspocus/server";
import { messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import type { Duplex } from "node:stream";
import type { Express } from "express";
import { atLeast, descendants, getPage, getPages, levelsForUsers, outsideWorkspace, pageAccess, pageWorkspace, sessionInfo } from "./db.ts";
import { listenAddress, sessionIdFromCookieHeader, userFromCookieHeader } from "./auth.ts";
import { contentStored, loadLiveDoc, storeLiveDoc } from "./content.ts";
import { LiveDocGuard, MAX_DOC_BYTES, MAX_DOCS_PER_SOCKET, reserveDocument } from "./docLimits.ts";
import { disconnectSession, emit, handleEventsUpgrade } from "./events.ts";
import { allowedOrigin } from "./origin.ts";
import { sameSecret } from "./features/agent/common.ts";
import { snapshot } from "./history.ts";
import { isBlankDocument } from "./features/agent/live.ts";
import { inboxCollab } from "./features/inbox.ts";
import { remindersCollab } from "./features/reminders.ts";
import type { AccessLevel, Page, User } from "../shared/types.ts";

/** `checked`: the access clock when this connection's level was read (see accessClock). */
type Ctx = { user: User; level?: AccessLevel; checked?: number; session?: string; releaseSlot?: () => void };

let instance: Server<Ctx> | null = null;

// A connection still in its handshake when access changes is not yet in the document's list, so
// the refresh can't reach it, and the level it read may be the old one. Each refresh ticks this
// clock and marks the documents and people it is about; a connection whose level was read before
// such a mark checks again once it is registered (before its first message is applied).
let accessClock = 0;
const docMarks = new Map<string, number>();
const userMarks = new Map<string, number>();
const MAX_MARKS = 10_000;

function mark(map: Map<string, number>, keys: Iterable<string>) {
  const t = ++accessClock;
  for (const k of keys) {
    map.delete(k); // keep the newest last, so trimming drops the oldest
    map.set(k, t);
  }
  // Old marks only matter to handshakes in flight: a few seconds. Bound the memory.
  if (map.size > MAX_MARKS) for (const k of [...map.keys()].slice(0, map.size - MAX_MARKS)) map.delete(k);
}

/** Whether access to this document or for this person changed after the connection read its level. */
function stale(documentName: string, ctx: Ctx | undefined) {
  if (!ctx?.user || ctx.checked === undefined) return false;
  return (docMarks.get(documentName) ?? 0) > ctx.checked || (userMarks.get(ctx.user.id) ?? 0) > ctx.checked;
}

/** Read this one connection's level again (once, however many messages wait on it). */
const rechecks = new WeakMap<object, Promise<void>>();
function recheck(documentName: string, conn: { context: unknown }) {
  let p = rechecks.get(conn);
  if (!p) {
    p = refreshConnections([documentName], (conn.context as Ctx).user.id).finally(() => rechecks.delete(conn));
    rechecks.set(conn, p);
  }
  return p;
}

/** Whether a connection may change the document. Full-page databases have no editable body. */
function writable(page: Page | null | undefined, level: AccessLevel) {
  return page?.kind === "page" && !page.deletedAt && !page.locked && atLeast(level, "edit");
}

// While an empty page becomes a database, hold messages between the last live
// content check and commit. On success refreshLock makes stale editors read-only.
const converting = new Map<string, Promise<void>>();
export function pauseBlankPage(pageId: string, userId: string) {
  if (converting.has(pageId)) return null;
  const doc = instance?.hocuspocus.documents.get(pageId);
  if (doc) {
    const writers = doc.getConnections().filter(c => !c.readOnly);
    if (writers.length > 1 || writers.some(c => (c.context as Ctx)?.user?.id !== userId) || !isBlankDocument(doc)) return null;
  }
  let resume!: () => void;
  converting.set(pageId, new Promise<void>(resolve => { resume = resolve; }));
  return () => {
    converting.delete(pageId);
    resume();
  };
}

/** After a page was locked or unlocked: its open editing connections turn read-only or writable. */
export async function refreshLock(pageId: string) {
  await refreshPages([pageId]);
}

/** After pages went to Trash or came back: their open editing connections turn read-only or writable. */
export async function refreshPages(ids: string[]) {
  if (!ids.length) return;
  mark(docMarks, ids);
  await outsideWorkspace(() => refreshConnections(ids));
}

/**
 * After sharing (or a move) changed who can do what on a page and its sub-pages:
 * open editing connections follow at once. Lost access closes the connection;
 * view or comment access makes it read-only (comments then go through the REST
 * thread endpoints, which check the level on every call).
 */
export async function refreshAccess(pageId: string) {
  // Clients in the page's workspace refresh what depends on access (the event names no page).
  emit({ type: "access", workspaceId: (await pageWorkspace(pageId)) ?? undefined });
  // Levels of other people, not limited by the caller's token.
  await outsideWorkspace(async () => {
    if (!instance) return;
    const all = [pageId, ...(await descendants(pageId))];
    // Marked whether open or not: one may be opening right now.
    mark(docMarks, all);
    // Only the open documents among the page and its sub-pages.
    const docs = instance.hocuspocus.documents;
    await refreshConnections(all.filter((id) => docs.has(id)));
  });
}

/**
 * Recompute level and read-only state of every open connection to these documents (only
 * those of `onlyUser` when given). Two queries for all of them, whatever their number.
 */
async function refreshConnections(ids: string[], onlyUser?: string) {
  const docs = instance?.hocuspocus.documents;
  if (!docs?.size) return;
  const open = ids
    .map((id) => [id, docs.get(id)] as const)
    .filter((e): e is readonly [string, NonNullable<ReturnType<typeof docs.get>>] => !!e[1]);
  const users = new Set<string>();
  for (const [, doc] of open) {
    for (const conn of doc.getConnections()) {
      const uid = (conn.context as Ctx | undefined)?.user?.id;
      if (uid && (!onlyUser || uid === onlyUser)) users.add(uid);
    }
  }
  if (!users.size) return;
  const pageIds = open.map(([id]) => id);
  const clock = accessClock;
  const [pages, level] = await Promise.all([getPages(pageIds), levelsForUsers(pageIds, [...users])]);
  for (const [id, doc] of open) {
    const page = pages.get(id);
    for (const conn of doc.getConnections()) {
      const ctx = conn.context as Ctx | undefined;
      // Only people whose levels were loaded: someone who connected meanwhile read theirs
      // (and checks again if a change came after that).
      if (!ctx?.user || !users.has(ctx.user.id)) continue;
      ctx.checked = Math.max(ctx.checked ?? 0, clock);
      const lvl = page ? level(id, ctx.user.id) : null;
      if (!lvl) {
        ctx.level = undefined;
        conn.close({ code: 4403, reason: "Access removed" } as any);
        continue;
      }
      ctx.level = lvl;
      conn.readOnly = !writable(page, lvl);
    }
  }
}

/**
 * After someone's role in a workspace changed or they were removed: their open editing
 * connections follow at once (closed where they lost access, read-only where they can only
 * view or comment now).
 */
export async function refreshUserAccess(userId: string) {
  mark(userMarks, [userId]);
  await outsideWorkspace(() => refreshConnections([...(instance?.hocuspocus.documents.keys() ?? [])], userId));
}

// A browser session can span tabs, event streams and many documents on the same
// transport. Expire even idle connections, without a database query per edit.
type LiveSession = {
  userId: string;
  expiresAt: number;
  sockets: Map<Duplex, "events" | "collab">;
  timer?: NodeJS.Timeout;
};
const liveSessions = new Map<string, LiveSession>();
let signOutClock = 0;

function trackSession(id: string, userId: string, expiresAt: number, socket: Duplex, events: boolean) {
  const session: LiveSession = liveSessions.get(id) ?? { userId, expiresAt, sockets: new Map() };
  session.sockets.set(socket, events ? "events" : "collab");
  if (!liveSessions.has(id)) {
    liveSessions.set(id, session);
    // The default 30-day lifetime exceeds the maximum delay supported by setTimeout.
    const expire = () => {
      const remaining = session.expiresAt - Date.now();
      if (remaining <= 0) closeSessionConnections(id);
      else session.timer = setTimeout(expire, Math.min(remaining, 2_147_483_647)).unref();
    };
    expire();
  }
  socket.once("close", () => {
    session.sockets.delete(socket);
    if (!session.sockets.size && liveSessions.get(id) === session) {
      clearTimeout(session.timer);
      liveSessions.delete(id);
    }
  });
}

export function closeSessionConnections(id: string) {
  signOutClock++;
  const session = liveSessions.get(id);
  if (!session) return;
  liveSessions.delete(id);
  clearTimeout(session.timer);
  disconnectSession(id); // 4401 tells the browser to check its sign-in again
  // Close the whole editor transport, including documents still authenticating.
  for (const [socket, kind] of session.sockets) if (kind === "collab") socket.destroy();
}

/** Sign out a person on every device, optionally preserving the current one. */
export function closeUserConnections(userId: string, exceptSession?: string) {
  signOutClock++;
  for (const [id, session] of liveSessions) {
    if (session.userId === userId && id !== exceptSession) closeSessionConnections(id);
  }
}

/**
 * One HTTP server for everything: Hocuspocus owns the socket, plain HTTP
 * requests are handed to Express, /events upgrades go to our invalidation
 * channel, and every other upgrade is a collaborative-editing connection
 * where the document name is the page id.
 */
export function createServer(app: Express) {
  // Hocuspocus SyncStatus only means "applied to memory". A client can
  // request a private receipt after its updates on this ordered socket.
  // Track at most one outstanding request per connection. Reconnecting
  // with a duplicate edit needs an immediate reply if already persisted.
  const progress = new WeakMap<Document, { received: number; saved: number }>();
  const waiting = new WeakMap<Connection, { revision: number; payload: string }>();
  const guards = new WeakMap<Document, LiveDocGuard>();
  const releases = new WeakMap<Connection, () => void>();
  const repairs = new WeakMap<Connection, () => void>();
  // Hocuspocus skips failedStores for writes that fail during shutdown and
  // clears it on unload. Keep our own record until the database confirms a
  // write, even when the last attempt starts before shutdown and fails later.
  const unsaved = new Map<string, string | null>();
  async function persist(name: string, doc: Document, userId: string | null) {
    unsaved.set(name, userId);
    const state = await withinStoreTime(name, storeLiveDoc(name, doc, userId));
    unsaved.delete(name); // A null result means the page no longer has an editable body.
    return state;
  }
  // A bundled personal server has automatic login. Loopback alone would also
  // admit other OS users and browsers. Require the owning app on both transports.
  const key = process.env.LITERACY_DESKTOP_KEY;
  const admitted = (headers: import("node:http").IncomingHttpHeaders) =>
    !key || sameSecret(String(headers["x-literacy-desktop"] ?? ""), key);
  const server = new Server<Ctx>({
    quiet: true,
    stopOnSignals: !key,
    address: listenAddress,
    debounce: 800,
    maxDebounce: 5000,
    websocketOptions: { maxPayload: MAX_DOC_BYTES + 1024 }, // room for the sync envelope
    maxPendingDocuments: MAX_DOCS_PER_SOCKET,
    async onRequest({ request, response }) {
      if (!admitted(request.headers)) {
        response.writeHead(403).end();
        throw undefined;
      }
      return new Promise((_resolve, reject) => {
        app(request as any, response as any);
        reject(); // stop Hocuspocus from writing its default response
      });
    },
    async onUpgrade({ request, socket, head }) {
      const events = request.url?.split("?")[0] === "/events";
      const refuse = (status: string) => {
        if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      };
      // Hocuspocus rethrows errors from this listener. An upgrade failure must
      // end only this socket, even if the database is unavailable.
      try {
        if (!admitted(request.headers) || !allowedOrigin(request)) refuse("403 Forbidden");
        else {
          const id = sessionIdFromCookieHeader(request.headers.cookie);
          // A sign-out while the lookup was running might have missed this socket.
          let checked = signOutClock;
          let info = await sessionInfo(id);
          while (info && checked !== signOutClock) {
            checked = signOutClock;
            info = await sessionInfo(id);
          }
          if (socket.destroyed) throw undefined;
          if (id && info && info.expiresAt > Date.now()) {
            trackSession(id, info.user.id, info.expiresAt, socket, events);
            if (events) handleEventsUpgrade(request, socket, head, info.user, id);
            else return;
          } else if (events) refuse("401 Unauthorized");
          else return; // Hocuspocus sends its authentication refusal to the provider.
        }
      } catch (e) {
        if (!socket.destroyed) {
          console.error("websocket upgrade failed", e);
          refuse("503 Service Unavailable");
        }
      }
      throw undefined; // handled here; skip the collab handler
    },
    async onAuthenticate({ request, requestHeaders, documentName, connectionConfig }) {
      const checked = accessClock;
      const cookie = requestHeaders.get("cookie");
      const session = sessionIdFromCookieHeader(cookie);
      const user = await userFromCookieHeader(cookie);
      if (!user || !session || !liveSessions.has(session)) throw new Error("Not signed in");
      // Both reads at once: every page open waits for this.
      const [page, level] = await Promise.all([getPage(documentName), pageAccess(documentName, user.id)]);
      if (!page || !level) throw new Error("Not found");
      // View and comment access: the document is read-only on this connection. Hocuspocus then
      // refuses every update from it (content and the comment threads map alike); people who
      // can comment write threads through /api/pages/:id/threads, which checks their level.
      // A locked page is read-only for everyone until it is unlocked (comments go the same way).
      if (!writable(page, level)) connectionConfig.readOnly = true;
      return { user, level, checked, session, releaseSlot: reserveDocument(request) };
    },
    async connected({ documentName, connection }) {
      // Access changed during the handshake: read it again now that the connection is registered.
      if (stale(documentName, connection.context as Ctx)) await recheck(documentName, connection);
    },
    async beforeHandleMessage({ documentName, connection }) {
      const pending = converting.get(documentName);
      if (pending) await pending;
      const ctx = connection.context as Ctx;
      if (stale(documentName, ctx)) await recheck(documentName, connection);
      if (ctx?.session && (liveSessions.get(ctx.session)?.expiresAt ?? 0) <= Date.now()) {
        throw Object.assign(new Error("Signed out"), { code: 4401, reason: "Signed out" });
      }
      // Closed by the check: this message must not be applied either.
      if (!ctx?.level) throw Object.assign(new Error("Access removed"), { code: 4403, reason: "Access removed" });
    },
    async beforeSync({ connection, document, type, payload }) {
      if (type !== messageYjsSyncStep2 && type !== messageYjsUpdate) return;
      let guard = guards.get(document);
      if (!guard) guards.set(document, guard = new LiveDocGuard(document));
      releases.set(connection, await guard.reserve());
      if (connection.readOnly) return;
      const repair = guard.check(payload, (connection.context as Ctx).user.id);
      if (repair) repairs.set(connection, repair);
    },
    // Hocuspocus calls this in a finally block, even if beforeSync rejects.
    async afterHandleMessage({ connection }) {
      // Comment changes that broke the rules go back now that the update is in, before anyone else's.
      const repair = repairs.get(connection);
      repairs.delete(connection);
      try {
        repair?.();
      } catch (e) {
        console.error("comment repair failed", e);
      }
      releases.get(connection)?.();
      releases.delete(connection);
    },
    async onStateless({ connection, document, payload }) {
      if (connection.readOnly || !/^saved:[0-9]{1,16}$/.test(payload)) return;
      const state = progress.get(document);
      if (!state) return;
      if (state.received === state.saved) connection.sendStateless(payload);
      else waiting.set(connection, { revision: state.received, payload });
    },
    async onDisconnect({ context }) {
      context?.releaseSlot?.();
    },
    extensions: [
      {
        extensionName: "store",
        // One indexed read.
        async onLoadDocument({ documentName, document, context }) {
          try {
            await loadLiveDoc(documentName, document);
          } catch (error) {
            context?.releaseSlot?.();
            throw error;
          }
          const state = { received: 0, saved: 0 };
          progress.set(document, state);
          document.on("update", (_update, origin) => {
            if (origin?.source === "connection") state.received++;
          });
        },
        // Merged with what another server stored meanwhile (see storeLiveDoc). Only while the
        // page exists: it may have been deleted meanwhile.
        async onStoreDocument({ documentName, document, lastContext }) {
          const userId = (lastContext as Ctx | undefined)?.user?.id ?? null;
          // Capture before the first await so a concurrent edit cannot
          // be acknowledged by a save already in flight.
          const version = progress.get(document)!;
          const revision = version.received;
          const state = await persist(documentName, document, userId);
          if (!state) return;
          version.saved = revision;
          for (const client of document.getConnections()) {
            const request = waiting.get(client);
            if (!request || request.revision > revision) continue;
            waiting.delete(client);
            client.sendStateless(request.payload);
          }
          await snapshot(documentName, state, userId);
        },
        // A document whose last save failed stays in memory until a later save works (see
        // retryFailedSaves). Hocuspocus would unload it, with the unsaved changes, once nobody
        // has it open.
        async beforeUnloadDocument({ instance, documentName, document }) {
          const userId = unsaved.get(documentName);
          if (instance.isShuttingDown) {
            // A history or indexing error alone does not require another body write.
            if (userId === undefined) return;
            await persist(documentName, document, userId).catch((e) =>
              console.error("collab: final save failed at shutdown for", documentName, e),
            );
            return;
          }
          if (userId !== undefined || instance.failedStores.has(documentName))
            throw new Error(`${documentName} stays in memory: its last save failed`);
        },
      } satisfies Extension,
      // Notifications for new @mentions and comments (also those written by agents).
      inboxCollab,
      // Reminders on @dates (also those written by agents).
      remindersCollab,
    ],
    async afterStoreDocument({ documentName, document }) {
      if (!(await getPage(documentName))) return;
      await contentStored(documentName, document);
      const page = await getPage(documentName);
      // A row's body changed: send just that row (its edited time and editor), not a full database refetch.
      if (page?.databaseId) emit({ type: "rows", databaseId: page.databaseId, rows: [page] });
    },
  });
  instance = server;
  const retry = setInterval(() => retryFailedSaves(server.hocuspocus), RETRY_MS).unref();
  server.httpServer.once("close", () => clearInterval(retry));
  return Object.assign(server, { hasUnsavedChanges: () => unsaved.size > 0 });
}

/** Guard an undo that would trash newly created pages before their latest edits reach Postgres. */
export function hasPendingEdits(pageId: string) {
  const h = instance?.hocuspocus;
  if (!h) return false;
  const key = `onStoreDocument-${pageId}`;
  return h.failedStores.has(pageId) || h.debouncer.isDebounced(key) ||
    h.debouncer.isCurrentlyExecuting(key) || !!h.documents.get(pageId)?.saveMutex.isLocked();
}

// Never collect while an accepted edit might still be missing from PostgreSQL.
export function pendingUploadEdits() {
  const h = instance?.hocuspocus;
  return !!h && (h.failedStores.size > 0 || [...h.documents.keys()].some(hasPendingEdits));
}

const RETRY_MS = 10_000;

/**
 * How long one save of a live document may take. One that takes longer (a query waiting on a
 * database link that died) counts as failed, so the document is saved again (retryFailedSaves)
 * instead of every later save waiting behind it. If the slow save ends after all, no harm: each
 * save writes the whole live document, merged with what is stored (storeLiveDoc).
 */
const STORE_TIMEOUT_MS = Number(process.env.DOC_STORE_TIMEOUT_MS) > 0 ? Number(process.env.DOC_STORE_TIMEOUT_MS) : 60_000;

class StoreTimeout extends Error {}

async function withinStoreTime<T>(documentName: string, save: Promise<T>): Promise<T> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StoreTimeout(`saving ${documentName} took over ${STORE_TIMEOUT_MS / 1000} s`)), STORE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([save, late]);
  } catch (e) {
    if (e instanceof StoreTimeout) {
      console.error(`collab: ${e.message}; counted as failed, it will be saved again`);
      const took = () => Math.round((Date.now() - started) / 1000);
      save.then(
        () => console.error(`collab: the slow save of ${documentName} ended after ${took()} s`),
        (err) => console.error(`collab: the slow save of ${documentName} failed after ${took()} s:`, (err as Error)?.message),
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Save again each document whose last save failed (the database was down, say). Hocuspocus
 * itself retries only at shutdown. Documents still open are retried too: nothing else saves
 * them until someone types again.
 */
function retryFailedSaves(h: Hocuspocus) {
  if (h.isShuttingDown || !h.failedStores.size) return;
  h.retryFailedStores(); // the ones nobody has open
  for (const [name, payload] of h.failedStores) {
    const doc = h.documents.get(name);
    if (!doc || !doc.getConnectionsCount() || h.unloadingDocuments.has(name)) continue;
    const id = `onStoreDocument-${name}`;
    // A save is on its way already.
    if (h.debouncer.isDebounced(id) || h.debouncer.isCurrentlyExecuting(id) || doc.saveMutex.isLocked()) continue;
    h.storeDocumentHooks(doc, { ...payload, document: doc, clientsCount: doc.getConnectionsCount() }, true);
  }
}
