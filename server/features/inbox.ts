// Inbox: notifications for @mentions, comments, person assignments and page invites
// (reminders are sent by server/features/reminders.ts, through notifyMany).
//
// Triggers run on the server, so edits made by AI agents (MCP or REST) notify people too:
// - Page content and comments: a Hocuspocus extension (inboxCollab) compares each stored document
//   with the last state it saw (inbox_state). Only mentions and comments that are new since then
//   notify, so re-saves, rewrites and moved blocks never notify twice. An edited comment notifies
//   only people newly @mentioned in it; a deleted comment (or thread) takes its notifications along.
// - Person properties: "rows" change events, compared with the last values seen (inbox_rows).
// - Invites: the "shared" change event of the sharing feature.
// Visibility is checked when a notification is created and again when it is listed.
//
// Concurrency: each page's comparison runs under a lock on that page, each database's rows
// under a lock on that database, and the same notification (user + dedupe key) is stored at
// most once (a unique index), so saves and events handled at the same time (or by several
// servers) never notify twice or lose a baseline.
import { createHash } from "node:crypto";
import { Router } from "express";
import * as Y from "yjs";
import type { Extension, afterLoadDocumentPayload, afterStoreDocumentPayload, onChangePayload } from "@hocuspocus/server";
import {
  atLeast,
  currentWorkspace,
  getPage,
  getPages,
  getUsers,
  json,
  levelsForUsers,
  listUsersFor,
  loadChains,
  lock,
  newId,
  pageAccess,
  q,
  tx,
  type ChainNode,
} from "../db.ts";
import { emit, onEmit } from "../events.ts";
import { loadYDoc, contentRefs } from "../content.ts";
import { getSchema } from "./databases.ts";
import { activeTasks } from "../../shared/tasks.ts";
import { withoutMuted } from "./settings.ts";
import { pushNotifications } from "./push.ts";
import { DOC_FRAGMENT, THREADS_MAP } from "../../shared/schema.ts";
import { dateLabel } from "../../shared/blocks.ts";
import {
  INBOX_CATEGORIES,
  isInboxCategory,
  type InboxActor,
  type InboxCategory,
  type InboxItem,
  type InboxList,
  type InboxType,
  type InboxView,
  type NotifyLevel,
} from "../../shared/inbox.ts";
import type { Page, User } from "../../shared/types.ts";

// ---------------------------------------------------------------------------
// Creating notifications

export type NewNotification = {
  userId: string;
  actorId: string | null;
  type: InboxType;
  pageId: string;
  blockId?: string | null;
  threadId?: string | null;
  commentId?: string | null;
  snippet?: string;
  meta?: InboxItem["meta"];
  /** Same user + same key = the same event: never stored twice. */
  dedupe?: string | null;
  createdAt?: number;
};

const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * Store notifications and tell the recipients' browsers. Never for your own actions or pages
 * the recipient can't see (or that are gone or in the trash). Three queries for any number.
 */
export async function notifyMany(list: NewNotification[]): Promise<number> {
  const seen = new Set<string>();
  const cand = list.filter((n) => {
    if (!n.userId || n.userId === n.actorId) return false;
    if (n.dedupe) {
      const k = `${n.userId}\n${n.dedupe}`;
      if (seen.has(k)) return false;
      seen.add(k);
    }
    return true;
  });
  if (!cand.length) return 0;
  const pageIds = [...new Set(cand.map((n) => n.pageId))];
  const [pages, level] = await Promise.all([getPages(pageIds), levelsForUsers(pageIds, [...new Set(cand.map((n) => n.userId))])]);
  // No level also covers a recipient who does not exist (anymore).
  // Kinds the recipient turned off in Settings > Notifications are not stored (withoutMuted).
  const ok = (await withoutMuted(cand)).filter((n) => {
    const p = pages.get(n.pageId);
    return !!p && !p.deletedAt && !!level(n.pageId, n.userId);
  });
  if (!ok.length) return 0;
  const now = Date.now();
  const ids = ok.map(() => newId());
  const stored = await q.all<{ id: string; user_id: string }>(
    `INSERT INTO notifications (id, user_id, workspace_id, actor_id, type, page_id, block_id, thread_id, comment_id, snippet, meta, dedupe, created_at)
     SELECT t.id, t.user_id, p.workspace_id, t.actor_id, t.type, t.page_id, t.block_id, t.thread_id, t.comment_id, t.snippet, t.meta::jsonb, t.dedupe, t.created_at
     FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::bigint[])
       AS t(id, user_id, actor_id, type, page_id, block_id, thread_id, comment_id, snippet, meta, dedupe, created_at)
     JOIN pages p ON p.id = t.page_id
     ON CONFLICT (user_id, dedupe) DO NOTHING
     RETURNING id, user_id`,
    [
      ids,
      ok.map((n) => n.userId),
      ok.map((n) => n.actorId),
      ok.map((n) => n.type),
      ok.map((n) => n.pageId),
      ok.map((n) => n.blockId ?? null),
      ok.map((n) => n.threadId ?? null),
      ok.map((n) => n.commentId ?? null),
      ok.map((n) => clip((n.snippet ?? "").trim())),
      ok.map((n) => json(n.meta ?? {})),
      ok.map((n) => n.dedupe ?? null),
      ok.map((n) => n.createdAt ?? now),
    ],
  );
  const to = stored.map((r) => r.user_id);
  for (const userId of new Set(to)) emit({ type: "inbox", userId });
  // Also as a system notification, on browsers where the person turned them on.
  const byId = new Map(ok.map((n, i) => [ids[i], n]));
  pushNotifications(
    stored.map((r) => {
      const n = byId.get(r.id)!;
      return { id: r.id, userId: r.user_id, actorId: n.actorId, type: n.type, pageId: n.pageId, blockId: n.blockId ?? null, threadId: n.threadId ?? null, snippet: clip((n.snippet ?? "").trim()), meta: n.meta ?? {} };
    }),
  );
  return to.length;
}

// ---------------------------------------------------------------------------
// Reading a page's Y.Doc: person mentions, comment anchors and threads

type MentionRef = { user: string; block: string; key: string };
type CommentInfo = { id: string; userId: string; deleted: boolean; body: unknown };
type ThreadInfo = { id: string; deleted: boolean; comments: CommentInfo[] };
type Scan = { mentions: MentionRef[]; anchors: Map<string, string>; threads: ThreadInfo[]; pageRefs: Set<string> };

const isCommentKey = (k: string) => k === "comment" || k.startsWith("comment--");

