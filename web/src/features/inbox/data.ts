// Inbox data: unread count, the list (paged), read / archive mutations and live updates.
import { useInfiniteQuery, useQuery, type InfiniteData } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, onDevice, queryClient } from "../../lib/api";
import { isVisitor } from "../../lib/visitor";
import type { EventMessage } from "../../../../shared/types";
import type { InboxCategory, InboxItem, InboxList, InboxView, NotifyLevel } from "../../../../shared/inbox";

export const inboxKeys = {
  all: ["inbox"] as const,
  count: ["inbox", "count"] as const,
  list: (view: InboxView, types: InboxCategory[]) => ["inbox", "list", view, [...types].sort().join(",")] as const,
  follow: (pageId: string) => ["inbox", "follow", pageId] as const,
};

// New notifications (and reads in other tabs) arrive over /events, only for this user.
// Tree changes (trash, moves, sharing) can hide or reveal pages, so the list is re-checked too.
// Refreshes are coalesced: an agent creating 1,000 pages sends 1,000 tree events.
let refreshAt = 0;
let refreshTimer = 0;
function refreshInbox(delay: number) {
  const at = Date.now() + delay;
  if (refreshTimer && refreshAt <= at) return; // an earlier refresh is already scheduled
  clearTimeout(refreshTimer);
  refreshAt = at;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = 0;
    void queryClient.invalidateQueries({ queryKey: inboxKeys.all });
  }, delay);
}
if (!onDevice) window.addEventListener("literacy:event", (e) => {
  const msg = (e as CustomEvent<EventMessage>).detail;
  if (msg?.type === "inbox") refreshInbox(50);
  else if (msg?.type === "tree") refreshInbox(1000);
});

export function useUnreadCount() {
  const { data } = useQuery({
    queryKey: inboxKeys.count,
    enabled: !onDevice,
    queryFn: () => api<{ unread: number }>("inbox/count"),
    staleTime: 60_000,
  });
  return data?.unread ?? 0;
}

/** `types`: only notifications of these categories (none: everything). */
export function useInbox(view: InboxView, types: InboxCategory[]) {
  return useInfiniteQuery({
    queryKey: inboxKeys.list(view, types),
    queryFn: ({ pageParam }) =>
      api<InboxList>(`inbox?view=${view}${types.length ? `&types=${types.join(",")}` : ""}&limit=30${pageParam ? `&cursor=${pageParam}` : ""}`),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 10_000,
  });
}

type Patch = { read?: boolean; archived?: boolean };

/** Show a change at once in every cached list and the badge; the server's answer follows. */
function optimistic(match: (item: InboxItem) => boolean, patch: Patch) {
  const now = Date.now();
  const apply = (it: InboxItem): InboxItem => {
    if (!match(it)) return it;
    const next = { ...it };
    if (patch.read === true) next.readAt = it.readAt ?? now;
    if (patch.read === false) next.readAt = null;
    if (patch.archived === true) {
      next.archivedAt = it.archivedAt ?? now;
      next.readAt = it.readAt ?? now;
    }
    if (patch.archived === false) next.archivedAt = null;
    return next;
  };
  let unreadDelta = 0;
  const counted = new Set<string>();
  queryClient.setQueriesData<InfiniteData<InboxList>>({ queryKey: ["inbox", "list"] }, (d) => {
    if (!d) return d;
    return {
      ...d,
      pages: d.pages.map((p) => ({
        ...p,
        items: p.items.map((it) => {
          const next = apply(it);
          if (next !== it && !counted.has(it.id)) {
            counted.add(it.id);
            const was = !it.readAt && !it.archivedAt;
            const is = !next.readAt && !next.archivedAt;
            unreadDelta += Number(is) - Number(was);
          }
          return next;
        }),
      })),
    };
  });
  if (unreadDelta) queryClient.setQueryData<{ unread: number }>(inboxKeys.count, (c) => (c ? { unread: Math.max(0, c.unread + unreadDelta) } : c));
}

async function settle<T>(p: Promise<T>) {
  try {
    return await p;
  } finally {
    void queryClient.invalidateQueries({ queryKey: inboxKeys.all });
  }
}

export function markItems(ids: string[], patch: Patch) {
  if (!ids.length) return Promise.resolve();
  const set = new Set(ids);
  optimistic((it) => set.has(it.id), patch);
  return settle(api("inbox/mark", { body: { ids, ...patch } }));
}

/** Everything in the inbox: mark read, archive, or archive just the read ones. */
export function markAll(patch: Patch & { onlyRead?: boolean }) {
  optimistic((it) => !it.archivedAt && (!patch.onlyRead || !!it.readAt), patch);
  return settle(api("inbox/mark", { body: { ids: "all", ...patch } }));
}

