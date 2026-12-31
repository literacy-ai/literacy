// Account settings (Settings > Account): preferred name, photo, log out of all devices and
// delete my account. Browser sessions only: an API token never changes or deletes an account.
//
// Security actions require only the browser session. Profile changes also require a workspace.
import type { Request, Response, Router } from "express";
import { canDeleteWorkspace } from "../accessPolicy.ts";
import { getUser, lock, lockMembers, q, tx, userWorkspaces } from "../db.ts";
import { autoLogin, requireBrowserSession, SESSION_COOKIE, sessionCookieOptions, sessionIdFromCookieHeader } from "../auth.ts";
import { disconnectUser, emit } from "../events.ts";
import { closeUserConnections } from "../collab.ts";
import { afterWorkspaceDeleted, deleteWorkspaceRows, revokeOwnerInvites, tellMembers, type DeletedWorkspace } from "./workspaces.ts";

const MAX_PHOTO_BYTES = 256 * 1024;
const PHOTO_TYPES: Record<string, (b: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};

import { options, UPLOADS_OFF } from "../serverOptions.ts";

/** False (after answering 403) for a token: account changes happen in the browser. */
function sessionOnly(req: Request, res: Response): boolean {
  if (req.authVia === "session") return true;
  res.status(403).json({ error: "Tokens cannot change the account. Sign in in the browser." });
  return false;
}

/** People who see this person (everyone in their workspaces) reload names and photos; so do their own tabs. */
async function profileChanged(userId: string) {
  for (const w of await userWorkspaces(userId)) {
    emit({ type: "tree", workspaceId: w.id });
    await tellMembers(w.id);
  }
  emit({ type: "workspaces", userId });
}

/** Sign someone out of every session but `keep`, and close what those sessions had open (on this server). */
function dropOtherSessions(userId: string, keep?: string) {
  disconnectUser(userId, keep);
  closeUserConnections(userId, keep);
}