function readThreads(doc: Y.Doc): ThreadInfo[] {
  const out: ThreadInfo[] = [];
  doc.getMap(THREADS_MAP).forEach((t, id) => {
    if (!(t instanceof Y.Map)) return;
    const list = t.get("comments");
    const comments = (list instanceof Y.Array ? list.toArray() : [])
      .filter((c): c is Y.Map<any> => c instanceof Y.Map)
      .map((c) => ({ id: String(c.get("id") ?? ""), userId: String(c.get("userId") ?? ""), deleted: !!c.get("deletedAt"), body: c.get("body") }));
    out.push({ id, deleted: !!t.get("deletedAt"), comments });
  });
  return out;
}

/** Read-only walk of the document (never converts the live doc). */
function scanDoc(doc: Y.Doc): Scan {
  const mentions: MentionRef[] = [];
  const anchors = new Map<string, string>();
  const pageRefs = new Set<string>();
  const walk = (node: Y.XmlFragment | Y.XmlElement, block: string) => {
    for (const c of node.toArray()) {
      if (c instanceof Y.XmlText) {
        for (const d of c.toDelta() as { attributes?: Record<string, any> }[]) {
          for (const [k, v] of Object.entries(d.attributes ?? {})) {
            if (isCommentKey(k) && v?.threadId && !v.orphan && !anchors.has(v.threadId)) anchors.set(v.threadId, block);
          }
        }
      } else if (c instanceof Y.XmlElement) {
        if (c.nodeName === "mention") {
          const user = c.getAttribute("user");
          const id = (c as any)._item?.id as { client: number; clock: number } | undefined;
          if (typeof user === "string" && user) mentions.push({ user, block, key: id ? `${id.client}:${id.clock}` : "" });
        } else {
          if (c.nodeName === "pageMention") {
            const pid = c.getAttribute("pageId");
            if (typeof pid === "string" && pid) pageRefs.add(pid);
          }
          walk(c, c.nodeName === "blockContainer" ? String(c.getAttribute("id") ?? block) : block);
        }
      }
    }
  };
  walk(doc.getXmlFragment(DOC_FRAGMENT), "");
  return { mentions, anchors, threads: readThreads(doc), pageRefs };
}

/** Names of people and titles of pages as a recipient may see them, loaded beforehand (snippets are built synchronously). */
type Names = { user: (id: unknown) => string; known: (id: string) => boolean; pageTitle: (pageId: string, viewer: string) => string };

async function loadNames(pageIds: Iterable<string>, userIds: Iterable<string>, viewers: Iterable<string>): Promise<Names> {
  const pids = [...new Set(pageIds)].filter(Boolean);
  const [users, pages, level] = await Promise.all([
    getUsers([...new Set(userIds)]),
    getPages(pids),
    levelsForUsers(pids, [...new Set(viewers)].filter(Boolean)),
  ]);
  return {
    user: (id) => (typeof id === "string" && users.get(id)?.name) || "Unknown user",
    known: (id) => users.has(id),
    pageTitle: (pageId, viewer) => {
      const p = pageId ? pages.get(pageId) : null;
      return p && !p.deletedAt && viewer && level(pageId, viewer) ? p.title || "Untitled" : "Deleted page";
    },
  };
}

/** Text of a block's own content (not its children), with mentions as "@Name". */
function blockText(doc: Y.Doc, blockId: string, viewer: string, names: Names): string {
  const find = (node: Y.XmlFragment | Y.XmlElement): Y.XmlElement | null => {
    for (const c of node.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue;
      if (c.nodeName === "blockContainer" && c.getAttribute("id") === blockId) return c;
      const hit = find(c);
      if (hit) return hit;
    }
    return null;
  };
  const text = (el: Y.XmlElement): string => {
    let out = "";
    for (const c of el.toArray()) {
      if (c instanceof Y.XmlText) out += (c.toDelta() as { insert: unknown }[]).map((d) => (typeof d.insert === "string" ? d.insert : "")).join("");
      else if (c instanceof Y.XmlElement) {
        if (c.nodeName === "mention") out += `@${names.user(c.getAttribute("user"))}`;
        else if (c.nodeName === "pageMention") out += names.pageTitle(String(c.getAttribute("pageId") ?? ""), viewer);
        else if (c.nodeName === "dateMention") out += `@${dateLabel(String(c.getAttribute("date") ?? ""), String(c.getAttribute("time") ?? ""), null)}`;
        else if (c.nodeName !== "blockGroup") {
          const t = text(c);
          out += out && t ? ` ${t}` : t;
        }
      }
    }
    return out;
  };
  const block = blockId ? find(doc.getXmlFragment(DOC_FRAGMENT)) : null;
  return block ? text(block).replace(/\s+/g, " ").trim() : "";
}

/**
 * A block's text as each reader may see it (people's names, titles of pages they can open), for
 * notifications about the block (reminders). Two queries.
 */
export async function blockSnippets(doc: Y.Doc, blockId: string, viewers: string[]): Promise<Map<string, string>> {
  const scan = scanDoc(doc);
  const names = await loadNames(scan.pageRefs, scan.mentions.map((m) => m.user), viewers);
  return new Map(viewers.map((v) => [v, blockText(doc, blockId, v, names)]));
}

/** Plain text of BlockNote JSON (comment bodies). */
function jsonText(blocks: unknown, viewer: string, names: Pick<Names, "user" | "pageTitle">): string {
  const inline = (content: any): string => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((c: any) => {
        if (c?.type === "text") return String(c.text ?? "");
        if (c?.type === "link") return inline(c.content);
        if (c?.type === "mention") return `@${names.user(c.props?.user)}`;
        if (c?.type === "pageMention") return names.pageTitle(String(c.props?.pageId ?? ""), viewer);
        return "";
      })
      .join("");
  };
  const out: string[] = [];
  const walk = (bs: unknown) => {
    if (!Array.isArray(bs)) return;
    for (const b of bs) {
      const t = inline(b?.content);
      if (t) out.push(t);
      walk(b?.children);
    }
  };
  walk(blocks);
  return out.join("\n");
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The people who can be @-mentioned on a page, as `viewerId` may see them: everyone who can
 * see the page. The one place that decides it: the @ menus in the editor and in comments use
 * it (GET /api/inbox/mentionable/:pageId), and so does "@Full Name" typed in a comment.
 * Two queries.
 */
export async function mentionableUsers(page: Page, viewerId: string): Promise<User[]> {
  const users = await listUsersFor(viewerId, page.workspaceId);
  const level = await levelsForUsers(
    [page.id],
    users.map((u) => u.id),
  );
  return users.filter((u) => level(page.id, u.id));
}

