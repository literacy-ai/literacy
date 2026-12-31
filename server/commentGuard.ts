// Who may change what in a page's comment threads over the live connection.
//
// Changes that break these rules are not refused (a refused update would come back on every
// reconnect, with the person's page edits stuck behind it); the server puts the old state back
// right after the update, and everyone, the sender too, gets that repair.
//
// People with edit access write comments straight into the page's Yjs document (BlockNote's
// YjsThreadStore), and its permission rules only run in their browser. These are the same rules,
// checked on the server for every update before it is applied:
// - new comments, in a new thread or a reply, are in your own name;
// - a comment's author never changes, and only its author changes its text;
// - anyone who can edit may delete a comment or a thread, resolve and reopen;
// - reactions are added and taken back only in your own name;
// - a new or edited comment's text is one the comment editor can draw (features/commentBody.ts).
import * as Y from "yjs";
import { THREADS_MAP } from "../shared/schema.ts";
import { checkCommentBody } from "../shared/commentBody.ts";

/** The comment-guard's own transactions (repairs), so observers can tell them apart. */
export const COMMENT_GUARD = "comment-guard";

/**
 * An update whose comment threads read differently once saved and loaded again: only a crafted
 * update does that. Refused, with the reason the editor shows instead of retrying.
 */
export class BrokenUpdateError extends Error {
  readonly reason = "document-limit:This change can't be saved.";
}

/** Keys of a comment its author alone may change. updatedAt moves with reactions too. */
const FREE_KEYS = new Set(["updatedAt", "reactionsByUser"]);
/** A thread's keys anyone who can edit may change; "comments" is checked comment by comment. */
const THREAD_FREE_KEYS = new Set(["comments", "resolved", "resolvedUpdatedAt", "resolvedBy", "updatedAt", "deletedAt"]);

