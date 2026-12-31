// Live editing connections, shared by every editor in this tab.
//
// One WebSocket carries every open document (Hocuspocus multiplexing). A page that was just
// left stays connected for a while, so going back to it shows its content at once, already up
// to date, instead of opening a new socket and waiting for the server's copy each time.
// The server checks access for each document on its own, exactly as with one socket per page.
import {
  clearDraft, closeDrafts, discardDrafts, draftFor, draftPages, hasDraftFor, hasStoredDrafts, openDrafts,
  otherWindowChanged, readDrafts, retryDrafts, writeDraft, type Draft, type PageDraft,
} from "./drafts";
import { toast } from "../components/Toast";
import { DOC_FRAGMENT } from "../../../shared/schema";
import { SERVER_RESET_REASON } from "../../../shared/collabClose";
import * as Y from "yjs";
import { HocuspocusProvider, HocuspocusProviderWebsocket, WebSocketStatus } from "@hocuspocus/provider";

export type DocMode = "edit" | "comment" | "view";

/** Pages kept connected after they are left; the least recently used goes first. */
export const WARM_LIMIT = 12;
/** A kept page nobody has opened for this long is let go. */
export const IDLE_MS = 5 * 60_000;
/** Pages being loaded ahead of a click (hover) at the same time. */
const PREFETCH_LIMIT = 2;
/** After a server reset of one document, how long to wait for the socket to drop (a restart). */
const RESET_GRACE_MS = 3000;

export type DocEntry = {
  pageId: string;
  mode: DocMode;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  /** Editors showing it now. */
  users: number;
  draft?: PageDraft;
  recovered?: Draft[];
  pending: Uint8Array[];
  waitingForDependencies?: boolean;
  revision: number;
  lastEdit: number;
  lastUsed: number;
  /** The server declined this draft. Retry only once the user changes it. */
  limitWarning?: string;
  /** The server's copy arrived at least once: the content is there (it may be catching up). */
  everSynced: boolean;
  /** Closed for good (the server closed or refused it, or it was let go): never reused. */
  dead: boolean;
  onDead: Set<(reason: "closed" | "denied") => void>;
};

let socket: HocuspocusProviderWebsocket | null = null;
let sweepTimer = 0;
/** The current document for each page. Older ones (another access level) live on until released. */
const entries = new Map<string, DocEntry>();

/** Titles and whether each page is still there for this person, in that workspace (pages/info). */
export type DraftLookup = (workspace: string, ids: string[]) => Promise<Record<string, { title: string; exists: boolean }> | null>;

// Drafts nobody has on screen: left by a closed window, a crash, a lost save receipt, or a page
// in another workspace (a workspace switch disconnects its documents). Each is saved in the
// background the way an editor would save it: the page opens without an editor, recover() replays
// the draft, and the server's post-commit receipt clears it. First the server confirms the page is
// still in the draft's workspace and this person can open it, so a draft never lands elsewhere.
let flushUser: string | undefined;
let lookup: DraftLookup | undefined;
/** Background saves under way, by page, with the check that ends them. */
const flushing = new Map<string, { entry: DocEntry; settle: () => void }>();
/** Drafts that can't be saved now ("workspace:page"), and why. Tried again after a reload. */
const stuck = new Map<string, string>();
const titles = new Map<string, string>();
const draftKey = (workspace: string, page: string) => workspace + ":" + page;

export async function resumeDrafts(user: string, signal: AbortSignal, find?: DraftLookup) {
  await openDrafts(user, signal);
  if (signal.aborted) return;
  flushUser = user;
  lookup = find;
  pendingChanged();
  void flushDrafts();
}

async function flushDrafts() {
  const user = flushUser, find = lookup;
  if (!user || !find) return;
  // An open editor (or a page still sending its own edits) saves its draft itself.
  const busy = (page: string) => flushing.has(page) || !!entries.get(page)?.users || !!entries.get(page)?.pending.length;
  const todo = draftPages().filter(d => !busy(d.page) && !stuck.has(draftKey(d.workspace, d.page)));
  const byWorkspace = new Map<string, string[]>();
  for (const d of todo) byWorkspace.set(d.workspace, [...(byWorkspace.get(d.workspace) ?? []), d.page]);
  for (const [workspace, ids] of byWorkspace) {
    let info: Awaited<ReturnType<DraftLookup>> = null;
    try {
      info = await find(workspace, ids);
    } catch { /* Offline: tried again on the next start or workspace switch. */ }
    if (flushUser !== user || !info) continue;
    for (const page of ids) {
      const known = info[page];
      if (known?.exists) titles.set(draftKey(workspace, page), known.title);
      if (!known?.exists) stuck.set(draftKey(workspace, page), "You can’t open this page any more.");
      else if (!busy(page)) flushOne(page, workspace, user);
    }
  }
  pendingChanged();
}