/**
 * People @-mentioned in a comment: mention nodes, or "@Full Name" typed as text (agents write
 * plain text). `users`: the people whose names count (see mentionableUsers).
 */
export function commentMentions(body: unknown, users: Pick<User, "id" | "name">[]): Set<string> {
  const ids = new Set<string>();
  const walk = (v: any) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    if (v.type === "mention" && typeof v.props?.user === "string") ids.add(v.props.user);
    walk(v.content);
    walk(v.children);
  };
  walk(body);
  const byId = new Map(users.map((u) => [u.id, u.name]));
  let text = jsonText(body, "", { user: (id) => (typeof id === "string" && byId.get(id)) || "Unknown user", pageTitle: () => "Deleted page" });
  if (!text.includes("@")) return ids;
  // Longest names first, so "@Maya Chen" is Maya Chen and not a "Maya".
  for (const u of [...users].sort((a, b) => b.name.length - a.name.length)) {
    const name = u.name.trim();
    if (!name) continue;
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_@])@${escapeRe(name)}(?![\\p{L}\\p{N}_])`, "giu");
    text = text.replace(re, (_m, pre: string) => {
      ids.add(u.id);
      return `${pre} `;
    });
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Which Yjs client made a change: maps each document's client ids to the signed-in user
// whose connection sent them, so a new mention is credited to whoever typed it.

const clientUsers = new Map<string, { user: string; at: number }>();

function rememberClients(doc: string, update: Uint8Array, user: string) {
  let meta: { to: Map<number, number> };
  try {
    meta = Y.parseUpdateMeta(update);
  } catch {
    return;
  }
  const now = Date.now();
  for (const client of meta.to.keys()) clientUsers.set(`${doc}:${client}`, { user, at: now });
  if (clientUsers.size > 50_000) {
    for (const [k, v] of clientUsers) if (now - v.at > 60 * 60_000) clientUsers.delete(k);
  }
}

// ---------------------------------------------------------------------------
// Page state: what the inbox last saw of each page

/**
 * What the inbox saw of a comment: its id, a hash of its body (h), everyone ever @mentioned in it
 * (m) and whether it was deleted (d). States written before edits and deletions counted hold bare ids.
 */
type SeenComment = { id: string; h?: string; m?: string[]; d?: 1 };
type State = { mentions: MentionRef[]; comments: (string | SeenComment)[] };

async function loadState(pageId: string): Promise<State | null> {
  return q.maybe<State>("SELECT mentions, comments FROM inbox_state WHERE page_id = $1", [pageId]);
}

const seenById = (state: State): Map<string, SeenComment> =>
  new Map(state.comments.map((c) => (typeof c === "string" ? [c, { id: c }] : [c.id, c])));

const stateParams = (pageId: string, scan: Scan, comments: SeenComment[]) => [pageId, json(scan.mentions), json(comments)];

async function saveState(pageId: string, scan: Scan, comments: SeenComment[]) {
  await q.run(
    `INSERT INTO inbox_state (page_id, mentions, comments) VALUES ($1, $2, $3)
     ON CONFLICT (page_id) DO UPDATE SET mentions = EXCLUDED.mentions, comments = EXCLUDED.comments`,
    stateParams(pageId, scan, comments),
  );
}

const bodyHash = (body: unknown) => createHash("sha1").update(JSON.stringify(body ?? null)).digest("base64url").slice(0, 16);

/** "@" right before a letter in a comment's text (mention nodes left out): it may name someone, so the page's people are needed. */
const mayNameSomeone = (body: unknown) => /@[\p{L}\p{N}]/u.test(jsonText(body, "", { user: () => " ", pageTitle: () => "" }));

type PagePeople = () => Promise<Pick<User, "id" | "name">[]>;

/** The people whose "@Full Name" counts on a page (see mentionableUsers), loaded once, when first asked for. */
function pagePeople(page: () => Promise<Page | null>, fallbackActor: string | null): PagePeople {
  let p: Promise<Pick<User, "id" | "name">[]> | null = null;
  return () =>
    (p ??= page().then((pg) => (pg ? mentionableUsers(pg, pg.createdBy ?? fallbackActor ?? "") : []))); // only names are used
}

const liveComments = (scan: Scan) => scan.threads.flatMap((t) => (t.deleted ? [] : t.comments.map((c, i) => ({ t, c, i })).filter(({ c }) => c.id && !c.deleted)));

/**
 * The comments as the inbox saves them, and the comments edited since `prev` with the people
 * newly @mentioned in them. Mentions are worked out only for comments whose body changed.
 */
async function seeComments(
  scan: Scan,
  prev: Map<string, SeenComment> | null,
  people: PagePeople,
): Promise<{ seen: SeenComment[]; edited: { t: ThreadInfo; c: CommentInfo; added: string[] }[] }> {
  const seen: SeenComment[] = [];
  const edited: { t: ThreadInfo; c: CommentInfo; added: string[] }[] = [];
  for (const t of scan.threads) {
    for (const c of t.comments) {
      if (!c.id) continue;
      if (t.deleted || c.deleted) {
        seen.push({ id: c.id, d: 1 });
        continue;
      }
      const h = bodyHash(c.body);
      const old = prev?.get(c.id);
      if (old?.h === h && old.m) {
        seen.push(old);
        continue;
      }
      const now = commentMentions(c.body, mayNameSomeone(c.body) ? await people() : []);
      const before = new Set(old?.m ?? []);
      // Edited: seen before with another body. An entry without a hash only sets the baseline.
      if (old?.h && !old.d) {
        const added = [...now].filter((u) => !before.has(u));
        if (added.length) edited.push({ t, c, added });
      }
      seen.push({ id: c.id, h, m: [...new Set([...before, ...now])] });
    }
  }
  return { seen, edited };
}

/** Deleted comments: the notifications they created go too, and the recipients' Inbox and badge update. */
async function forgetComments(pageId: string, ids: string[]) {
  if (!ids.length) return;
  const users = await q.values<string>("DELETE FROM notifications WHERE page_id = $1 AND comment_id = ANY($2::text[]) RETURNING user_id", [pageId, ids]);
  for (const userId of new Set(users)) emit({ type: "inbox", userId });
}

/** Who follows a page: its creator and everyone who commented on it, unless they unfollowed; plus explicit follows. */
async function followers(page: Page, threads: ThreadInfo[]): Promise<Set<string>> {
  const set = new Set<string>();
  if (page.createdBy) set.add(page.createdBy);
  for (const t of threads) for (const c of t.comments) if (!c.deleted && c.userId) set.add(c.userId);
  const explicit = await q.all<{ user_id: string; following: boolean }>("SELECT user_id, following FROM inbox_follows WHERE page_id = $1", [page.id]);
  for (const e of explicit) {
    if (e.following) set.add(e.user_id);
    else set.delete(e.user_id);
  }
  return set;
}

async function isFollowing(page: Page, userId: string): Promise<boolean> {
  return (await followers(page, readThreads(await loadYDoc(page.id)))).has(userId);
}

// Baselines being written for documents just loaded (see afterLoadDocument).
const baselines = new Map<string, Promise<void>>();

/** Compare a stored document with what the inbox last saw and notify about new mentions and comments. */
async function processDoc(pageId: string, doc: Y.Doc, fallbackActor: string | null) {
  // The document as stored, before anything else can change it.
  const scan = scanDoc(doc);
  await baselines.get(pageId);
  // Saves of the same page take turns: each compares with the state the previous one left.
  await tx(async () => {
    await lock("inbox", pageId);
    const page = await getPage(pageId);
    if (!page) return;
    const prev = await loadState(pageId);
    const prevComments = prev ? seenById(prev) : null;
    const people = pagePeople(async () => page, fallbackActor);
    const { seen: seenNow, edited } = await seeComments(scan, prevComments, people);
    await saveState(pageId, scan, seenNow);
    // No earlier state (content written outside the editor, e.g. an import): this is the baseline.
    if (!prev || !prevComments) return;

    // Comments deleted (or their thread) since: their notifications go, wherever the deletion came
    // from (the editor, the REST API, agents: all of them change this document).
    const live = new Set(liveComments(scan).map(({ c }) => c.id));
    await forgetComments(
      pageId,
      [...prevComments.values()].filter((c) => !c.d && !live.has(c.id)).map((c) => c.id),
    );
    if (page.deletedAt || page.isTemplate) return;

    // Mentions: someone is notified when they are mentioned more often than before. Comparing counts
    // (not node ids) means moving or rewriting a block with a mention does not notify again.
    const mentioned: { user: string; fresh: MentionRef; actor: string | null }[] = [];
    const before = new Map<string, MentionRef[]>();
    for (const m of prev.mentions) before.set(m.user, [...(before.get(m.user) ?? []), m]);
    const after = new Map<string, MentionRef[]>();
    for (const m of scan.mentions) after.set(m.user, [...(after.get(m.user) ?? []), m]);
    for (const [user, list] of after) {
      const old = before.get(user) ?? [];
      if (list.length <= old.length) continue;
      const oldKeys = new Set(old.map((m) => m.key));
      const fresh = list.find((m) => !oldKeys.has(m.key)) ?? list[list.length - 1];
      const client = fresh.key.split(":")[0];
      mentioned.push({ user, fresh, actor: clientUsers.get(`${pageId}:${client}`)?.user ?? fallbackActor });
    }

    // Comments: every comment not seen before notifies people mentioned in it, everyone who wrote
    // earlier in its thread, and the page's followers (one notification per person, the most specific).
    const fresh = liveComments(scan).filter(({ c }) => !prevComments.has(c.id));
    const commented: { t: ThreadInfo; c: CommentInfo; to: Map<string, { type: InboxType; ownThread?: boolean }>; dedupe?: string }[] = [];
    // Edited comments: people @mentioned in the edit and never before in that comment, once each
    // (and not when a mention of them in it was already notified, e.g. from a state without hashes).
    if (edited.length) {
      const told = await q.all<{ user_id: string; comment_id: string }>(
        "SELECT user_id, comment_id FROM notifications WHERE page_id = $1 AND type = 'comment_mention' AND comment_id = ANY($2::text[])",
        [pageId, edited.map(({ c }) => c.id)],
      );
      const has = new Set(told.map((r) => `${r.user_id}\n${r.comment_id}`));
      for (const { t, c, added } of edited) {
        const to = new Map(added.filter((u) => !has.has(`${u}\n${c.id}`)).map((u) => [u, { type: "comment_mention" as InboxType }]));
        if (to.size) commented.push({ t, c, to, dedupe: `cm:${c.id}` });
      }
    }
    if (fresh.length) {
      const [follow, users] = await Promise.all([followers(page, scan.threads), people()]);
      for (const { t, c, i } of fresh) {
        const starter = t.comments[0]?.userId;
        const to = new Map<string, { type: InboxType; ownThread?: boolean }>();
        for (const u of commentMentions(c.body, users)) to.set(u, { type: "comment_mention" });
        for (const e of t.comments.slice(0, i)) {
          if (!e.deleted && e.userId && !to.has(e.userId)) to.set(e.userId, { type: "reply", ownThread: e.userId === starter });
        }
        for (const u of follow) if (!to.has(u)) to.set(u, { type: "comment" });
        commented.push({ t, c, to });
      }
    }
    if (!mentioned.length && !commented.length) return;

    // Names for the snippets, as each recipient may see them: loaded once for all.
    const pageRefs = new Set(scan.pageRefs);
    const userRefs = new Set(scan.mentions.map((m) => m.user));
    for (const { c } of commented) {
      const refs = contentRefs(c.body);
      refs.pages.forEach((id) => pageRefs.add(id));
      refs.users.forEach((id) => userRefs.add(id));
      if (c.userId) userRefs.add(c.userId);
    }
    const viewers = [...mentioned.map((m) => m.user), ...commented.flatMap(({ to }) => [...to.keys()])];
    const names = await loadNames(pageRefs, userRefs, viewers);

    const out: NewNotification[] = mentioned.map(({ user, fresh: m, actor }) => ({
      userId: user,
      actorId: actor,
      type: "mention",
      pageId,
      blockId: m.block || null,
      snippet: blockText(doc, m.block, user, names),
      dedupe: m.key ? `m:${pageId}:${m.key}` : null,
    }));
    for (const { t, c, to, dedupe } of commented) {
      const author = c.userId && names.known(c.userId) ? c.userId : fallbackActor;
      for (const [u, r] of to) {
        out.push({
          userId: u,
          actorId: author,
          type: r.type,
          pageId,
          blockId: scan.anchors.get(t.id) ?? null,
          threadId: t.id,
          commentId: c.id,
          snippet: jsonText(c.body, u, names).replace(/\s+/g, " "),
          meta: r.ownThread ? { ownThread: true } : {},
          dedupe: dedupe ?? `c:${c.id}`,
        });
      }
    }
    await notifyMany(out);
  });
}

/**
 * First time the inbox sees a page: what is already there is not new. The document is read at
 * once, before any await: an edit can arrive right after the load (an agent's write), and it
 * must count as new. Nothing changes when the inbox has seen the page before. The page's people
 * are loaded only when a comment may name someone as text ("@Full Name").
 */
export async function baseline(pageId: string, doc: Y.Doc): Promise<void> {
  const scan = scanDoc(doc);
  const { seen } = await seeComments(scan, null, pagePeople(() => getPage(pageId), null));
  const params = stateParams(pageId, scan, seen);
  await q.run(
    `INSERT INTO inbox_state (page_id, mentions, comments) SELECT id, $2, $3 FROM pages WHERE id = $1
     ON CONFLICT (page_id) DO NOTHING`,
    params,
  );
}

/** Hocuspocus hooks. Add to the collab server's extensions. */
export const inboxCollab: Extension = {
  extensionName: "inbox",
  async onChange({ documentName, update, context }: onChangePayload) {
    const user = (context as { user?: User } | undefined)?.user?.id;
    if (user) rememberClients(documentName, update, user);
  },
  async afterLoadDocument({ documentName, document }: afterLoadDocumentPayload) {
    // Not awaited: opening a page never waits for the inbox. A save of this page waits for it
    // (processDoc), so the baseline is always what was there before the first edit.
    const p = baseline(documentName, document)
      .catch((e) => console.error("inbox: could not read", documentName, e))
      .finally(() => {
        if (baselines.get(documentName) === p) baselines.delete(documentName);
      });
    baselines.set(documentName, p);
  },
  async afterStoreDocument({ documentName, document, lastContext }: afterStoreDocumentPayload) {
    try {
      await processDoc(documentName, document, (lastContext as { user?: User } | undefined)?.user?.id ?? null);
    } catch (e) {
      console.error("inbox: processing failed for", documentName, e);
    }
  },
};

// ---------------------------------------------------------------------------
// Person properties: "rows" events carry the rows as saved; compare with the last values seen.

type People = Record<string, string[]>;

function peopleOf(row: Pick<Page, "props">, personProps: string[]): People {
  const out: People = {};
  for (const id of personProps) {
    const v = row.props?.[id];
    if (Array.isArray(v) && v.length) out[id] = v.filter((x): x is string => typeof x === "string");
  }
  return out;
}

/**
 * Remember current values for rows the inbox has not seen yet (existing data, imports,
 * duplicates). One statement for every database (or the one given); rows that have a
 * baseline already are left alone.
 */
async function baselineRows(databaseId?: string) {
  await tx(async () => {
    if (databaseId) await lock("inbox-rows", databaseId);
    await q.run(
      `INSERT INTO inbox_rows (row_id, people)
       SELECT p.id, COALESCE((
         SELECT jsonb_object_agg(prop->>'id', (
           SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(p.props->(prop->>'id')) e WHERE jsonb_typeof(e) = 'string'))
         FROM jsonb_array_elements(d.properties) prop
         WHERE prop->>'type' = 'person' AND jsonb_typeof(p.props->(prop->>'id')) = 'array' AND jsonb_array_length(p.props->(prop->>'id')) > 0
       ), '{}'::jsonb)
       FROM pages p JOIN databases d ON d.page_id = p.database_id
       WHERE ($1::text IS NULL OR p.database_id = $1) AND NOT EXISTS (SELECT 1 FROM inbox_rows r WHERE r.row_id = p.id)
       ON CONFLICT (row_id) DO NOTHING`,
      [databaseId ?? null],
    );
    await q.run(
      databaseId
        ? "DELETE FROM inbox_row_initial i USING pages p WHERE p.id = i.row_id AND p.database_id = $1 AND EXISTS (SELECT 1 FROM inbox_rows r WHERE r.row_id = i.row_id)"
        : "DELETE FROM inbox_row_initial i WHERE EXISTS (SELECT 1 FROM inbox_rows r WHERE r.row_id = i.row_id)",
      databaseId ? [databaseId] : [],
    );
  });
}

async function onRows(databaseId: string, rows: Page[]) {
  // The same row twice in one event: its last version counts.
  const byId = new Map(rows.filter((r) => !r.deletedAt).map((r) => [r.id, r]));
  if (!byId.size) return;
  // Changes to one database's rows take turns: each compares with what the previous one saved.
  await tx(async () => {
    await lock("inbox-rows", databaseId);
    const ids = [...byId.keys()];
    const [schema, database, state] = await Promise.all([
      getSchema(databaseId),
      getPage(databaseId),
      q.all<{ id: string; people: People | null; initial: Record<string, unknown> | null }>(
        `SELECT p.id, r.people, i.props AS initial FROM pages p
         LEFT JOIN inbox_rows r ON r.row_id = p.id LEFT JOIN inbox_row_initial i ON i.row_id = p.id
         WHERE p.id = ANY($1::text[])`,
        [ids],
      ),
    ]);
    const person = (schema?.properties ?? []).filter((p) => p.type === "person");
    const personIds = person.map((p) => p.id);
    // In a task database only the Assignee property assigns: Reviewer or Attendees columns don't notify.
    const tasks = activeTasks(schema);
    const assigning = tasks ? person.filter((p) => p.id === tasks.assignee) : person;
    const save: { id: string; people: People }[] = [];
    const out: NewNotification[] = [];
    // Rows that no longer exist are skipped.
    for (const s of state) {
      const row = byId.get(s.id)!;
      const cur = peopleOf(row, personIds);
      // A row the inbox has not seen yet: a brand new row notifies its assignees; an older one
      // (sample content, an import) is compared with how it started; failing that it is a baseline.
      const fresh = row.createdAt === row.updatedAt && Date.now() - row.createdAt < 60_000;
      const prev: People = s.people ?? (fresh ? {} : s.initial ? peopleOf({ props: s.initial as Page["props"] }, personIds) : cur);
      save.push({ id: s.id, people: cur });
      if (row.isTemplate) continue;
      const done = new Set<string>();
      for (const p of assigning) {
        const old = new Set(prev[p.id] ?? []);
        for (const u of cur[p.id] ?? []) {
          if (old.has(u) || done.has(u)) continue;
          done.add(u);
          out.push({
            userId: u,
            actorId: row.updatedBy ?? row.createdBy,
            type: "assigned",
            pageId: row.id,
            snippet: row.title || "Untitled",
            meta: { property: p.name, database: database?.title || "Untitled database" },
          });
        }
      }
    }
    if (!save.length) return;
    await q.run(
      `INSERT INTO inbox_rows (row_id, people) SELECT r, p::jsonb FROM unnest($1::text[], $2::text[]) AS t(r, p)
       ON CONFLICT (row_id) DO UPDATE SET people = EXCLUDED.people`,
      [save.map((s) => s.id), save.map((s) => json(s.people))],
    );
    await q.run("DELETE FROM inbox_row_initial WHERE row_id = ANY($1::text[])", [save.map((s) => s.id)]);
    await notifyMany(out);
  });
}

// ---------------------------------------------------------------------------
// Invites: the sharing feature emits { type: "shared", pageId, userId, email, level, by }.

async function inviteNotify(userId: string, pageId: string, by: string | null, level: string | null, at = Date.now()) {
  await tx(async () => {
    // Invites of one person to one page take turns, so a repeat never adds a second one.
    await lock("inbox-invite", userId, pageId);
    // A repeat (e.g. the access level changed) refreshes an unread invite instead of adding another.
    const open = await q.value<string>(
      "SELECT id FROM notifications WHERE user_id = $1 AND page_id = $2 AND type = 'shared' AND read_at IS NULL AND archived_at IS NULL LIMIT 1",
      [userId, pageId],
    );
    if (open) {
      await q.run("UPDATE notifications SET actor_id = $1, meta = $2, created_at = $3 WHERE id = $4", [by, json(level ? { level } : {}), at, open]);
      emit({ type: "inbox", userId });
      return;
    }
    await notifyMany([{ userId, actorId: by, type: "shared", pageId, snippet: "", meta: level ? { level } : {}, createdAt: at }]);
  });
}

/** Invites sent to an email before that person ever signed in become notifications on their first visit. */
async function claimInvites(user: User) {
  // Usually there are none: one indexed read.
  if (!(await q.value("SELECT 1 FROM inbox_invites WHERE email = lower($1) LIMIT 1", [user.email]))) return;
  await tx(async () => {
    // Taken once: a second request at the same time finds them gone.
    const rows = await q.all<{ page_id: string; actor_id: string | null; level: string | null; created_at: number }>(
      "DELETE FROM inbox_invites WHERE email = lower($1) RETURNING page_id, actor_id, level, created_at",
      [user.email],
    );
    for (const r of rows) await inviteNotify(user.id, r.page_id, r.actor_id, r.level, r.created_at);
  });
}

// ---------------------------------------------------------------------------
// Access requests (server/features/sharing.ts): the people who can share the page are asked.

/** Tell `to` that `requesterId` asked for access to a page. A repeat of the same request (same `at`) is stored once. */
export async function notifyAccessRequest(
  to: string[],
  req: { id: string; pageId: string; requesterId: string; email: string; level: string; at: number },
): Promise<number> {
  return notifyMany(
    to.map((userId) => ({
      userId,
      actorId: req.requesterId,
      type: "access_request" as const,
      pageId: req.pageId,
      meta: { requestId: req.id, email: req.email, level: req.level, status: "pending" as const },
      dedupe: `ar:${req.id}:${req.at}`,
      createdAt: req.at,
    })),
  );
}

/** A request was approved or declined: every notification about it shows how it ended (and counts as read). */
export async function resolveAccessRequestNotifications(requestId: string, status: "approved" | "declined", level?: string) {
  const users = await q.values<string>(
    `UPDATE notifications SET meta = meta || $2::jsonb, read_at = COALESCE(read_at, $3)
     WHERE type = 'access_request' AND meta->>'requestId' = $1 AND meta->>'status' = 'pending'
     RETURNING user_id`,
    [requestId, json(level ? { status, level } : { status }), Date.now()],
  );
  for (const userId of new Set(users)) emit({ type: "inbox", userId });
}

onEmit(async (msg) => {
  try {
    if (msg.type === "rows") await onRows(msg.databaseId, msg.rows);
    else if (msg.type === "database") await baselineRows(msg.id);
    else if (msg.type === "shared") {
      const raw = msg as { pageId: string; userId?: string | null; email?: string | null; level?: string | null; by?: unknown };
      const by = typeof raw.by === "string" ? raw.by : ((raw.by as { id?: string } | null)?.id ?? null);
      if (raw.userId) await inviteNotify(raw.userId, raw.pageId, by, raw.level ?? null);
      else if (raw.email) {
        await q.run(
          `INSERT INTO inbox_invites (email, page_id, actor_id, level, created_at) SELECT lower($1), id, $3, $4, $5 FROM pages WHERE id = $2
           ON CONFLICT (email, page_id) DO UPDATE SET actor_id = EXCLUDED.actor_id, level = EXCLUDED.level, created_at = EXCLUDED.created_at`,
          [raw.email, raw.pageId, by, raw.level ?? null, Date.now()],
        );
      }
    }
  } catch (e) {
    console.error("inbox: event handling failed", e);
  }
});

// Rows the inbox has no baseline for yet (they existed before it, or before inbox_row_initial):
// their current assignees are not new. Only missing rows are written, so this is cheap.
baselineRows().catch((e) => console.error("inbox: baseline failed", e));

// ---------------------------------------------------------------------------
// Listing

type Row = {
  id: string;
  user_id: string;
  actor_id: string | null;
  type: InboxType;
  page_id: string;
  block_id: string | null;
  thread_id: string | null;
  comment_id: string | null;
  snippet: string;
  meta: InboxItem["meta"] | null;
  created_at: number;
  read_at: number | null;
  archived_at: number | null;
};

const VIEWS: Record<InboxView, string> = {
  inbox: "archived_at IS NULL",
  unread: "archived_at IS NULL AND read_at IS NULL",
  archived: "archived_at IS NOT NULL",
  all: "true",
};

/** A page a user may be told about: present, not in the trash, visible to them. */
const visibleIn = (chains: { nodes: Map<string, ChainNode>; access: (id: string) => unknown }, pageId: string) => {
  const p = chains.nodes.get(pageId);
  return p && !p.deletedAt && chains.access(pageId) ? p : null;
};

// Unread notifications, newest first, at most this many (the badge stops counting there).
const UNREAD_SCAN = 2000;

/** Unread notifications per page (newest UNREAD_SCAN) and which pages the user may still see. Two queries at once. */
async function unreadPages(userId: string, workspaceId: string | null) {
  const recent = `SELECT page_id, workspace_id FROM notifications
    WHERE user_id = $1 AND ($2::text IS NULL OR workspace_id = $2) AND read_at IS NULL AND archived_at IS NULL
    ORDER BY created_at DESC LIMIT ${UNREAD_SCAN}`;
  const [counts, chains] = await Promise.all([
    q.all<{ page_id: string; workspace_id: string; n: number }>(
      `SELECT page_id, workspace_id, count(*)::int AS n FROM (${recent}) x GROUP BY page_id, workspace_id`,
      [userId, workspaceId],
    ),
    loadChains(userId, `SELECT DISTINCT page_id AS id FROM (${recent}) x`, [workspaceId]),
  ]);
  return counts.filter((c) => visibleIn(chains, c.page_id));
}

export async function unreadCount(userId: string, workspaceId = currentWorkspace()): Promise<number> {
  return (await unreadPages(userId, workspaceId)).reduce((sum, c) => sum + c.n, 0);
}

/** Unread notifications per workspace (the workspace switcher shows them). */
export async function unreadByWorkspace(userId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const c of await unreadPages(userId, null)) out.set(c.workspace_id, (out.get(c.workspace_id) ?? 0) + c.n);
  return out;
}

function toItem(r: Row, page: ChainNode, chains: Awaited<ReturnType<typeof loadChains>>, actors: Map<string, User>): InboxItem {
  const path = chains
    .chain(page.id)
    .slice(0, -1)
    .filter((a) => !a.deletedAt && chains.access(a.id))
    .map((a) => a.title || "Untitled")
    .join(" / ");
  const u = r.actor_id ? actors.get(r.actor_id) : null;
  const actor: InboxActor | null = u ? { id: u.id, name: u.name, avatar: u.avatar, color: u.color } : null;
  let meta = r.meta ?? {};
  if (r.type === "assigned" || (r.type === "reminder" && meta.property)) {
    // The database's name only for a reader who can see the database (a row can be shared on its
    // own), and as it is now. Decided here, so later access changes and renames apply too.
    const { database: _stored, ...rest } = meta;
    const db = page.parentId ? chains.nodes.get(page.parentId) : undefined;
    meta = db && db.kind === "database" && !db.deletedAt && chains.access(db.id) ? { ...rest, database: db.title || "Untitled database" } : rest;
  }
  return {
    id: r.id,
    type: r.type,
    actor,
    page: { id: page.id, title: page.title, icon: page.icon, kind: page.kind, path },
    blockId: r.block_id,
    threadId: r.thread_id,
    commentId: r.comment_id,
    snippet: r.snippet,
    meta,
    canComment: page.kind !== "database" && atLeast(chains.access(page.id), "comment"),
    createdAt: r.created_at,
    readAt: r.read_at,
    archivedAt: r.archived_at,
  };
}

const BATCH = 200;

export async function listInbox(
  user: User,
  view: InboxView,
  limit: number,
  cursor: string | null,
  /** Notifications of any of these categories. Empty: all of them. */
  only: InboxCategory[] = [],
  workspaceId = currentWorkspace(),
): Promise<InboxList> {
  const types = [...new Set(only.flatMap((c) => INBOX_CATEGORIES[c].types))];
  await claimInvites(user);
  const unread = unreadCount(user.id, workspaceId);
  unread.catch(() => {}); // awaited below; never an unhandled rejection meanwhile
  const picked: { r: Row; page: ChainNode; chains: Awaited<ReturnType<typeof loadChains>> }[] = [];
  let at = cursor ? Number(cursor.split("_")[0]) : null;
  let id = cursor ? (cursor.split("_")[1] ?? "") : "";
  let nextCursor: string | null = null;
  // Batches of notifications, newest first, until `limit` visible ones (and one more, to know there are more).
  for (let more = true; more && picked.length <= limit; ) {
    const batch = await q.all<Row>(
      `SELECT * FROM notifications WHERE user_id = $1 AND workspace_id = $2 AND ${VIEWS[view]}
       AND ($3::text[] IS NULL OR type = ANY($3::text[]))
       ${at === null ? "" : "AND (created_at < $4 OR (created_at = $4 AND id < $5))"}
       ORDER BY created_at DESC, id DESC LIMIT ${BATCH}`,
      at === null ? [user.id, workspaceId, types.length ? types : null] : [user.id, workspaceId, types.length ? types : null, at, id],
    );
    if (!batch.length) break;
    more = batch.length === BATCH;
    // Visibility and breadcrumbs of the whole batch: one query.
    const chains = await loadChains(
      user.id,
      batch.map((r) => r.page_id),
    );
    for (const r of batch) {
      at = r.created_at;
      id = r.id;
      const page = visibleIn(chains, r.page_id);
      if (!page) continue;
      if (picked.length === limit) {
        const last = picked[picked.length - 1].r;
        nextCursor = `${last.created_at}_${last.id}`;
        more = false;
        break;
      }
      picked.push({ r, page, chains });
    }
  }
  const actors = await getUsers(picked.map((p) => p.r.actor_id ?? ""));
  const items = picked.map((p) => toItem(p.r, p.page, p.chains, actors));
  return { items, nextCursor, unread: await unread };
}

type Mark = { read?: boolean; archived?: boolean };

/** Mark notifications read/unread or archived/unarchived. ids "all": every one in the inbox (not archived) of the current workspace. */
export async function markInbox(userId: string, ids: string[] | "all", m: Mark & { onlyRead?: boolean }, workspaceId = currentWorkspace()): Promise<number> {
  // $1 user, $2 now (typed, as some changes do not use it), $3 the workspace, $4 optional IDs.
  const sets: string[] = [];
  if (m.archived === true) sets.push("archived_at = COALESCE(archived_at, $2::bigint)", "read_at = COALESCE(read_at, $2::bigint)");
  else {
    if (m.archived === false) sets.push("archived_at = NULL");
    if (m.read === true) sets.push("read_at = COALESCE(read_at, $2::bigint)");
    if (m.read === false) sets.push("read_at = NULL");
  }
  if (!sets.length) return 0;
  let where = "id = ANY($4::text[])";
  if (ids === "all") {
    if (m.archived === false) where = "archived_at IS NOT NULL";
    else where = `archived_at IS NULL${m.onlyRead ? " AND read_at IS NOT NULL" : ""}`;
  }
  const changed = await q.run(`UPDATE notifications SET ${sets.join(", ")} WHERE user_id = $1 AND $2::bigint IS NOT NULL AND workspace_id = $3 AND ${where}`, [
    userId,
    Date.now(),
    workspaceId,
    ...(ids === "all" ? [] : [ids]),
  ]);
  if (changed) emit({ type: "inbox", userId });
  return changed;
}

// What viewing something in place counts as reading. Opening a page reads what is about the page
// itself; a discussion's notifications need that discussion opened, since a comment in the margin
// is easy to miss. Access requests wait for an answer (resolveAccessRequestNotifications).
const SEEN_WITH_PAGE: InboxType[] = ["mention", "shared", "assigned", "reminder"];
const SEEN_WITH_THREAD: InboxType[] = ["comment_mention", "reply", "comment"];

/** Mark the user's unread notifications about a page (or one discussion on it) read. */
export async function markSeen(userId: string, pageId: string, threadId: string | null, workspaceId = currentWorkspace()): Promise<number> {
  const changed = await q.run(
    `UPDATE notifications SET read_at = $2 WHERE user_id = $1 AND workspace_id = $3 AND page_id = $4
       AND read_at IS NULL AND archived_at IS NULL AND type = ANY($5::text[])${threadId ? " AND thread_id = $6" : ""}`,
    [userId, Date.now(), workspaceId, pageId, threadId ? SEEN_WITH_THREAD : SEEN_WITH_PAGE, ...(threadId ? [threadId] : [])],
  );
  if (changed) emit({ type: "inbox", userId });
  return changed;
}

// ---------------------------------------------------------------------------
// REST: /api/inbox

export const inboxRouter = Router();

// Own keys only: `in` also accepts inherited names such as "constructor", whose value is not SQL.
const asView = (v: unknown): InboxView => (typeof v === "string" && Object.hasOwn(VIEWS, v) ? (v as InboxView) : "inbox");
const asIds = (v: unknown): string[] | null =>
  Array.isArray(v) && v.length <= 1000 && v.every((x) => typeof x === "string") ? (v as string[]) : null;
const asBool = (v: unknown) => (typeof v === "boolean" ? v : undefined);

/**
 * GET /api/inbox?view=inbox|unread|archived|all&types=access,discussions,mentions,updates&limit=30&cursor=
 * -> { items, nextCursor, unread }. types: only notifications of these categories (mentions=1 is the same as types=mentions).
 */
inboxRouter.get("/inbox", async (req, res) => {
  const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
  const cursor = typeof req.query.cursor === "string" && /^\d+_[0-9a-z]*$/.test(req.query.cursor) ? req.query.cursor : null;
  const cats = new Set(typeof req.query.types === "string" ? req.query.types.split(",").filter(isInboxCategory) : []);
  if (req.query.mentions === "1" || req.query.mentions === "true") cats.add("mentions");
  res.json(await listInbox(req.user!, asView(req.query.view), limit, cursor, [...cats]));
});

/** GET /api/inbox/count -> { unread } (badge) */
inboxRouter.get("/inbox/count", async (req, res) => {
  await claimInvites(req.user!);
  res.json({ unread: await unreadCount(req.user!.id) });
});

/**
 * POST /api/inbox/mark { ids: string[] | "all", read?: boolean, archived?: boolean, onlyRead?: boolean }
 * "all" with read: true marks everything in the inbox read; with archived: true archives everything
 * in the inbox (onlyRead: just the read ones). Returns { changed, unread }.
 */
inboxRouter.post("/inbox/mark", async (req, res) => {
  const b = req.body ?? {};
  const ids = b.ids === "all" ? "all" : asIds(b.ids);
  if (!ids) return res.status(400).json({ error: 'ids must be an array of notification ids or "all"' });
  const m = { read: asBool(b.read), archived: asBool(b.archived), onlyRead: b.onlyRead === true };
  if (m.read === undefined && m.archived === undefined) return res.status(400).json({ error: "Give read and/or archived" });
  const changed = await markInbox(req.user!.id, ids, m);
  res.json({ changed, unread: await unreadCount(req.user!.id) });
});

/**
 * POST /api/inbox/seen { pageId, threadId? } -> { changed, unread }: the user viewed this page (or
 * opened this discussion on it), so what the Inbox says about it is read. Only the user's own rows.
 */
inboxRouter.post("/inbox/seen", async (req, res) => {
  const { pageId, threadId } = req.body ?? {};
  const id = (v: unknown) => typeof v === "string" && /^[\w-]{1,64}$/.test(v);
  if (!id(pageId) || (threadId !== undefined && !id(threadId))) return res.status(400).json({ error: "Give a pageId and optionally a threadId" });
  const changed = await markSeen(req.user!.id, pageId, threadId ?? null);
  res.json({ changed, unread: await unreadCount(req.user!.id) });
});

/** PATCH /api/inbox/:id { read?, archived? } */
inboxRouter.patch("/inbox/:id", async (req, res) => {
  const exists = await q.value("SELECT 1 FROM notifications WHERE id = $1 AND user_id = $2", [req.params.id, req.user!.id]);
  if (!exists) return res.status(404).json({ error: "Not found" });
  await markInbox(req.user!.id, [req.params.id], { read: asBool(req.body?.read), archived: asBool(req.body?.archived) });
  res.json({ ok: true, unread: await unreadCount(req.user!.id) });
});

async function followTarget(pageId: string, userId: string): Promise<Page | null> {
  const [p, level] = await Promise.all([getPage(pageId), pageAccess(pageId, userId)]);
  return p && !p.deletedAt && level ? p : null;
}

/** GET /api/inbox/mentionable/:pageId -> { users }: who the @ menus offer on this page. */
inboxRouter.get("/inbox/mentionable/:pageId", async (req, res) => {
  const page = await followTarget(req.params.pageId, req.user!.id);
  if (!page) return res.status(404).json({ error: "Not found" });
  const users = (await mentionableUsers(page, req.user!.id)).map((u) => ({ id: u.id, name: u.name, email: u.email, avatar: u.avatar, color: u.color }));
  res.json({ users });
});

const notifyLevel = (following: boolean): NotifyLevel => (following ? "all" : "replies");

/** GET /api/inbox/follow/:pageId -> { following, level }: the page's "Notify me" setting for the caller. */
inboxRouter.get("/inbox/follow/:pageId", async (req, res) => {
  const page = await followTarget(req.params.pageId, req.user!.id);
  if (!page) return res.status(404).json({ error: "Not found" });
  const following = await isFollowing(page, req.user!.id);
  res.json({ following, level: notifyLevel(following) });
});

/**
 * PUT /api/inbox/follow/:pageId { level: "all" | "replies" } (or { following: boolean }) -> { following, level }.
 * all: notified of every new comment on the page. replies: only replies in your threads and @mentions.
 */
inboxRouter.put("/inbox/follow/:pageId", async (req, res) => {
  const page = await followTarget(req.params.pageId, req.user!.id);
  if (!page) return res.status(404).json({ error: "Not found" });
  const level = req.body?.level;
  const following = level === "all" ? true : level === "replies" ? false : level === undefined ? asBool(req.body?.following) : undefined;
  if (following === undefined) return res.status(400).json({ error: 'Give level: "all" or "replies" (or following: true or false)' });
  await q.run(
    `INSERT INTO inbox_follows (user_id, page_id, following) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, page_id) DO UPDATE SET following = EXCLUDED.following`,
    [req.user!.id, page.id, following],
  );
  res.json({ following, level: notifyLevel(following) });
});