/** A value as JSON with object keys sorted: Yjs map key order differs between copies of a document. */
const json = (v: unknown) =>
  JSON.stringify(v instanceof Y.AbstractType ? v.toJSON() : (v ?? null), (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );

/** A thread entry BlockNote's thread store can read. */
function isThread(v: unknown): v is Y.Map<any> {
  if (!(v instanceof Y.Map)) return false;
  const comments = v.get("comments");
  if (comments === undefined) return true;
  if (!(comments instanceof Y.Array)) return false;
  for (const c of comments.toArray()) {
    if (!(c instanceof Y.Map) || typeof c.get("id") !== "string") return false;
    const reactions = c.get("reactionsByUser");
    if (!(reactions instanceof Y.Map)) return false;
    for (const r of reactions.values()) if (!(r instanceof Y.Map)) return false;
  }
  return true;
}

const commentsOf = (t: unknown): Y.Map<any>[] => (isThread(t) ? (t.get("comments")?.toArray() ?? []) : []);

/**
 * Whether an update could change the threads map of `doc`. Used for small text edits, which
 * otherwise skip the full check; anything it can't place counts as touching the threads.
 */
export function touchesThreads(doc: Y.Doc, update: Uint8Array): boolean {
  const threads = doc.share.get(THREADS_MAP);
  const inThreads = (item: Y.Item | Y.GC | undefined) =>
    item instanceof Y.Item && !!threads && (item.parent === threads || Y.isParentOf(threads, item));
  const at = (id: Y.ID | null) => {
    if (!id) return false;
    const structs = doc.store.clients.get(id.client);
    if (!structs || id.clock >= Y.getState(doc.store, id.client)) return true;
    return inThreads(structs[Y.findIndexSS(structs, id.clock)]);
  };
  try {
    const { structs, ds } = Y.decodeUpdate(update);
    for (const s of structs) {
      // Yjs re-anchors a struct that overlaps what it has (or leaves one with a gap pending), after
      // that client's last item, which may be in a thread: only a struct that continues its
      // client exactly is placed by its own origins.
      if (s.id.clock !== Y.getState(doc.store, s.id.client)) return true;
      if (!(s instanceof Y.Item)) continue;
      if (typeof s.parent === "string") {
        if (s.parent === THREADS_MAP) return true;
      } else if (s.parent && at(s.parent as unknown as Y.ID)) return true;
      if (at(s.origin) || at(s.rightOrigin)) return true;
    }
    for (const [client, ranges] of ds.clients) {
      const list = doc.store.clients.get(client);
      if (!list) continue;
      for (const { clock, len } of ranges) {
        const end = Math.min(clock + len, Y.getState(doc.store, client));
        if (clock >= end) continue;
        for (let i = Y.findIndexSS(list, clock); i < list.length && list[i].id.clock < end; i++) if (inThreads(list[i])) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

type Plain = unknown;
type Fix =
  | { kind: "thread"; id: string; old: Plain }
  | { kind: "key"; thread: string; comment: string | null; key: string; old: Plain }
  | { kind: "drop"; thread: string; comment: string }
  | { kind: "reaction"; thread: string; comment: string; key: string; old: Plain };

const plain = (v: unknown): Plain => (v instanceof Y.AbstractType ? v.toJSON() : v);

/** A deleted comment has no text to draw; any other must be one the comment editor can draw. */
function bodyOk(c: Y.Map<any>) {
  if (c.get("deletedAt") !== undefined && c.get("body") === undefined) return true;
  try {
    checkCommentBody(c.get("body"));
    return true;
  } catch {
    return false;
  }
}

/** The threads as plain values, for comparing two documents. */
export const threadsJSON = (doc: Y.Doc) => json(doc.getMap(THREADS_MAP));

/**
 * What breaks the rules above for `userId` in going from `before` to `after`, as fixes that put
 * the old state back. Changes that keep to the rules are left alone.
 */
export function commentFixes(before: Y.Doc, after: Y.Doc, userId: string): Fix[] {
  const was = before.getMap(THREADS_MAP);
  const now = after.getMap(THREADS_MAP);
  const fixes: Fix[] = [];
  const mine = (key: string, r: unknown) => key.startsWith(`${userId}-`) && r instanceof Y.Map && r.get("userId") === userId;
  const ownReactions = (c: Y.Map<any>) => [...(c.get("reactionsByUser") as Y.Map<any>).entries()].every(([k, r]) => mine(k, r));
  for (const [id, thread] of now) {
    const old = was.get(id);
    if (old !== undefined && json(old) === json(thread)) continue;
    // A new thread: all of it in order, or none of it.
    if (old === undefined) {
      const comments = commentsOf(thread);
      const fine = isThread(thread) && [undefined, userId].includes(thread.get("resolvedBy")) && comments.every((c) => c.get("userId") === userId && bodyOk(c) && ownReactions(c));
      if (!fine) fixes.push({ kind: "thread", id, old: undefined });
      continue;
    }
    if (!isThread(thread)) {
      fixes.push({ kind: "thread", id, old: isThread(old) ? plain(old) : undefined });
      continue;
    }
    // An existing thread's own fields: resolving, reopening and deleting it are open to editors.
    if (isThread(old)) {
      for (const k of new Set([...old.keys(), ...thread.keys()])) {
        if (THREAD_FREE_KEYS.has(k) || json(thread.get(k)) === json(old.get(k))) continue;
        fixes.push({ kind: "key", thread: id, comment: null, key: k, old: plain(old.get(k)) });
      }
    }
    const resolver = thread.get("resolvedBy");
    const oldResolver = isThread(old) ? old.get("resolvedBy") : undefined;
    if (resolver !== undefined && resolver !== userId && resolver !== oldResolver) {
      fixes.push({ kind: "key", thread: id, comment: null, key: "resolvedBy", old: oldResolver });
    }
    const earlier = new Map(commentsOf(old).map((c) => [c.get("id") as string, c]));
    for (const c of commentsOf(thread)) {
      const cid = c.get("id") as string;
      const prev = earlier.get(cid);
      const body = c.get("body");
      const deleted = c.get("deletedAt") !== undefined;
      if (!prev) {
        // New: in your own name, with text the comment editor can draw.
        if (c.get("userId") !== userId || !bodyOk(c) || !ownReactions(c)) fixes.push({ kind: "drop", thread: id, comment: cid });
        continue;
      }
      if (prev.get("userId") === userId && c.get("userId") === userId) {
        if (json(body) !== json(prev.get("body")) && !bodyOk(c)) fixes.push({ kind: "key", thread: id, comment: cid, key: "body", old: plain(prev.get("body")) });
      } else {
        // Someone else's comment (or one taken over): it may be deleted, nothing else. Two people
        // deleting at once, or an edit racing a delete, leave it deleted with its text or none.
        for (const k of new Set([...prev.keys(), ...c.keys()])) {
          if (FREE_KEYS.has(k) || json(c.get(k)) === json(prev.get(k))) continue;
          if (deleted && (k === "deletedAt" || (k === "body" && body === undefined))) continue;
          fixes.push({ kind: "key", thread: id, comment: cid, key: k, old: plain(prev.get(k)) });
        }
      }
      // Reactions: only your own come and go.
      const a = prev.get("reactionsByUser") as Y.Map<any>;
      const b = c.get("reactionsByUser") as Y.Map<any>;
      for (const k of new Set([...a.keys(), ...b.keys()])) {
        const x = a.get(k), y = b.get(k);
        if (json(x) === json(y)) continue;
        if ((x !== undefined && !mine(k, x)) || (y !== undefined && !mine(k, y))) fixes.push({ kind: "reaction", thread: id, comment: cid, key: k, old: plain(x) });
      }
    }
  }
  return fixes;
}

// Rebuilding thread parts from plain values, in the shape BlockNote's YjsThreadStore writes.
const reactionToY = (r: any) => new Y.Map(Object.entries(r ?? {}));
function commentToY(c: any) {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(c ?? {})) {
    if (k === "reactionsByUser") {
      const rs = new Y.Map<unknown>();
      for (const [rk, rv] of Object.entries(v ?? {})) rs.set(rk, reactionToY(rv));
      m.set(k, rs);
    } else m.set(k, v);
  }
  if (!m.has("reactionsByUser")) m.set("reactionsByUser", new Y.Map());
  return m;
}
function threadToY(t: any) {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(t ?? {})) {
    if (k === "comments") {
      const list = new Y.Array<unknown>();
      list.push((v as any[] ?? []).map(commentToY));
      m.set(k, list);
    } else m.set(k, v);
  }
  return m;
}

/** Put back what `fixes` describe, in the live document after the update went in. */
export function applyCommentFixes(doc: Y.Doc, fixes: Fix[]) {
  const threads = doc.getMap<any>(THREADS_MAP);
  const commentIn = (thread: string, id: string) => {
    const t = threads.get(thread);
    if (!isThread(t)) return null;
    const list = t.get("comments") as Y.Array<Y.Map<any>> | undefined;
    const index = list?.toArray().findIndex((c) => c.get("id") === id) ?? -1;
    return index < 0 ? null : { list: list!, index, comment: list!.get(index) };
  };
  doc.transact(() => {
    for (const f of fixes) {
      if (f.kind === "thread") {
        if (f.old === undefined) threads.delete(f.id);
        else threads.set(f.id, threadToY(f.old));
      } else if (f.kind === "drop") {
        const at = commentIn(f.thread, f.comment);
        if (at) at.list.delete(at.index, 1);
      } else {
        const target = f.comment === null ? threads.get(f.thread) : commentIn(f.thread, f.comment)?.comment;
        if (!(target instanceof Y.Map)) continue;
        if (f.kind === "key") {
          if (json(target.get(f.key)) === json(f.old)) continue;
          if (f.old === undefined) target.delete(f.key);
          else target.set(f.key, f.old);
        } else {
          const reactions = target.get("reactionsByUser");
          if (!(reactions instanceof Y.Map) || json(reactions.get(f.key)) === json(f.old)) continue;
          if (f.old === undefined) reactions.delete(f.key);
          else reactions.set(f.key, reactionToY(f.old));
        }
      }
    }
  }, COMMENT_GUARD);
}