function flushOne(page: string, workspace: string, user: string) {
  const entry = acquireDoc(page, "edit", user, false, workspace);
  // Nobody is on the page: others see no avatar or cursor for it.
  entry.provider.awareness?.setLocalState({});
  const finish = (saved: boolean) => {
    if (flushing.get(page)?.entry !== entry) return;
    flushing.delete(page);
    entry.provider.off("synced", onSynced);
    entry.onDead.delete(onDead);
    if (!saved) stuck.set(draftKey(workspace, page), "You can’t edit this page now.");
    releaseDoc(entry);
    pendingChanged();
  };
  // recover() runs first (create's own "synced" handler). Nothing pending afterwards: either the
  // receipt already cleared the draft, or it couldn't be replayed (read-only now, say).
  const settle = () => {
    if (entry.everSynced && !entry.pending.length) finish(!hasDraftFor(page, workspace));
  };
  const onSynced = () => queueMicrotask(settle);
  const onDead = () => finish(false);
  entry.provider.on("synced", onSynced);
  entry.onDead.add(onDead);
  flushing.set(page, { entry, settle });
}

/** What "Unsynced edits" lists: pages with edits the server hasn't confirmed, and their state. */
export type UnsyncedPage = { page: string; workspace?: string; title?: string; problem?: string };

export function unsyncedPages(): UnsyncedPage[] {
  const out = new Map<string, UnsyncedPage>();
  for (const { page, workspace } of draftPages()) {
    const k = draftKey(workspace, page);
    out.set(page, { page, workspace, title: titles.get(k), problem: stuck.get(k) });
  }
  for (const e of entries.values()) if (e.pending.length && !out.has(e.pageId)) out.set(e.pageId, { page: e.pageId, problem: e.limitWarning });
  return [...out.values()];
}

/** Throw away the drafts of a page that can't be saved (the person confirmed it). */
export function discardUnsaved(page: string, workspace: string) {
  discardDrafts(page, workspace);
  stuck.delete(draftKey(workspace, page));
  pendingChanged();
}

export function hasPendingEdits() {
  return hasStoredDrafts() || [...entries.values()].some(e => e.pending.length > 0);
}

// A healthy save is debounced while someone is still typing. Wait until
// their latest edit has had time to commit before showing a stalled warning.
export function delayUntilStalled(delay: number) {
  const now = Date.now();
  let remaining = Infinity;
  for (const e of entries.values()) {
    if (e.pending.length) remaining = Math.min(remaining, delay - (now - e.lastEdit));
  }
  return remaining === Infinity ? 0 : remaining;
}

function checkpoint(e: DocEntry) {
  if (!e.draft || !e.pending.length || entries.get(e.pageId) !== e) return;
  writeDraft(e.draft, Y.mergeUpdates(e.pending));
}

function checkpointAll() {
  for (const e of entries.values()) checkpoint(e);
}

export function canSwitchWorkspace() {
  checkpointAll();
  if (retryDrafts()) return true;
  toast("Couldn’t store your draft. Keep this window open until your edits sync.");
  return false;
}

function warnBeforeLeaving(event: BeforeUnloadEvent) {
  checkpointAll();
  retryDrafts();
  event.preventDefault();
  event.returnValue = true;
}

function pendingChanged() {
  for (const { settle } of [...flushing.values()]) settle();
  if (hasPendingEdits()) window.addEventListener("beforeunload", warnBeforeLeaving);
  else window.removeEventListener("beforeunload", warnBeforeLeaving);
  notifyStatus();
}

window.addEventListener("storage", event => {
  if (otherWindowChanged(event)) pendingChanged();
});
window.addEventListener("pagehide", checkpointAll);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) checkpointAll();
});