export function accountRoutes(router: Router) {
  /** Preferred name: { name }. Signing in keeps it instead of using the provider's name. */
  router.patch("/account", async (req, res) => {
    if (!sessionOnly(req, res)) return;
    const raw = req.body?.name;
    const name = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 100) : "";
    if (!name) return res.status(400).json({ error: "Enter a name." });
    await q.run("UPDATE users SET name = $1, name_custom = true WHERE id = $2", [name, req.user!.id]);
    await profileChanged(req.user!.id);
    res.json({ user: await getUser(req.user!.id) });
  });

  /**
   * Profile photo: { image: "data:image/png;base64,..." } (PNG, JPEG or WebP, resized by the
   * browser to a small square). Kept in the database, so every app server can serve it.
   */
  router.post("/account/photo", async (req, res) => {
    if (!sessionOnly(req, res)) return;
    if (!options.uploads) return res.status(403).json({ error: UPLOADS_OFF });
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(typeof req.body?.image === "string" ? req.body.image : "");
    if (!m) return res.status(400).json({ error: "Send a PNG, JPEG or WebP image." });
    const data = Buffer.from(m[2], "base64");
    if (data.length > MAX_PHOTO_BYTES) return res.status(413).json({ error: "The photo is too large." });
    if (!PHOTO_TYPES[m[1]](data)) return res.status(400).json({ error: "Send a PNG, JPEG or WebP image." });
    const id = req.user!.id;
    const now = Date.now();
    await tx(async () => {
      await q.run(
        `INSERT INTO user_avatars (user_id, mime, data, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [id, m[1], data, now],
      );
      // The version in the URL changes with every upload, so browsers can cache it for good.
      await q.run("UPDATE users SET avatar = $1, avatar_custom = true WHERE id = $2", [`/api/avatars/${id}?v=${now.toString(36)}`, id]);
    });
    await profileChanged(id);
    res.json({ user: await getUser(id) });
  });

  /** Remove the photo: the initial shows again (also after the next sign-in). */
  router.delete("/account/photo", async (req, res) => {
    if (!sessionOnly(req, res)) return;
    const id = req.user!.id;
    await tx(async () => {
      await q.run("DELETE FROM user_avatars WHERE user_id = $1", [id]);
      await q.run("UPDATE users SET avatar = NULL, avatar_custom = true WHERE id = $1", [id]);
    });
    await profileChanged(id);
    res.json({ user: await getUser(id) });
  });

  /** Browser images carry no X-Workspace header. Require a shared membership, scoped to the grant for agents. */
  router.get("/avatars/:id", async (req, res) => {
    const row = await q.maybe<{ mime: string; data: Buffer }>(
      `SELECT mime, data FROM user_avatars a WHERE a.user_id = $1 AND EXISTS (
         SELECT 1 FROM workspace_members m JOIN workspace_members v USING (workspace_id)
         WHERE m.user_id = a.user_id AND v.user_id = $2 AND ($3::text IS NULL OR m.workspace_id = $3))`,
      [String(req.params.id), req.user!.id, req.authVia === "session" ? null : req.workspaceId],
    );
    if (!row || !PHOTO_TYPES[row.mime]) return res.status(404).end();
    res.setHeader("Content-Type", row.mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    res.setHeader("Cache-Control", "private, no-cache");
    res.end(row.data);
  });
}

// Mount before workspace selection. Both routes act only on the signed-in account.
export function accountSecurityRoutes(router: Router) {
  /** End all other sessions, keeping this browser signed in. */
  router.post("/account/logout-all", requireBrowserSession, async (req, res) => {
    const keep = sessionIdFromCookieHeader(req.headers.cookie);
    const ended = await q.run("DELETE FROM sessions WHERE user_id = $1 AND id <> $2", [req.user!.id, keep ?? ""]);
    dropOtherSessions(req.user!.id, keep);
    res.json({ ok: true, ended });
  });

  /**
   * Delete my account: { confirm: my email }.
   *
   * What goes: the account with its sessions, tokens, settings, favorites, Inbox and
   * memberships; private pages nobody else can open; workspaces they use alone.
   * Pages and comments they wrote in workspaces other people use stay.
   * Refused while they are the only owner of a workspace that has other people: someone else
   * must become an owner first (or the workspace be deleted), so no workspace is left without one.
   */
  router.delete("/account", requireBrowserSession, async (req, res) => {
    if (autoLogin) return res.status(403).json({ error: "The automatic local account cannot be deleted here." });
    const me = req.user!;
    if (typeof req.body?.confirm !== "string" || req.body.confirm.trim().toLowerCase() !== me.email.toLowerCase()) {
      return res.status(400).json({ error: "Type your email to confirm." });
    }
    const out = await tx(async (): Promise<{ error: string; status: number } | { gone: DeletedWorkspace[]; kept: string[] }> => {
      // The same order as everywhere: member locks first (sorted), then the email.
      const before = (await userWorkspaces(me.id)).map((w) => w.id).sort();
      for (const ws of before) await lockMembers(ws);
      await lock("email", me.email.toLowerCase());
      const mine = await userWorkspaces(me.id);
      if (mine.some((w) => !before.includes(w.id))) return { status: 409, error: "Your workspaces just changed. Try again." };
      const gone: DeletedWorkspace[] = [];
      const kept: string[] = [];
      const blocked: string[] = [];
      for (const w of mine) {
        const c = await q.one<{ owners: number; others: number; name: string }>(
          `SELECT (SELECT COUNT(*) FROM workspace_members WHERE workspace_id = $1 AND role = 'owner' AND user_id <> $2) AS owners,
                  (SELECT COUNT(*) FROM workspace_members WHERE workspace_id = $1 AND user_id <> $2) AS others,
                  (SELECT name FROM workspaces WHERE id = $1) AS name`,
          [w.id, me.id],
        );
        if (w.role === "owner" && !c.owners && (c.others || !canDeleteWorkspace(w.id))) blocked.push(c.name);
        else if (!c.others && canDeleteWorkspace(w.id)) gone.push(await deleteWorkspaceRows(w.id));
        else {
          if (w.role === "owner") await revokeOwnerInvites(w.id, me.id);
          kept.push(w.id);
        }
      }
      if (blocked.length) {
        // Nothing was deleted: the transaction rolls back.
        throw new Blocked(
          `You are the only owner of ${blocked.join(", ")}. Make someone else an owner first.`,
        );
      }
      // Private pages only they could open would be unreachable for good.
      await q.run(
        `WITH RECURSIVE mine AS (
           SELECT p.id FROM pages p WHERE p.parent_id IS NULL AND p.is_private AND (
             EXISTS (SELECT 1 FROM page_permissions pp WHERE pp.page_id = p.id AND pp.principal_type = 'user' AND pp.principal_id = $1)
             OR EXISTS (SELECT 1 FROM dormant_private_owners d WHERE d.page_id = p.id AND d.user_id = $1)
           )
         ), sub AS (
           SELECT id, id AS root FROM mine
           UNION ALL
           SELECT c.id, s.root FROM pages c JOIN sub s ON c.parent_id = s.id
         ), shared AS (
           SELECT DISTINCT s.root FROM sub s JOIN dormant_private_owners d ON d.page_id = s.id WHERE d.user_id <> $1
           UNION
           SELECT DISTINCT s.root FROM sub s JOIN page_permissions pp ON pp.page_id = s.id
           WHERE pp.level <> 'none'
             AND NOT (pp.principal_type = 'user' AND pp.principal_id = $1)
             AND NOT (pp.principal_type = 'email' AND pp.principal_id = $2)
         )
         DELETE FROM pages WHERE id IN (SELECT id FROM mine WHERE id NOT IN (SELECT root FROM shared))`,
        [me.id, me.email.toLowerCase()],
      );
      await q.run(
        `DELETE FROM page_permissions WHERE (principal_type = 'user' AND principal_id = $1) OR (principal_type = 'email' AND principal_id = $2)`,
        [me.id, me.email.toLowerCase()],
      );
      await q.run("DELETE FROM workspace_invites WHERE email = $1", [me.email.toLowerCase()]);
      await q.run("DELETE FROM inbox_invites WHERE email = $1", [me.email.toLowerCase()]);
      // Sessions, settings, photo, memberships, favorites, visits, the Inbox, tokens and grants go with the row.
      await q.run("DELETE FROM users WHERE id = $1", [me.id]);
      return { gone, kept };
    }).catch((e) => {
      if (e instanceof Blocked) return { status: 400, error: e.message };
      throw e;
    });
    if ("error" in out) return res.status(out.status).json({ error: out.error });
    dropOtherSessions(me.id);
    for (const g of out.gone) await afterWorkspaceDeleted(g, me.id);
    for (const ws of out.kept) {
      emit({ type: "tree", workspaceId: ws });
      emit({ type: "access", workspaceId: ws });
    }
    const { maxAge: _drop, ...opts } = sessionCookieOptions();
    res.clearCookie(SESSION_COOKIE, opts);
    res.json({ ok: true });
  });
}

/** The account can't be deleted yet (rolls the transaction back). */
class Blocked extends Error {}
