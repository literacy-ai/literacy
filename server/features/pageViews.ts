// "Last viewed": when people last opened a page, for the avatars in the page's top bar.
//
// A view is recorded when someone opens a page (POST /api/recent, with their visit), unless they
// turned off "Show my page views" or the workspace turned page views off. Others see it only
// while they and the viewer can both open the page. Guests see none (they can't see who is in
// the workspace either). Turning either switch off deletes the views it covers.
import { Router } from "express";
import { levelsForUsers, pageAccess, q, workspaceRole } from "../db.ts";
import type { PageViewer } from "../../shared/types.ts";

export const pageViewsRouter = Router();

/** The most viewers listed for one page, newest first. */
const MAX_VIEWERS = 100;

/** Record that the user opened the page now, where page views are on for both. Never rejects. */
export async function recordPageView(userId: string, pageId: string): Promise<void> {
  try {
    await q.run(
      `INSERT INTO page_views (page_id, user_id, at)
       SELECT p.id, $2, $3 FROM pages p JOIN workspaces w ON w.id = p.workspace_id
       WHERE p.id = $1 AND w.page_views
         AND NOT EXISTS (SELECT 1 FROM user_settings s WHERE s.user_id = $2 AND s.data->'showPageViews' = 'false'::jsonb)
       ON CONFLICT (page_id, user_id) DO UPDATE SET at = EXCLUDED.at`,
      [pageId, userId, Date.now()],
    );
  } catch (e) {
    console.error("recordPageView failed", e);
  }
}

/** The user turned "Show my page views" off: forget every view of theirs. */
export async function forgetUserViews(userId: string) {
  await q.run("DELETE FROM page_views WHERE user_id = $1", [userId]);
}

/** The workspace turned page views off: forget every view of its pages. */
export async function forgetWorkspaceViews(workspaceId: string) {
  await q.run("DELETE FROM page_views v USING pages p WHERE p.id = v.page_id AND p.workspace_id = $1", [workspaceId]);
}

/**
 * GET /api/pages/:id/views -> { enabled, viewers: [{ user, at }] }
 * Who last opened the page and when, newest first, the caller included. `enabled` is false (and
 * nothing is listed) when the workspace has page views off or the caller is a guest there.
 */
pageViewsRouter.get("/pages/:id/views", async (req, res) => {
  const me = req.user!.id;
  const id = String(req.params.id);
  if (req.authVia !== "session") return res.status(403).json({ error: "See page views in the browser." });
  const page = await q.maybe<{ workspace_id: string; page_views: boolean }>(
    "SELECT p.workspace_id, w.page_views FROM pages p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = $1",
    [id],
  );
  if (!page || !(await pageAccess(id, me))) return res.status(404).json({ error: "Not found" });
  res.set("Cache-Control", "no-store");
  const role = await workspaceRole(me, page.workspace_id);
  if (!page.page_views || (role !== "owner" && role !== "member")) return res.json({ enabled: false, viewers: [] });
  const rows = await q.all<{ id: string; name: string; email: string; avatar: string | null; color: string; at: number }>(
    `SELECT u.id, u.name, u.email, u.avatar, u.color, v.at FROM page_views v JOIN users u ON u.id = v.user_id
     WHERE v.page_id = $1
       AND NOT EXISTS (SELECT 1 FROM user_settings s WHERE s.user_id = v.user_id AND s.data->'showPageViews' = 'false'::jsonb)
     ORDER BY v.at DESC LIMIT $2`,
    [id, MAX_VIEWERS],
  );
  // Only people who can still open the page (access may have changed since their view).
  const level = await levelsForUsers([id], rows.map((r) => r.id));
  const viewers: PageViewer[] = rows
    .filter((r) => r.id === me || level(id, r.id))
    .map((r) => ({ user: { id: r.id, name: r.name, email: r.email, avatar: r.avatar, color: r.color }, at: Number(r.at) }));
  res.json({ enabled: true, viewers });
});