function recover(e: DocEntry) {
  if (e.pending.length || !e.draft || !e.users || !e.provider.synced || e.provider.authorizedScope !== "read-write") return;
  try {
    const saved = readDrafts(e.draft);
    if (!saved.length) return;
    // Several closed desktop windows can have independent edits. Yjs updates
    // are idempotent, including when only the acknowledgement was lost.
    const update = Y.mergeUpdates(saved.map(d => d.update));
    Y.applyUpdate(e.doc, update, "recovered");
    e.recovered = saved.map(d => d.draft).filter(d => d.key !== e.draft?.key);
    // Another editor's missing updates can leave all or part of this
    // draft pending in Yjs. Retain the original, including any unapplied
    // suffix that wasn't emitted by the update listener.
    if (e.doc.store.pendingStructs || e.doc.store.pendingDs) {
      e.waitingForDependencies = true;
      e.pending.push(update);
      e.lastEdit = Date.now();
      pendingChanged();
      return;
    }
    // The server may already have this edit in memory, including during
    // a database outage. A duplicate emits no Yjs change event.
    if (!e.pending.length) {
      e.pending.push(update);
      e.lastEdit = Date.now();
      e.revision++;
      pendingChanged();
      requestReceipt(e);
    }
  } catch {
    // Storage can be disabled. Never block opening the server copy.
  }
}

function requestReceipt(e: DocEntry) {
  if (e.dead || e.waitingForDependencies || !e.pending.length || e.provider.hasUnsyncedChanges || !e.provider.synced) return;
  e.provider.sendStateless("saved:" + e.revision);
}

