// Comment threads over REST, for people who may comment but not edit.
//
// Their collaboration connection is read-only (Hocuspocus drops every update
// from it), so they cannot change the page or forge thread data through Yjs.
// The editor uses BlockNote's RESTYjsThreadStore for them: threads are read from
// the synced document and every write comes here. The server makes the change
// in the live document as that user, after checking their level on each call.
// The URL shapes are the ones RESTYjsThreadStore calls.
import { Router, type Request, type Response } from "express";
import * as Y from "yjs";
import { YjsThreadStore } from "@blocknote/core/yjs";
import { DOC_FRAGMENT, THREADS_MAP } from "../../shared/schema.ts";
import { atLeast } from "../db.ts";
import { forbiddenMessage, pageFor } from "../guard.ts";
import { CommentBodyError, checkCommentBody } from "../../shared/commentBody.ts";
import { AgentError, commentAttr, edit, isThread, textNodes, threadRights, withThreadStore } from "./agent/live.ts";
import type { Page, User } from "../../shared/types.ts";

export const threadsRouter = Router();

type Ctx = { page: Page; user: User; role: "editor" | "comment"; threadId?: string };

/** The page and the caller's thread role, when they may comment on it. */
async function commentable(req: Request): Promise<Ctx> {
  const hit = await pageFor(req.params.id, req.user!.id);
  if (!hit) throw new AgentError(404, "Not found");
  if (!atLeast(hit.level, "comment")) throw new AgentError(403, forbiddenMessage(hit.level, "comment"));
  if (hit.page.deletedAt) throw new AgentError(409, "This page is in the trash.");
  if (hit.page.kind === "database") throw new AgentError(400, "Databases have no comments.");
  const threadId = typeof req.params.threadId === "string" ? req.params.threadId : undefined;
  return { page: hit.page, user: req.user!, role: atLeast(hit.level, "edit") ? "editor" : "comment", threadId };
}

/**
 * A comment body as the comment editor sends it (blocks), bounded in size. Only what the
 * comment editor can draw is kept (see commentBody.ts): anything else would blank the page
 * for everyone who opens it.
 */
function body(raw: unknown) {
  try {
    return checkCommentBody(raw);
  } catch (e) {
    if (e instanceof CommentBodyError) throw new AgentError(e.status, e.message);
    throw e;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Run one thread-store operation in the live document as the caller (see withThreadStore).
 * On a route with a thread id, that thread must exist and be well formed.
 */
function withStore<T>(ctx: Ctx, fn: (store: YjsThreadStore) => Promise<T>): Promise<T> {
  return withThreadStore(ctx.page.id, ctx.user, ctx.role, (store) => fn(store), ctx.threadId);
}

function threadOf(map: Y.Map<any>, threadId: string) {
  const t = map.get(threadId);
  if (!isThread(t)) throw new AgentError(404, "Thread not found");
  return t;
}

const h = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    res.json((await fn(req)) ?? { ok: true });
  } catch (e) {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.message });
    console.error("comment thread error", e);
    res.status(500).json({ error: "Server error" });
  }
};

const base = "/pages/:id/threads";

threadsRouter.post(
  base,
  h(async (req) => {
    const ctx = await commentable(req);
    const b = req.body ?? {};
    // The only thread metadata: a comment on the page as a whole (shown under the title).
    const metadata = b.metadata?.pageLevel === true ? { pageLevel: true } : undefined;
    const initial = body(b.initialComment?.body);
    return withStore(ctx, (s) => s.createThread({ initialComment: { body: initial as any, metadata: undefined }, metadata }));
  }),
);

/**
 * Anchor a new thread on the text the commenter selected. The selection comes as Yjs
 * relative positions (stable while others edit). Only the comment mark is added, only
 * on text, and only for a thread the caller started.
 */