// Viewing a page, or opening a discussion on it, reads what the Inbox says about it (server:
// markSeen decides which kinds count). Skipped while the badge is known to be clear.
const SEEN_WITH_PAGE = new Set(["mention", "shared", "assigned", "reminder"]);
const seenPending = new Set<string>();
const seenAgain = new Set<string>();
// `fresh`: a notification just arrived, so the badge's count is about to be out of date.
export function markSeen(pageId: string, threadId?: string, fresh = false) {
  if (onDevice) return;
  const count = queryClient.getQueryState<{ unread: number }>(inboxKeys.count);
  if (!fresh && count?.data?.unread === 0 && !count.isInvalidated) return;
  const key = `${pageId}:${threadId ?? ""}`;
  // One request at a time per page or discussion; a newer reason to check runs after it.
  if (seenPending.has(key)) return void seenAgain.add(key);
  seenPending.add(key);
  optimistic((it) => !it.readAt && it.page.id === pageId &&
    (threadId ? it.threadId === threadId && !SEEN_WITH_PAGE.has(it.type) && it.type !== "access_request" : SEEN_WITH_PAGE.has(it.type)), { read: true });
  void api<{ changed: number }>("inbox/seen", { body: threadId ? { pageId, threadId } : { pageId } })
    .then((r) => { if (r.changed) void queryClient.invalidateQueries({ queryKey: inboxKeys.all }); })
    .catch(() => { /* it stays unread; the Inbox still offers it */ })
    .finally(() => {
      seenPending.delete(key);
      if (seenAgain.delete(key)) markSeen(pageId, threadId, true);
    });
}

/** Run `fn` now if this window is visible, else once it next becomes visible. */
function whenVisible(fn: () => void) {
  if (document.visibilityState === "visible") {
    fn();
    return () => {};
  }
  const on = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", on);
    fn();
  };
  document.addEventListener("visibilitychange", on);
  return () => document.removeEventListener("visibilitychange", on);
}

/** A page shown to the user: mentions in it, its share and a row's assignment are read. */
export function useSeenPage(pageId: string | null, loaded: boolean) {
  useEffect(() => {
    if (pageId && loaded && !isVisitor()) return whenVisible(() => markSeen(pageId));
  }, [pageId, loaded]);
}

/**
 * A discussion open on screen: its notifications are read, including ones for comments that
 * arrive while it stays open. `subscribe` reports the open thread ID (or none).
 */
export function watchSeenThread(pageId: string, current: () => string | undefined, subscribe: (fn: () => void) => () => void) {
  let open: string | undefined;
  let cancel = () => {};
  const check = (force = false) => {
    const id = current();
    if (id === open && !force) return;
    open = id;
    cancel();
    cancel = id ? whenVisible(() => markSeen(pageId, id, force)) : () => {};
  };
  const unsubscribe = subscribe(() => check());
  const onEvent = (e: Event) => {
    if ((e as CustomEvent<EventMessage>).detail?.type === "inbox" && open) check(true);
  };
  window.addEventListener("literacy:event", onEvent);
  check();
  return () => {
    unsubscribe();
    cancel();
    window.removeEventListener("literacy:event", onEvent);
  };
}

type Notify = { following: boolean; level: NotifyLevel };

/** The page's "Notify me" setting for this user. `enabled`: fetch only when shown (a menu that may never open). */
export function useFollowing(pageId: string, enabled = true) {
  return useQuery({
    queryKey: inboxKeys.follow(pageId),
    queryFn: () => api<Notify>(`inbox/follow/${pageId}`),
    staleTime: 30_000,
    enabled,
  });
}

export async function setNotifyLevel(pageId: string, level: NotifyLevel) {
  queryClient.setQueryData<Notify>(inboxKeys.follow(pageId), { following: level === "all", level });
  await settle(api(`inbox/follow/${pageId}`, { method: "PUT", body: { level } }));
}

// ---------------------------------------------------------------------------
// Acting on a notification without leaving the Inbox

const blockId = () => (crypto.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);

/** Reply in a comment thread (plain text; "@Full Name" mentions that person, as for agents). */
export function replyToThread(pageId: string, threadId: string, text: string) {
  const body = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({
      id: blockId(),
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text: p, styles: {} }],
      children: [],
    }));
  return api(`pages/${pageId}/threads/${threadId}/comments`, { body: { comment: { body } } });
}

export function reactToComment(pageId: string, threadId: string, commentId: string, emoji: string, on = true) {
  const base = `pages/${pageId}/threads/${threadId}/comments/${commentId}/reactions`;
  return on ? api(base, { body: { emoji } }) : api(`${base}/${encodeURIComponent(emoji)}`, { method: "DELETE" });
}

/** Approve (at a level) or decline a request for access to a page. */
export function answerAccessRequest(requestId: string, answer: "approve" | "decline", level?: string) {
  return settle(api<{ ok: boolean; status: string }>(`access-requests/${requestId}/${answer}`, { body: level ? { level } : {} }));
}
