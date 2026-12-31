// MCP tools for the Inbox (server/features/inbox.ts): agents read and triage the user's
// notifications and follow pages, through the same /api/inbox endpoints the web app uses.
import { z } from "zod";
import { inboxText, type InboxItem, type InboxList } from "../../../shared/inbox.ts";
import { AgentError, PUBLIC_URL } from "./common.ts";
import { pageIdFrom } from "./values.ts";

type Args = Record<string, any>;
type Call = <T = any>(method: string, path: string, body?: unknown) => Promise<T>;
type Tool = (
  name: string,
  config: { title: string; description: string; input?: Record<string, z.ZodTypeAny>; annotations: Record<string, boolean> },
  fn: (a: Args) => Promise<unknown>,
) => void;

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const IDEMPOTENT = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true };

const ids = z.array(z.string()).optional().describe("Notification ids from list_notifications");
const all = z.boolean().optional().describe("Every notification in the inbox (not archived) instead of ids");

function idsOrAll(a: Args) {
  if (a.all) return "all";
  if (Array.isArray(a.ids) && a.ids.length) return a.ids;
  throw new AgentError(400, "Give ids, or all: true");
}

const forAgent = (it: InboxItem) => ({
  id: it.id,
  text: inboxText(it),
  type: it.type,
  unread: !it.readAt,
  archived: !!it.archivedAt,
  actor: it.actor ? { id: it.actor.id, name: it.actor.name } : null,
  page: { id: it.page.id, title: it.page.title || "Untitled", url: `${PUBLIC_URL}/p/${it.page.id}`, path: it.page.path || undefined },
  snippet: it.snippet || undefined,
  blockId: it.blockId ?? undefined,
  threadId: it.threadId ?? undefined,
  details: Object.keys(it.meta).length ? it.meta : undefined,
  createdAt: new Date(it.createdAt).toISOString(),
});

export function inboxTools(tool: Tool, call: Call) {
  tool(
    "list_notifications",
    {
      title: "List notifications",
      description:
        "The user's Inbox, newest first: @mentions in pages and comments, replies to their comments, comments on pages they follow, database rows they were assigned to (person properties), pages shared with them, and requests for access to pages they can share. Each has text like \"Maya mentioned you in Launch plan\", the page, a snippet, and blockId/threadId to find the spot (get_page, list_comments).",
      input: {
        view: z.enum(["inbox", "unread", "archived", "all"]).optional().describe("inbox (default): not archived; unread; archived; all"),
        mentions_only: z.boolean().optional(),
        types: z.array(z.enum(["access", "discussions", "mentions", "updates"])).optional().describe("Only these kinds: access (invites, access requests), discussions (comments, replies), mentions, updates (assignments)"),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().optional().describe("nextCursor from the previous call"),
      },
      annotations: READ,
    },
    async (a) => {
      const q = new URLSearchParams({ view: a.view ?? "inbox", limit: String(a.limit ?? 30) });
      if (a.mentions_only) q.set("mentions", "1");
      if (Array.isArray(a.types) && a.types.length) q.set("types", a.types.join(","));
      if (a.cursor) q.set("cursor", a.cursor);
      const r = await call<InboxList>("GET", `/inbox?${q}`);
      return { unread: r.unread, notifications: r.items.map(forAgent), nextCursor: r.nextCursor ?? undefined };
    },
  );

  tool(
    "mark_notifications_read",
    {
      title: "Mark notifications read",
      description: "Mark notifications as read (or unread with read: false), by ids or all: true for the whole inbox. Returns the new unread count.",
      input: { ids, all, read: z.boolean().optional().describe("Default true") },
      annotations: IDEMPOTENT,
    },
    (a) => call("POST", "/inbox/mark", { ids: idsOrAll(a), read: a.read !== false }),
  );

  tool(
    "archive_notifications",
    {
      title: "Archive notifications",
      description: "Archive notifications (they leave the inbox and count as read), or move them back with archived: false. By ids, or all: true for the whole inbox (only_read: just the read ones).",
      input: { ids, all, only_read: z.boolean().optional(), archived: z.boolean().optional().describe("Default true") },
      annotations: IDEMPOTENT,
    },
    (a) => call("POST", "/inbox/mark", { ids: idsOrAll(a), archived: a.archived !== false, onlyRead: !!a.only_read }),
  );

  tool(
    "follow_page",
    {
      title: "Follow or unfollow a page",
      description:
        "The page's \"Notify me\" setting. Following (\"All comments\") notifies the user of every new comment on it. People follow pages they created or commented on; unfollowing (\"Replies and @mentions\") stops those, but @mentions and replies to their comments still notify.",
      input: { page_id: z.string().describe("Page id (or page URL)"), following: z.boolean() },
      annotations: IDEMPOTENT,
    },
    (a) => call("PUT", `/inbox/follow/${encodeURIComponent(pageIdFrom(a.page_id))}`, { following: !!a.following }),
  );
}