function wsUrl() {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/collab`;
}

// Whether live editing is connected, for the top bar's "Offline" (components/OfflineIndicator).
const statusListeners = new Set<() => void>();
const notifyStatus = () => statusListeners.forEach((l) => l());

/** Call fn whenever the live-editing connection comes up or goes down. Returns the unsubscribe. */
export function onCollabStatus(fn: () => void) {
  statusListeners.add(fn);
  return () => {
    statusListeners.delete(fn);
  };
}

/** False while the live-editing socket exists but is not connected (connecting counts as down). */
export function collabConnected() {
  return !socket || socket.status === WebSocketStatus.Connected;
}

function getSocket() {
  if (!socket) {
    socket = new HocuspocusProviderWebsocket({ url: wsUrl() });
    socket.on("status", notifyStatus);
    notifyStatus();
    sweepTimer = window.setInterval(() => sweep(), 60_000);
  }
  return socket;
}

function create(pageId: string, mode: DocMode): DocEntry {
  const ws = getSocket();
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    websocketProvider: ws,
    name: pageId,
    document: doc,
    token: "session",
    // Each provider gets its own address on the socket, so a page can be reconnected (a new
    // access level) while the old provider's goodbye is still on its way.
    sessionAwareness: true,
  });
  const entry: DocEntry = {
    pageId,
    mode,
    doc,
    provider,
    users: 0,
    pending: [],
    revision: 0,
    lastEdit: 0,
    lastUsed: Date.now(),
    everSynced: false,
    dead: false,
    onDead: new Set(),
  };
  let checkpointQueued = false;
  const flush = () => {
    checkpointQueued = false;
    checkpoint(entry);
  };
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (entry.dead || !entry.draft) return;
    if (entry.waitingForDependencies && !doc.store.pendingStructs && !doc.store.pendingDs) {
      // Remote updates can integrate the missing draft under the provider's
      // own origin. Sync again so the server gets the local part as well.
      entry.waitingForDependencies = false;
      entry.revision++;
      provider.forceSync();
    }
    if (origin === provider) return;
    entry.lastEdit = Date.now();
    entry.revision++;
    entry.pending.push(update);
    if (entry.limitWarning) {
      entry.limitWarning = undefined;
      provider.attach(); // resync the corrected document, including any undo
    }
    if (entry.pending.length === 1) pendingChanged();
    if (entry.pending.length >= 128) entry.pending = [Y.mergeUpdates(entry.pending)];
    if (checkpointQueued) return;
    checkpointQueued = true;
    // A native app can be killed without a pagehide event. Coalesce synchronous
    // editor transactions but flush before yielding to the next input event.
    if (entry.draft.store === "localStorage") queueMicrotask(flush);
    else window.setTimeout(flush, 250);
  });
  provider.on("unsyncedChanges", ({ number }: { number: number }) => {
    if (!number) requestReceipt(entry);
  });
  provider.on("stateless", ({ payload }: { payload: string }) => {
    // Only the server's post-commit receipt for the latest local edit
    // can clear the draft. The provider's own ack can precede it by seconds.
    if (entry.dead || entry.waitingForDependencies || !entry.pending.length || payload !== "saved:" + entry.revision) return;
    entry.pending = [];
    if (entry.draft && entries.get(pageId) === entry) {
      clearDraft(entry.draft);
      for (const draft of entry.recovered ?? []) clearDraft(draft);
      entry.recovered = undefined;
    }
    // A page closed with unsaved changes was protected from eviction until now.
    if (!entry.users) trim();
    pendingChanged();
  });
  provider.on("synced", () => {
    // An earlier receipt may have been lost just before disconnection.
    if (entry.pending.length) requestReceipt(entry);
    else recover(entry);
    entry.everSynced = true;
  });
  // The socket closing (network) reconnects and resyncs every document by itself. A close
  // for this document alone, while the socket stays up, comes from the server: access was
  // removed, the user was signed out, or the server is restarting.
  provider.on("close", ({ event }: { event: { reason?: string } }) => {
    if (ws.status !== WebSocketStatus.Connected) return;
    if (event.reason === SERVER_RESET_REASON) {
      // A restart (a deploy) closes every document just before the socket. Keep the editor and
      // the document: the provider stays attached and syncs again once the socket is back.
      // Only if the socket stays up (the server reset just this document) subscribe again here.
      let dropped = false;
      const watch = ({ status }: { status: WebSocketStatus }) => {
        if (status !== WebSocketStatus.Connected) dropped = true;
      };
      ws.on("status", watch);
      window.setTimeout(() => {
        ws.off("status", watch);
        // A socket that dropped meanwhile already subscribed again on reconnecting.
        if (dropped || entry.dead || ws.status !== WebSocketStatus.Connected || provider.isAuthenticated) return;
        detachClosed(provider);
        provider.attach();
      }, RESET_GRACE_MS);
      return;
    }
    const prefix = "document-limit:";
    if (event.reason?.startsWith(prefix) && entry.pending.length) {
      // The server kept the last good state. Leave the local editor and undo
      // history intact, and never retry this same draft on a socket reconnect.
      entry.revision++; // ignore any outstanding save receipts
      checkpoint(entry);
      detachClosed(provider);
      entry.limitWarning = "Not saved. " + event.reason.slice(prefix.length) + " Undo or reduce the edit to save.";
      if (entry.users) toast(entry.limitWarning);
      return;
    }
    kill(entry, "closed");
  });
  provider.on("authenticationFailed", () => kill(entry, "denied"));
  provider.attach();
  entries.set(pageId, entry);
  return entry;
}

// The server has already closed this document. Remove it before detach()
// so Hocuspocus does not queue a goodbye for the next connection.
function detachClosed(provider: HocuspocusProvider) {
  const map = socket?.configuration.providerMap;
  if (map?.get(provider.effectiveName) === provider) map.delete(provider.effectiveName);
  provider.detach();
}

/** Drop a document. `quiet`: the server already forgot it, so no goodbye is sent. */
function destroy(entry: DocEntry, quiet = false) {
  if (entries.get(entry.pageId) === entry) entries.delete(entry.pageId);
  entry.dead = true;
  if (entry.pending.length) pendingChanged();
  if (quiet) detachClosed(entry.provider);
  entry.provider.destroy();
  // An editor still bound to it keeps its own reference; it is destroyed once nobody uses it.
  if (!entry.users) entry.doc.destroy();
}

function kill(entry: DocEntry, reason: "closed" | "denied") {
  if (entry.dead) return;
  // A session can expire on the document socket before the events socket.
  checkpoint(entry);
  destroy(entry, true);
  for (const fn of entry.onDead) fn(reason);
}

/** Documents nobody shows, oldest first. */
function idle() {
  return [...entries.values()].filter((e) => !e.users && !e.pending.length).sort((a, b) => a.lastUsed - b.lastUsed);
}

function trim() {
  const list = idle();
  for (let i = 0; i < list.length - WARM_LIMIT; i++) destroy(list[i]);
}

/** Let go of documents idle for IDLE_MS (`now`: tests pass a later time instead of waiting). */
function sweep(now = Date.now()) {
  for (const e of idle()) if (now - e.lastUsed > IDLE_MS) destroy(e);
  // Nothing left: close the socket too (the next page opens a new one).
  if (!entries.size) closeSocket();
}

function closeSocket() {
  clearInterval(sweepTimer);
  socket?.destroy();
  socket = null;
  notifyStatus();
}

/** The document for an editor that shows a page. Give it back with releaseDoc(). */
export function acquireDoc(pageId: string, mode: DocMode, userId: string, retry = false, workspaceId?: string): DocEntry {
  let e = entries.get(pageId);
  const draft = draftFor(userId, workspaceId, pageId);
  if (e && (e.mode !== mode || (e.draft && e.draft.key !== draft.key))) {
    checkpoint(e);
    // A new access level gets a fresh document: the server ignored any change made while the
    // page was read-only, and the copy here must not keep them.
    if (e.users) entries.delete(pageId);
    else destroy(e);
    e = undefined;
  }
  // A stalled initial subscription may never have reached the server. Replace
  // only that subscription, never a synced document or the shared socket.
  if (retry && e && !e.everSynced && !e.pending.length) {
    if (e.users) e.provider.forceSync();
    else destroy(e);
  }
  if (!e || e.dead) e = create(pageId, mode);
  e.users++;
  if (e.limitWarning) toast(e.limitWarning);
  if (mode === "edit") {
    e.draft ??= draft;
    recover(e);
  }
  e.lastUsed = Date.now();
  return e;
}

export function releaseDoc(e: DocEntry) {
  e.users = Math.max(0, e.users - 1);
  e.lastUsed = Date.now();
  if (e.users) return;
  if (e.dead || entries.get(e.pageId) !== e) {
    if (!e.dead) destroy(e);
    else e.doc.destroy();
    return;
  }
  // Nobody here is on the page any more: others stop seeing this person (avatar, cursor). The
  // state stays non-empty, so the socket keeps hearing from the server while pages are kept.
  e.provider.awareness?.setLocalState({});
  trim();
}

/**
 * Connect a page's document ahead of a click (hovering a link), so opening it is instant.
 * Does nothing when the page is already kept or too many are loading.
 */
export function prefetchDoc(pageId: string, mode: DocMode) {
  const e = entries.get(pageId);
  if (e && e.mode === mode && !e.dead) {
    e.lastUsed = Date.now();
    return;
  }
  if (e?.users || e?.pending.length) return;
  const loading = [...entries.values()].filter((x) => !x.users && !x.everSynced).length;
  if (loading >= PREFETCH_LIMIT) return;
  if (e) destroy(e);
  const fresh = create(pageId, mode);
  fresh.provider.awareness?.setLocalState({});
  trim();
}

/** Observe an existing prefetch only. Never open a document for formatting. */
export function watchPrefetchedDoc(pageId: string, mode: DocMode, show: (fragment: Y.XmlFragment | null) => void) {
  const entry = entries.get(pageId);
  if (!entry || entry.dead || entry.mode !== mode) return;
  const read = () => {
    if (!entry.dead) show(entry.doc.getXmlFragment(DOC_FRAGMENT));
  };
  const clear = () => show(null);
  if (entry.everSynced) read();
  else entry.provider.on("synced", read);
  entry.onDead.add(clear);
  return () => {
    entry.provider.off("synced", read);
    entry.onDead.delete(clear);
  };
}

/** Read the start of the live page without mounting another editor or recording a visit. */
export function watchTabPreview(pageId: string, mode: DocMode, show: (text: string) => void) {
  prefetchDoc(pageId, mode);
  return watchPrefetchedDoc(pageId, mode, fragment => {
    if (!fragment) return show("");
    let text = "";
    let visited = 0;
    for (const node of fragment.createTreeWalker(() => true)) {
      if (++visited > 100) break;
      if (!(node instanceof Y.XmlText)) continue;
      for (const { insert } of node.toDelta()) {
        if (typeof insert === "string") text += insert.slice(0, 240);
        if (text.length >= 240) break;
      }
      if (text.length >= 240) break;
      text += " ";
    }
    show(text.trim().slice(0, 240));
  });
}

export function resetCollab() {
  checkpointAll();
  const shown = [...entries.values()].filter((e) => e.users && ![...flushing.values()].some(f => f.entry === e));
  flushing.clear();
  for (const e of [...entries.values()]) destroy(e);
  entries.clear();
  closeSocket();
  // An editor still on screen connects again (or shows that the page is gone).
  for (const e of shown) for (const fn of e.onDead) fn("closed");
  // A workspace switch leaves the old workspace's unsaved pages as drafts: save them now.
  if (flushUser) window.setTimeout(() => void flushDrafts(), 0);
}

/** Only an explicit logout discards drafts, and only for the person who confirmed it. */
export function endCollabSession(discardFor?: string) {
  flushUser = undefined;
  lookup = undefined;
  stuck.clear();
  titles.clear();
  resetCollab();
  closeDrafts(discardFor);
  pendingChanged();
}

/** What this tab holds: for tests and the performance harness (window.literacyDebug.collab). */
export function collabStats() {
  return {
    socket: socket ? socket.status : null,
    docs: [...entries.values()].map((e) => ({ pageId: e.pageId, mode: e.mode, users: e.users, pending: e.pending.length, synced: e.provider.isSynced })),
  };
}

(window as any).literacyDebug = { ...(window as any).literacyDebug, collab: { stats: collabStats, sweep } };