threadsRouter.post(
  `${base}/:threadId/addToDocument`,
  h(async (req) => {
    const ctx = await commentable(req);
    const threadId = str(req.params.threadId);
    const sel = req.body?.selection?.yjs;
    if (!sel || typeof sel !== "object") throw new AgentError(400, "Missing selection");
    await edit(ctx.page.id, ctx.user, threadRights(ctx.role), (doc) => {
      const thread = threadOf(doc.getMap(THREADS_MAP), threadId);
      const first = thread.get("comments")?.get?.(0);
      const starter = first instanceof Y.Map ? first.get("userId") : null;
      if (starter !== ctx.user.id && ctx.role !== "editor") throw new AgentError(403, "You can only place your own comments.");
      const pos = (raw: unknown) => {
        try {
          return Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(raw), doc);
        } catch {
          return null;
        }
      };
      const a = pos(sel.anchor);
      const b = pos(sel.head);
      if (!a || !b || !(a.type instanceof Y.XmlText) || !(b.type instanceof Y.XmlText)) {
        throw new AgentError(400, "The selection is not on text");
      }
      const nodes = textNodes(doc.getXmlFragment(DOC_FRAGMENT)).map((n) => n.text);
      let [s, e] = [
        { i: nodes.indexOf(a.type), at: a.index },
        { i: nodes.indexOf(b.type), at: b.index },
      ];
      if (s.i < 0 || e.i < 0) throw new AgentError(400, "The selection is not on the page");
      if (s.i > e.i || (s.i === e.i && s.at > e.at)) [s, e] = [e, s];
      const attr = commentAttr(threadId);
      for (let i = s.i; i <= e.i; i++) {
        const t = nodes[i];
        const from = i === s.i ? s.at : 0;
        const to = i === e.i ? e.at : t.length;
        if (to > from) t.format(from, to - from, attr);
      }
    });
    return { ok: true };
  }),
);

threadsRouter.post(
  `${base}/:threadId/comments`,
  h(async (req) => {
    const ctx = await commentable(req);
    const comment = body(req.body?.comment?.body);
    return withStore(ctx, (s) => s.addComment({ threadId: str(req.params.threadId), comment: { body: comment as any, metadata: undefined } }));
  }),
);

threadsRouter.put(
  `${base}/:threadId/comments/:commentId`,
  h(async (req) => {
    const ctx = await commentable(req);
    const comment = body(req.body?.comment?.body);
    await withStore(ctx, (s) =>
      s.updateComment({
        threadId: str(req.params.threadId),
        commentId: str(req.params.commentId),
        comment: { body: comment as any, metadata: undefined },
      }),
    );
    return { ok: true };
  }),
);

threadsRouter.delete(
  `${base}/:threadId/comments/:commentId`,
  h(async (req) => {
    const ctx = await commentable(req);
    await withStore(ctx, (s) =>
      s.deleteComment({ threadId: str(req.params.threadId), commentId: str(req.params.commentId), softDelete: req.query.soft === "true" }),
    );
    return { ok: true };
  }),
);

threadsRouter.delete(
  `${base}/:threadId`,
  h(async (req) => {
    const ctx = await commentable(req);
    await withStore(ctx, (s) => s.deleteThread({ threadId: str(req.params.threadId) }));
    return { ok: true };
  }),
);

for (const action of ["resolve", "unresolve"] as const) {
  threadsRouter.post(
    `${base}/:threadId/${action}`,
    h(async (req) => {
      const ctx = await commentable(req);
      const threadId = str(req.params.threadId);
      await withStore(ctx, (s) => (action === "resolve" ? s.resolveThread({ threadId }) : s.unresolveThread({ threadId })));
      return { ok: true };
    }),
  );
}

threadsRouter.post(
  `${base}/:threadId/comments/:commentId/reactions`,
  h(async (req) => {
    const ctx = await commentable(req);
    const emoji = str(req.body?.emoji).slice(0, 32);
    if (!emoji) throw new AgentError(400, "Missing emoji");
    await withStore(ctx, (s) => s.addReaction({ threadId: str(req.params.threadId), commentId: str(req.params.commentId), emoji }));
    return { ok: true };
  }),
);

threadsRouter.delete(
  `${base}/:threadId/comments/:commentId/reactions/:emoji`,
  h(async (req) => {
    const ctx = await commentable(req);
    await withStore(ctx, (s) =>
      s.deleteReaction({ threadId: str(req.params.threadId), commentId: str(req.params.commentId), emoji: str(req.params.emoji) }),
    );
    return { ok: true };
  }),
);
