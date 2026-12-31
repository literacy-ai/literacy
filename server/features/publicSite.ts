// Published pages for people who can't open them in the app, at the page's usual address:
//
//   /p/<id>[/<title>]          the app, which draws the page from GET /api/public/pages/<id> (publicApi.ts)
//   /p/<id>/f/<file>           an upload that page shows
//
// The app is the same for everyone. For a public page that the visitor can't open in the app,
// this router only marks the answer as not for search engines; pages that aren't public get the
// app as always, so the answer tells nothing about them.
import { Router, type NextFunction, type Request, type Response } from "express";
import { WindowLimiter } from "./agent/ratelimit.ts";
import { pageAccess, q, uploadOwner, UPLOAD_DIR } from "../db.ts";
import { userFromCookieHeader } from "../auth.ts";
import { fileHeaders, sendRemote } from "../storage.ts";
import { PUBLISHING, publicState } from "./publishing.ts";
import { PAGE_ID, publicPage, tooMany, uploadName, visitor } from "./publicApi.ts";

export const publicSite = Router();

/** Files per visitor a minute. */
const files = new WindowLimiter(Number(process.env.PUBLISH_FILES_PER_MINUTE) || 600, 60_000);

/** Headers for the files this router answers itself. */
function secure(res: Response) {
  res.set({
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex, nofollow",
  });
}

publicSite.get("/p/:pageId/f/:name", async (req, res) => {
  const { pageId, name } = req.params;
  if (!PUBLISHING || !PAGE_ID.test(pageId) || !/^[a-z0-9]{16}(?:\.[a-z0-9_-]{1,32})?$/.test(name)) return res.sendStatus(404);
  if (files.hit(visitor(req)).limited) return tooMany(res);
  // Only files the page shows: its icon and cover, and the media and callout icons of its content.
  if (!(await shows(pageId, name))) return res.sendStatus(404);
  // And, as in the app, only files of pages the visitor may read: the page the file was uploaded
  // to (or imported for) must be public too. Copying a private page's image shows nothing.
  const owner = await uploadOwner(name);
  const ws = await q.value<string>("SELECT workspace_id FROM pages WHERE id = $1", [pageId]);
  if (!owner || owner.workspaceId !== ws) return res.sendStatus(404);
  const sources = [owner.pageId, ...(owner.imported ?? [])].filter((id): id is string => !!id);
  const open = await publicState(sources);
  if (!sources.some((id) => open.has(id))) return res.sendStatus(404);
  secure(res);
  res.locals.uploadFilename = owner.originalName;
  if (owner.key) {
    await sendRemote(owner.key, name, req, res);
  } else {
    fileHeaders(res, name);
    // Revalidated on each visit, so an unpublished file stops showing at once, even from caches.
    res.set("Cache-Control", "no-cache");
    res.sendFile(name, { root: UPLOAD_DIR, dotfiles: "deny", cacheControl: false }, (err) => {
      if (err && !res.headersSent) res.sendStatus(404);
    });
  }
});

/** The public page shows this upload. Icons and covers are checked first: rows in a gallery ask for many. */
async function shows(pageId: string, name: string): Promise<boolean> {
  if (!(await publicState([pageId])).has(pageId)) return false;
  const own = await q.maybe<{ icon: string | null; cover: string | null }>("SELECT icon, cover FROM pages WHERE id = $1", [pageId]);
  if (own && [own.icon, own.cover?.replace(/#lit-y=[\d.]+$/, "")].some((u) => u && uploadName(u) === name)) return true;
  return !!(await publicPage(pageId))?.files.has(name);
}

publicSite.get(["/p/:pageId", "/p/:pageId/:title"], async (req: Request, res: Response, next: NextFunction) => {
  const { pageId } = req.params as { pageId: string };
  if (!PUBLISHING || !PAGE_ID.test(pageId)) return next();
  if (!(await publicState([pageId])).has(pageId)) return next();
  const user = await userFromCookieHeader(req.headers.cookie);
  if (user && (await pageAccess(pageId, user.id))) return next();
  // The app, which shows the public page. Not for search engines, and not kept by caches: an
  // unpublished page must stop showing at once.
  res.set({ "X-Robots-Tag": "noindex, nofollow", "X-Literacy-Published": "1", Vary: "Cookie" });
  next();
});
