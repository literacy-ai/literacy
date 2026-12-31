// Only unsaved Yjs updates. Browser tabs have private session storage. Native
// apps need the draft after the OS discards a window, even without pagehide.
import { nanoid } from "nanoid";
import { fromBase64, toBase64 } from "lib0/buffer";
import { isMobileApp } from "./mobileApp";
import { isDesktopWindow } from "./shortcuts";

const prefix = "lit:pending:";
const desktop = isDesktopWindow();
const native = desktop || isMobileApp();
const windowId = desktop ? nanoid() : "";
const lockName = "lit:draft-window:";

// A renderer has its own keys for its whole lifetime. A replacement can
// recover a closed window's keys without racing a writer in another window.
// Browser locks are released even when a renderer crashes.
if (desktop && navigator.locks) {
  void navigator.locks.request(lockName + windowId, () => new Promise<void>(() => {})).catch(() => {});
}

// lit:pending:<account>:<workspace>:<page>[:<desktop renderer>]
export type Draft = {
  key: string;
  store: "sessionStorage" | "localStorage";
  // Storage may fill up or be denied. Keep the latest edit through forced
  // disconnects (access or session changes), even if the editor is gone.
  unsaved?: Uint8Array;
};

export type PageDraft = Draft & { windowPrefix?: string };

export function draftFor(user: string, workspace: string | undefined, page: string): PageDraft {
  const scope = prefix + user + ":" + (workspace ? workspace + ":" : "") + page;
  const persistent = !!workspace && native;
  const windowPrefix = persistent && desktop ? scope + ":" : undefined;
  return {
    windowPrefix,
    key: windowPrefix ? windowPrefix + windowId : scope,
    store: persistent ? "localStorage" : "sessionStorage",
  };
}

// A draft outlives the live document. Keep only its key in memory when storage works.
const drafts = new Map<string, Draft>();
let account: string | undefined;

export async function openDrafts(user: string, signal: AbortSignal) {
  if (account === user) return;
  const stored: Draft[] = [];
  for (const store of ["sessionStorage", "localStorage"] as const) {
    if (store === "localStorage" && !native) continue;
    try {
      for (const key of Object.keys(window[store])) {
        if (key.startsWith(prefix + user + ":")) stored.push({ store, key });
      }
    } catch { /* Storage unavailable. */ }
  }
  const locks = desktop && stored.length && navigator.locks ? await navigator.locks.query().catch(() => null) : null;
  if (signal.aborted) return;
  account = user;
  for (const draft of stored) {
    if (desktop && draft.store === "localStorage") {
      const [, , , owner] = draft.key.slice(prefix.length).split(":");
      if (!owner || locks?.held?.some(lock => lock.name === lockName + owner)) continue;
    }
    if (!drafts.has(draft.key)) drafts.set(draft.key, draft);
  }
}

export function hasStoredDrafts() {
  return drafts.size > 0;
}

export function otherWindowHasDrafts() {
  if (!desktop || !account) return false;
  try {
    return Object.keys(localStorage).some(key => key.startsWith(prefix + account + ":"));
  } catch { return false; }
}

export function otherWindowChanged(event: StorageEvent) {
  if (!desktop || !account || !event.key?.startsWith(prefix + account + ":")) return false;
  // A second window can also restore the same orphan. Its receipt clears
  // the stored copy. Each editor still tracks its own unacknowledged edits.
  if (!event.newValue && !drafts.get(event.key)?.unsaved) drafts.delete(event.key);
  return !event.newValue || !event.oldValue;
}

export function writeDraft(draft: Draft, update: Uint8Array) {
  drafts.set(draft.key, draft);
  try {
    window[draft.store].setItem(draft.key, toBase64(update));
    draft.unsaved = undefined;
  } catch {
    draft.unsaved = update;
  }
}

export function readDrafts(draft: PageDraft) {
  const found: { draft: Draft; update: Uint8Array }[] = [];
  for (const saved of drafts.values()) {
    const closed = draft.windowPrefix && saved.store === "localStorage" && saved.key.startsWith(draft.windowPrefix);
    if (saved.key !== draft.key && !closed) continue;
    try {
      const update = saved.unsaved ?? fromBase64(window[saved.store].getItem(saved.key) ?? "");
      if (update.length) found.push({ draft: saved, update });
    } catch { /* Never block opening the server copy. */ }
  }
  return found;
}

export function clearDraft(draft: Draft) {
  drafts.delete(draft.key);
  try { window[draft.store].removeItem(draft.key); } catch { /* Storage unavailable. */ }
}

/** A page with a stored draft, and the workspace it was written in. */
export type DraftPage = { page: string; workspace: string };

/**
 * Every page this account has a stored draft for (closed windows and other workspaces included),
 * from the keys: lit:pending:<account>:<workspace>:<page>[:<desktop renderer>]. Keys without a
 * workspace (lit:pending:<account>:<page>) are left out: only opening their page replays them.
 */
export function draftPages(): DraftPage[] {
  if (!account) return [];
  const mine = prefix + account + ":";
  const out = new Map<string, DraftPage>();
  for (const key of drafts.keys()) {
    if (!key.startsWith(mine)) continue;
    const [workspace, page] = key.slice(mine.length).split(":");
    if (workspace && page) out.set(workspace + ":" + page, { page, workspace });
  }
  return [...out.values()];
}

const draftsOf = (page: string, workspace: string) => {
  const scope = prefix + account + ":" + workspace + ":" + page;
  return [...drafts.values()].filter(d => d.key === scope || d.key.startsWith(scope + ":"));
};

export function hasDraftFor(page: string, workspace: string) {
  return !!account && draftsOf(page, workspace).length > 0;
}

/** Throw away a page's stored drafts (only when the person confirmed it). */
export function discardDrafts(page: string, workspace: string) {
  if (account) for (const draft of draftsOf(page, workspace)) clearDraft(draft);
}

export function retryDrafts() {
  for (const draft of drafts.values()) if (draft.unsaved) writeDraft(draft, draft.unsaved);
  return ![...drafts.values()].some(draft => draft.unsaved);
}

export function closeDrafts(discardFor?: string) {
  // An expired session reloads to sign in. A durable draft can safely wait for
  // its author to sign in again. Keep the leave warning if storage failed.
  for (const draft of drafts.values()) {
    if (discardFor && draft.key.startsWith(prefix + discardFor + ":")) clearDraft(draft);
    else if (!draft.unsaved) drafts.delete(draft.key);
  }
  account = undefined;
}
