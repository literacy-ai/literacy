// Inbox (notifications) contract between server and web. Keep in sync on both sides.
import type { PageKind } from "./types";

/**
 * mention: @-mentioned in page content. comment_mention: @-mentioned in a comment.
 * reply: a new comment in a thread you wrote in. comment: a new comment on a page you follow.
 * assigned: added to a person property of a database row. shared: a page was shared with you.
 * access_request: someone asked for access to a page you have full access to.
 * reminder: a reminder on a date (an @date in a page, or a row's Date property) went off.
 */
export type InboxType = "mention" | "comment_mention" | "reply" | "comment" | "assigned" | "shared" | "access_request" | "reminder";

/** Inbox type filters. A notification may belong to several (a mention in a comment). */
export type InboxCategory = "access" | "discussions" | "mentions" | "updates";

export const INBOX_CATEGORIES: Record<InboxCategory, { label: string; types: InboxType[] }> = {
  access: { label: "Access", types: ["shared", "access_request"] },
  discussions: { label: "Discussions", types: ["reply", "comment", "comment_mention"] },
  mentions: { label: "Mentions", types: ["mention", "comment_mention"] },
  updates: { label: "Updates", types: ["assigned", "reminder"] },
};

export const isInboxCategory = (v: unknown): v is InboxCategory => typeof v === "string" && Object.hasOwn(INBOX_CATEGORIES, v);

/**
 * "Notify me" on a page: all = every new comment on the page; replies = only
 * replies in threads you wrote in and @mentions of you.
 */
export type NotifyLevel = "all" | "replies";
export const NOTIFY_LABEL: Record<NotifyLevel, string> = { all: "All comments", replies: "Replies and @mentions" };

/** inbox: everything not archived; unread: not archived and unread; archived; all. */
export type InboxView = "inbox" | "unread" | "archived" | "all";

export type InboxActor = { id: string; name: string; avatar: string | null; color: string };

export type InboxItem = {
  id: string;
  type: InboxType;
  actor: InboxActor | null;
  page: { id: string; title: string; icon: string | null; kind: PageKind; path: string };
  /** Block to scroll to (the mention, or the text a comment thread is attached to). */
  blockId: string | null;
  threadId: string | null;
  commentId: string | null;
  /** Mention: the block's text. Comments: the comment. Assigned: the row title. Reminder: the block's text, or the property and date. */
  snippet: string;
  /**
   * Extra details: whether the reader started the thread, the person property and database, the
   * access level. Access requests: the request, the requester's email and how it ended.
   */
  meta: {
    ownThread?: boolean;
    property?: string;
    database?: string;
    level?: string;
    requestId?: string;
    email?: string;
    status?: "pending" | "approved" | "declined";
    /** Reminders: the date as written ("2026-12-20", "15:30" or ""). */
    date?: string;
    time?: string;
  };
  /** The reader may comment on the page (reply and react from the Inbox). */
  canComment?: boolean;
  createdAt: number;
  readAt: number | null;
  archivedAt: number | null;
};

export type InboxList = { items: InboxItem[]; nextCursor: string | null; unread: number };

/** The verb of an item's sentence: "<actor> <verb> <page>" (reminders: "Reminder in <page>"). */
export function inboxVerb(item: Pick<InboxItem, "type" | "meta">): string {
  switch (item.type) {
    case "mention":
      return "mentioned you in";
    case "comment_mention":
      return "mentioned you in a comment in";
    case "reply":
      return item.meta.ownThread ? "replied to your comment in" : "replied in";
    case "comment":
      return "commented in";
    case "assigned":
      return "assigned you to";
    case "shared":
      return "invited you to";
    case "access_request":
      return "requested access to";
    case "reminder":
      return "in";
  }
}

/** Plain-text sentence, e.g. "Maya Chen mentioned you in Launch plan". */
export function inboxText(item: Pick<InboxItem, "type" | "meta" | "actor" | "page">): string {
  if (item.type === "reminder") return `Reminder in ${item.page.title || "Untitled"}`;
  return `${item.actor?.name ?? "Someone"} ${inboxVerb(item)} ${item.page.title || "Untitled"}`;
}
