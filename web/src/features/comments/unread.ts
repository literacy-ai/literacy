// Unread comments of the open page, for the red dot on the top bar's comment icon.
// The comments live in the page's document, which only the editor has; the editor publishes
// "this page has comments you have not seen" here and the top bar reads it.
// "Seen" is remembered per person and page in this browser: opening the comments panel marks
// everything on the page as seen.
import { useSyncExternalStore } from "react";

const unread = new Map<string, boolean>();
const listeners = new Set<() => void>();

export function publishUnread(pageId: string, value: boolean) {
  if ((unread.get(pageId) ?? false) === value) return;
  if (value) unread.set(pageId, true);
  else unread.delete(pageId);
  listeners.forEach((f) => f());
}

export function useUnreadComments(pageId: string | undefined): boolean {
  return useSyncExternalStore(
    (on) => {
      listeners.add(on);
      return () => listeners.delete(on);
    },
    () => (pageId ? unread.get(pageId) ?? false : false),
  );
}

const key = (userId: string, pageId: string) => `lit:comments-seen:${userId}:${pageId}`;

export function seenAt(userId: string, pageId: string): number {
  try {
    return Number(localStorage.getItem(key(userId, pageId))) || 0;
  } catch {
    return 0;
  }
}

export function markSeen(userId: string, pageId: string, at: number) {
  try {
    if (at > seenAt(userId, pageId)) localStorage.setItem(key(userId, pageId), String(at));
  } catch {
    // Private mode without storage: the dot just stays until the page is left.
  }
}
