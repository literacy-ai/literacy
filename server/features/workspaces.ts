import { downloadFilename } from "../../shared/filename.ts";
// Workspaces: the switcher, workspace settings and members, and starter pages.
//
// Owners manage memberships. Server policy controls registration and shared onboarding.
import { allowedOnServer, canCreateWorkspace, canDeleteWorkspace } from "../accessPolicy.ts";
import { Router, type NextFunction, type Request, type Response } from "express";
import crypto from "node:crypto";
import { sendRemote } from "../storage.ts";
import { retireUploads, removeRetired } from "../uploadCleanup.ts";
import path from "node:path";
import {
  loadChains,
  isRemoved,
  lockPermissions,
  clearRemoved,
  clearWorkspaceInvite,
  createOwnedWorkspace,
  MAX_OWNED,
  lock,
  lockMembers,
  markAddedBy,
  q,
  removeFromWorkspace,
  setLastWorkspace,
  setRole,
  tx,
  uploadOwner,
  workspaceRole,
  type Role,
} from "../db.ts";
import { userFromCookieHeader, WORKSPACE_HEADER } from "../auth.ts";
import { bearerFrom, revokePersonalTokens, verifyToken, workspaceForToken } from "./agent/tokens.ts";
import { PUBLIC_URL } from "./agent/common.ts";
import { emit } from "../events.ts";
import { refreshUserAccess } from "../collab.ts";
import { isWorkspaceEmpty, seedWorkspace } from "../seed.ts";
import { unreadByWorkspace } from "./inbox.ts";
import type { IncomingWorkspaceInvite, WorkspaceMembers, WorkspaceSummary } from "../../shared/types.ts";
import { forgetWorkspaceViews } from "./pageViews.ts";
import { PUBLISHING, publicCache, unpublishWorkspace } from "./publishing.ts";

import { INVITES_OFF, options } from "../serverOptions.ts";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$|^[^\s@]+@local$/;
const MAX_INVITES = 50;

const ROLES: Role[] = ["owner", "member", "guest"];

// An invitation can add access, never downgrade an existing role.
function addsAccess(current: Role | null, offered: Role) {
  return !current || ROLES.indexOf(offered) < ROLES.indexOf(current);
}

export const workspacesRouter = Router();
export const workspaceInvitationsRouter = Router();

// ---------------------------------------------------------------------------
// Starter pages for first sign-in and shared onboarding (web app or agent).

const seeded = new Set<string>();
const seeding = new Map<string, Promise<void>>();

/**
 * Add the starter pages unless the workspace had its turn. The workspace row is locked while
 * seeding, so requests at the same time (also on other servers) wait for the one that seeds and
 * then see every starter page.
 */
async function seedOnce(workspaceId: string, ownerId: string) {
  let run = seeding.get(workspaceId);
  if (!run) {
    run = (async () => {
      try {
        await tx(async () => {
          // NO KEY UPDATE: pages can still be added to the workspace meanwhile (their foreign key
          // check does not wait); a second seeder does.
          const row = await q.maybe<{ seeded_at: number | null }>("SELECT seeded_at FROM workspaces WHERE id = $1 FOR NO KEY UPDATE", [
            workspaceId,
          ]);
          if (!row || row.seeded_at) return;
          try {
            await tx(async () => {
              if (!(await isWorkspaceEmpty(workspaceId))) return;
              await seedWorkspace(ownerId, process.env.SAMPLE_CONTENT === "full", workspaceId);
            });
          } catch (e) {
            console.error("seeding workspace failed", workspaceId, e);
          }
          await q.run("UPDATE workspaces SET seeded_at = $1 WHERE id = $2", [Date.now(), workspaceId]);
        });
        seeded.add(workspaceId);
      } catch (e) {
        console.error("seeding workspace failed", workspaceId, e);
      } finally {
        seeding.delete(workspaceId);
      }
    })();
    seeding.set(workspaceId, run);
  }
  await run;
}

/**
 * Only workspaces with pending onboarding get starter pages. Guests never seed
 * (starter pages belong to a member).
 */
export async function workspaceReady(req: Request, _res: Response, next: NextFunction) {
  const ws = req.workspaceId;
  if (!ws || seeded.has(ws)) return next();
  const row = await q.maybe<{ seeded_at: number | null; role: Role | null }>(
    `SELECT w.seeded_at, m.role FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = $2 WHERE w.id = $1`,
    [ws, req.user!.id],
  );
  if (!row || row.seeded_at) {
    seeded.add(ws);
    return next();
  }
  if (row.role === "owner" || row.role === "member") await seedOnce(ws, req.user!.id);
  next();
}

// ---------------------------------------------------------------------------
// Reading

/** Every workspace the user belongs to, as the switcher shows them (two queries, run at once). */
export async function workspaceSummaries(userId: string): Promise<WorkspaceSummary[]> {
  const [unread, rows] = await Promise.all([
    unreadByWorkspace(userId),
    q.all<{ id: string; name: string; icon: string | null; role: Role; members: number; page_views: boolean; publishing: boolean }>(
      `SELECT w.id, w.name, w.icon, m.role, w.page_views, w.publishing,
         (SELECT COUNT(*) FROM workspace_members x WHERE x.workspace_id = w.id AND x.role IN ('owner', 'member')) AS members
       FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = $1 ORDER BY m.created_at, w.created_at`,
      [userId],
    ),
  ]);
  return rows.map((w) => ({ id: w.id, name: w.name, icon: w.icon, role: w.role, members: w.members, unread: unread.get(w.id) ?? 0, pageViews: w.page_views,
    publishing: PUBLISHING ? w.publishing : null }));
}

async function summaryOf(userId: string, workspaceId: string): Promise<WorkspaceSummary> {
  return (await workspaceSummaries(userId)).find((w) => w.id === workspaceId)!;
}

async function membersOf(workspaceId: string, viewerId: string): Promise<WorkspaceMembers> {
  const [rows, inviteRows, viewerRole] = await Promise.all([
    q.all<{ id: string; name: string; email: string; avatar: string | null; color: string; role: Role }>(
      `SELECT u.id, u.name, u.email, u.avatar, u.color, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = $1 ORDER BY u.name COLLATE "C"`,
      [workspaceId],
    ),
    q.all<{ email: string; role: Role; inviter: string | null; created_at: number }>(
      `SELECT i.email, i.role, u.name AS inviter, i.created_at FROM workspace_invites i LEFT JOIN users u ON u.id = i.invited_by
       WHERE i.workspace_id = $1 ORDER BY i.created_at DESC`,
      [workspaceId],
    ),
    workspaceRole(viewerId, workspaceId),
  ]);
  const members = rows
    .map((u) => ({ id: u.id, name: u.name, email: u.email, avatar: u.avatar, color: u.color, role: u.role, you: u.id === viewerId }))
    .sort((a, b) => Number(b.you) - Number(a.you) || ROLES.indexOf(a.role) - ROLES.indexOf(b.role) || a.name.localeCompare(b.name));
  const invites = inviteRows.map((r) => ({ email: r.email, role: r.role, invitedBy: r.inviter ?? null, createdAt: r.created_at }));
  return { members, invites, canManage: viewerRole === "owner" };
}

/** The caller's role in the workspace named in the URL; 404 when they are not in it (or a token works elsewhere). */
async function roleIn(req: Request, res: Response): Promise<Role | null> {
  const id = String(req.params.id);
  const crossWorkspace = req.authVia === "session";
  const role = crossWorkspace || id === req.workspaceId ? await workspaceRole(req.user!.id, id) : null;
  if (!role) res.status(404).json({ error: "Workspace not found" });
  return role;
}

async function ownerOnly(req: Request, res: Response, what = "manage this workspace"): Promise<boolean> {
  const role = await roleIn(req, res);
  if (!role) return false;
  if (role !== "owner" || req.authVia !== "session") {
    res.status(403).json({ error: `Only workspace owners can ${what}.` });
    return false;
  }
  return true;
}

function invitesOn(res: Response): boolean {
  if (options.invites) return true;
  res.status(403).json({ error: INVITES_OFF });
  return false;
}

/** Tell everyone in a workspace (and anyone just removed) that their workspace list changed. */
export async function tellMembers(workspaceId: string, also: string[] = []) {
  const ids = await q.values<string>("SELECT user_id FROM workspace_members WHERE workspace_id = $1", [workspaceId]);
  for (const id of new Set([...ids, ...also])) emit({ type: "workspaces", userId: id });
}

/** Pending recipients also need to see a rename or deletion. They are not yet members. */
async function tellInvitees(workspaceId: string) {
  const invited = await q.values<string>(
    "SELECT u.id FROM workspace_invites i JOIN users u ON u.email = i.email WHERE i.workspace_id = $1", [workspaceId],
  );
  for (const userId of invited) emit({ type: "workspace-invitations", userId });
}

/** Losing ownership invalidates outstanding owner offers, even if the sender is promoted again. */
export async function revokeOwnerInvites(workspaceId: string, senderId: string) {
  const recipients = await q.values<string>(
    `WITH cancelled AS (
       DELETE FROM workspace_invites WHERE workspace_id = $1 AND invited_by = $2 AND role = 'owner' RETURNING email
     ) SELECT u.id FROM cancelled JOIN users u USING (email)`,
    [workspaceId, senderId],
  );
  for (const userId of recipients) emit({ type: "workspace-invitations", userId });
}

/** A role change or removal changes what someone can open: sidebars, open pages and editors follow. Call after commit. */
async function accessChanged(workspaceId: string, userId: string) {
  await refreshUserAccess(userId);
  emit({ type: "tree", workspaceId });
  emit({ type: "access", workspaceId });
  emit({ type: "workspaces", userId });
}


/**
 * Lock the members of a workspace, then check again that the caller is an owner: ownerOnly ran
 * before the lock, and a demotion or removal may have committed since. Call first in the
 * transaction; when it says no, change nothing and answer notOwner().
 */
async function lockAsOwner(req: Request, workspaceId: string): Promise<boolean> {
  await lockMembers(workspaceId);
  return (await workspaceRole(req.user!.id, workspaceId)) === "owner";
}

const notOwner = (what: string) => ({ status: 403, error: `Only workspace owners can ${what}.` });

const owners = async (workspaceId: string) =>
  (await q.value<number>("SELECT COUNT(*) FROM workspace_members WHERE workspace_id = $1 AND role = 'owner'", [workspaceId])) ?? 0;

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const name = v.replace(/\s+/g, " ").trim().slice(0, 100);
  return name || null;
}

/** One letter or emoji (the first grapheme), or null for the name's first letter. */
function cleanIcon(v: unknown): string | null | undefined {
  if (v === null || v === "") return null;
  if (typeof v !== "string") return undefined;
  const first = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(v.trim())][0]?.segment ?? "";
  return first ? first.slice(0, 16) : null;
}

// ---------------------------------------------------------------------------
// Routes

workspacesRouter.get("/workspaces", async (req, res) => {
  const all = await workspaceSummaries(req.user!.id);
  // A token or OAuth grant knows only its own workspace.
  res.json(req.authVia === "session" ? all : all.filter((w) => w.id === req.workspaceId));
});

/** Create an empty workspace owned by the caller. */
workspacesRouter.post("/workspaces", async (req, res) => {
  const u = req.user!;
  if (req.authVia !== "session") return res.status(403).json({ error: "Create workspaces in the browser." });
  if (!canCreateWorkspace(u.email)) return res.status(403).json({ error: "Your account can't create workspaces on this server." });
  const name = cleanName(req.body?.name);
  if (!name) return res.status(400).json({ error: "Give the workspace a name" });
  const icon = cleanIcon(req.body?.icon) ?? null;
  const id = await tx(() => createOwnedWorkspace(u.id, name, icon));
  if (!id) return res.status(400).json({ error: `You can own ${MAX_OWNED === 1 ? "one workspace" : `${MAX_OWNED} workspaces`} on this server. Leave one before creating another.` });
  await setLastWorkspace(u.id, id);
  emit({ type: "workspaces", userId: u.id });
  res.json(await summaryOf(u.id, id));
});

/** Rename or change the icon (owners). */
workspacesRouter.patch("/workspaces/:id", async (req, res) => {
  if (!(await ownerOnly(req, res, "change workspace settings"))) return;
  const id = String(req.params.id);
  const b = req.body ?? {};
  let name: string | null | undefined;
  let icon: string | null | undefined;
  if (b.name !== undefined) {
    name = cleanName(b.name);
    if (!name) return res.status(400).json({ error: "Give the workspace a name" });
  }
  if (b.icon !== undefined) {
    icon = cleanIcon(b.icon);
    if (icon === undefined) return res.status(400).json({ error: "icon must be one letter or emoji, or null" });
  }
  if (b.pageViews !== undefined && typeof b.pageViews !== "boolean") return res.status(400).json({ error: "pageViews must be true or false" });
  if (b.publishing !== undefined && typeof b.publishing !== "boolean") return res.status(400).json({ error: "publishing must be true or false" });
  const done = await tx(async () => {
    if (!(await lockAsOwner(req, id))) return false;
    if (name !== undefined) await q.run("UPDATE workspaces SET name = $1 WHERE id = $2", [name, id]);
    if (b.icon !== undefined) await q.run("UPDATE workspaces SET icon = $1 WHERE id = $2", [icon, id]);
    if (b.pageViews !== undefined) {
      await q.run("UPDATE workspaces SET page_views = $1 WHERE id = $2", [b.pageViews, id]);
      // Off: the views are not kept either. Turned on again, they start over.
      if (!b.pageViews) await forgetWorkspaceViews(id);
    }
    if (b.publishing !== undefined) {
      // The same lock as publishing a page, so none is published as it turns off.
      await lockPermissions(id);
      await q.run("UPDATE workspaces SET publishing = $1 WHERE id = $2", [b.publishing, id]);
      if (!b.publishing) await unpublishWorkspace(id);
    }
    return true;
  });
  if (!done) return res.status(403).json({ error: notOwner("change workspace settings").error });
  if (b.publishing === false) publicCache.clear(id);
  if (name !== undefined) await tellInvitees(id);
  await tellMembers(id);
  res.json(await summaryOf(req.user!.id, id));
});

/** People and pending invites (owners and members; guests only see pages shared with them). */
workspacesRouter.get("/workspaces/:id/members", async (req, res) => {
  const role = await roleIn(req, res);
  if (!role) return;
  if (req.authVia !== "session") return res.status(403).json({ error: "Manage workspace members in the browser." });
  if (role === "guest") return res.status(403).json({ error: "Guests can't see the members of this workspace." });
  res.json(await membersOf(String(req.params.id), req.user!.id));
});

// Recipients may have no workspace yet. These routes require a browser session and
// expose only invitations to that account, never the workspace's pages or members.
workspaceInvitationsRouter.get("/", async (req, res) => {
  const invitations = !options.invites ? [] : await q.all<IncomingWorkspaceInvite>(
    `SELECT i.id, w.id AS "workspaceId", w.name, i.role, u.name AS "invitedBy"
     FROM workspace_invites i JOIN workspaces w ON w.id = i.workspace_id
     LEFT JOIN users u ON u.id = i.invited_by
     WHERE i.email = $1 ORDER BY i.created_at DESC`,
    [req.user!.email],
  );
  res.set("Cache-Control", "no-store").json(invitations);
});

workspaceInvitationsRouter.post("/:id", async (req, res) => {
  if (!invitesOn(res)) return;
  const { id: userId, email } = req.user!;
  const action = req.body?.action;
  if (action !== "accept" && action !== "decline") return res.status(400).json({ error: "Choose accept or decline." });
  const invitation = String(req.params.id);
  const result = await tx(async () => {
    const ws = await q.value<string>("SELECT workspace_id FROM workspace_invites WHERE email = $1 AND id::text = $2", [email, invitation]);
    if (!ws) return null;
    // Serialize with cancellation, re-invitation, account changes and removal.
    await lockMembers(ws);
    await lock("email", email);
    const invite = await q.maybe<{ role: Role; invited_by: string | null }>(
      `DELETE FROM workspace_invites WHERE workspace_id = $1 AND email = $2 AND id::text = $3
       AND EXISTS (SELECT 1 FROM users WHERE id = $4 AND email = $2)
       RETURNING role, invited_by`, [ws, email, invitation, userId],
    );
    if (!invite) return null;
    if (action === "accept") {
      if (invite.role === "owner" && (!invite.invited_by || (await workspaceRole(invite.invited_by, ws)) !== "owner")) return null;
      const current = await workspaceRole(userId, ws);
      if (addsAccess(current, invite.role)) {
        await clearRemoved(email, ws);
        await setRole(userId, invite.role, ws);
        await markAddedBy(userId, ws, invite.invited_by ?? "invite");
      }
    }
    return ws;
  });
  if (!result) return res.status(404).json({ error: "This invitation is no longer available." });
  emit({ type: "workspace-invitations", userId });
  if (action === "accept") await accessChanged(result, userId);
  await tellMembers(result);
  res.json({ ok: true });
});

/** Invite by email. Only explicit acceptance can turn the invitation into membership. */
workspacesRouter.post("/workspaces/:id/invites", async (req, res) => {
  if (!invitesOn(res)) return;
  if (!(await ownerOnly(req, res, "invite people"))) return;
  const id = String(req.params.id);
  const role = req.body?.role ?? "member";
  if (!ROLES.includes(role)) return res.status(400).json({ error: "role must be owner, member or guest" });
  if (role === "owner" && req.body.confirmOwner !== true) {
    return res.status(400).json({ error: "Confirm the workspace owner invitation." });
  }
  const raw: unknown[] = Array.isArray(req.body?.emails) ? req.body.emails : [];
  const emails = [...new Set(raw.filter((e): e is string => typeof e === "string").map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!emails.length) return res.status(400).json({ error: "No one to invite" });
  if (emails.length > MAX_INVITES) return res.status(400).json({ error: `At most ${MAX_INVITES} people at once` });
  const bad = emails.find((e) => !EMAIL_RE.test(e) || e.length > 200);
  if (bad) return res.status(400).json({ error: `"${bad}" is not an email address` });
  if (emails.some(email => !allowedOnServer(email))) {
    return res.status(403).json({ error: "This server restricts invitations to approved addresses." });
  }
  const done = await tx(async () => {
    if (!(await lockAsOwner(req, id))) return false;
    // In a fixed order, so two invites of the same people never wait on each other.
    for (const email of [...emails].sort()) {
      await lock("email", email);
      const uid = await q.value<string>("SELECT id FROM users WHERE email = $1", [email]);
      if (uid && !addsAccess(await workspaceRole(uid, id), role)) continue;
      await q.run(
        `INSERT INTO workspace_invites (workspace_id, email, role, invited_by, created_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (workspace_id, email) DO UPDATE SET id = DEFAULT, role = EXCLUDED.role,
         invited_by = EXCLUDED.invited_by, created_at = EXCLUDED.created_at`,
        [id, email, role, req.user!.id, Date.now()],
      );
      if (uid) emit({ type: "workspace-invitations", userId: uid });
    }
    return true;
  });
  if (!done) return res.status(403).json({ error: notOwner("invite people").error });
  await tellMembers(id);
  res.json(await membersOf(id, req.user!.id));
});

/** Cancel a pending invite: { email }. */
workspacesRouter.delete("/workspaces/:id/invites", async (req, res) => {
  if (!(await ownerOnly(req, res, "manage invites"))) return;
  const id = String(req.params.id);
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : String(req.query.email ?? "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "email is required" });
  const done = await tx(async () => {
    if (!(await lockAsOwner(req, id))) return false;
    await q.run("DELETE FROM workspace_invites WHERE workspace_id = $1 AND email = $2", [id, email]);
    const uid = await q.value<string>("SELECT id FROM users WHERE email = $1", [email]);
    if (uid) emit({ type: "workspace-invitations", userId: uid });
    return true;
  });
  if (!done) return res.status(403).json({ error: notOwner("manage invites").error });
  await tellMembers(id);
  res.json(await membersOf(id, req.user!.id));
});

/** Change someone's role: { role: "owner" | "member" | "guest" }. A workspace keeps at least one owner. */
workspacesRouter.patch("/workspaces/:id/members/:userId", async (req, res) => {
  if (!(await ownerOnly(req, res, "change roles"))) return;
  const id = String(req.params.id);
  const target = String(req.params.userId);
  const role = req.body?.role;
  if (!ROLES.includes(role)) return res.status(400).json({ error: "role must be owner, member or guest" });
  const out = await tx(async () => {
    if (!(await lockAsOwner(req, id))) return notOwner("change roles");
    const cur = await workspaceRole(target, id);
    if (!cur) return { status: 404, error: "Not a member of this workspace" };
    if (cur === "owner" && role !== "owner" && (await owners(id)) <= 1) return { status: 400, error: "A workspace needs at least one owner." };
    if (cur === role) return { changed: false };
    await q.run("UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3", [role, id, target]);
    if (cur === "owner") await revokeOwnerInvites(id, target);
    await clearWorkspaceInvite(target, id);
    // An owner's choice: signing in again doesn't change it back.
    await markAddedBy(target, id, req.user!.id);
    return { changed: true };
  });
  if ("error" in out) return res.status(out.status!).json({ error: out.error });
  if (out.changed) {
    await accessChanged(id, target);
    await tellMembers(id);
  }
  res.json(await membersOf(id, req.user!.id));
});

/**
 * Remove someone: they lose the workspace, every page of it shared with them, and their API
 * tokens and OAuth grants for it. Pages they made stay. They can't sign in to it or be given
 * its pages again until an owner invites them.
 */
workspacesRouter.delete("/workspaces/:id/members/:userId", async (req, res) => {
  if (!(await ownerOnly(req, res, "remove people"))) return;
  const id = String(req.params.id);
  const target = String(req.params.userId);
  const error = await tx(async () => {
    if (!(await lockAsOwner(req, id))) return notOwner("remove people");
    const cur = await workspaceRole(target, id);
    if (!cur) return { status: 404, error: "Not a member of this workspace" };
    if (cur === "owner" && (await owners(id)) <= 1) return { status: 400, error: "A workspace needs at least one owner." };
    await cutOff(target, id, req.user!.id);
    return null;
  });
  if (error) return res.status(error.status).json({ error: error.error });
  await accessChanged(id, target);
  await tellMembers(id, [target]);
  res.json(await membersOf(id, req.user!.id));
});

/** Take someone out of a workspace (inside the transaction). Notify clients after commit. */
async function cutOff(userId: string, workspaceId: string, removedBy?: string) {
  await revokeOwnerInvites(workspaceId, userId);
  await removeFromWorkspace(userId, workspaceId, removedBy);
  await revokePersonalTokens(userId, workspaceId);
}

/** Leave a workspace. The last owner must make someone else owner first. */
workspacesRouter.post("/workspaces/:id/leave", async (req, res) => {
  if (req.authVia !== "session") return res.status(403).json({ error: "Leave workspaces in the browser." });
  const role = await roleIn(req, res);
  if (!role) return;
  const id = String(req.params.id);
  const me = req.user!.id;
  const error = await tx(async () => {
    await lockMembers(id);
    const cur = await workspaceRole(me, id);
    if (!cur) return null;
    if (cur === "owner" && (await owners(id)) <= 1) {
      const others = (await q.value<number>("SELECT COUNT(*) FROM workspace_members WHERE workspace_id = $1 AND user_id <> $2", [id, me])) ?? 0;
      return others ? "You're the only owner. Make someone else an owner first." : "You're the only person in this workspace, so you can't leave it.";
    }
    await cutOff(me, id);
    return null;
  });
  if (error) return res.status(400).json({ error });
  await accessChanged(id, me);
  await tellMembers(id, [me]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Deleting a workspace

export type DeletedWorkspace = { members: string[]; files: number };

/**
 * Delete a workspace and everything in it (inside a transaction that holds its members lock):
 * pages with their documents, history, comments and sharing, members and invites, the Inbox
 * entries, personal tokens for it, and its uploaded files. Then call
 * afterWorkspaceDeleted() once it commits.
 */
export async function deleteWorkspaceRows(workspaceId: string): Promise<DeletedWorkspace> {
  // Takes turns with sharing changes in the workspace, like removing a member does.
  await lockPermissions(workspaceId);
  const members = await q.values<string>("SELECT user_id FROM workspace_members WHERE workspace_id = $1", [workspaceId]);
  await tellInvitees(workspaceId);
  const files = await retireUploads(workspaceId, null);
  await q.run("DELETE FROM api_tokens WHERE workspace_id = $1", [workspaceId]);
  await q.run("UPDATE users SET last_workspace = NULL WHERE last_workspace = $1", [workspaceId]);
  // Everything else hangs off the workspace or its pages (ON DELETE CASCADE).
  await q.run("DELETE FROM workspaces WHERE id = $1", [workspaceId]);
  return { members, files };
}

/** After the deletion committed: open editors of its pages close, its people's switchers update, its files go. */
export async function afterWorkspaceDeleted(gone: DeletedWorkspace, skipUser?: string) {
  for (const uid of gone.members) {
    if (uid === skipUser) continue;
    await refreshUserAccess(uid);
    emit({ type: "workspaces", userId: uid });
  }
  if (gone.files) await removeRetired().catch(() => console.warn("[storage] Will retry workspace file cleanup"));
}

/**
 * Delete the whole workspace (owners, in the browser): { confirm: its exact name }.
 * Everyone in it loses it at once. Someone left with no workspace gets a new one of their own
 * the next time they open the app.
 */
workspacesRouter.delete("/workspaces/:id", async (req, res) => {
  if (req.authVia !== "session") return res.status(403).json({ error: "Delete workspaces in the browser." });
  if (!(await ownerOnly(req, res, "delete this workspace"))) return;
  const id = String(req.params.id);
  if (!canDeleteWorkspace(id)) return res.status(403).json({ error: "This workspace is used for new accounts. Contact the server administrator." });
  const confirm = typeof req.body?.confirm === "string" ? req.body.confirm.trim() : "";
  const out = await tx(async () => {
    if (!(await lockAsOwner(req, id))) return notOwner("delete this workspace");
    const name = await q.value<string>("SELECT name FROM workspaces WHERE id = $1", [id]);
    if (name === null) return { status: 404, error: "Workspace not found" };
    if (confirm !== name.trim()) return { status: 400, error: "Type the workspace name to confirm." };
    return deleteWorkspaceRows(id);
  });
  if ("error" in out) return res.status(out.status).json({ error: out.error });
  await afterWorkspaceDeleted(out);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Invite link: anyone who opens it and may sign in joins as a member.

const INVITE_TOKEN = /^[A-Za-z0-9_-]{32}$/;
const inviteUrl = (token: string) => `${PUBLIC_URL}/auth/join/${token}`;

async function inviteLinkOf(workspaceId: string) {
  const token = await q.value<string>("SELECT token FROM workspace_invite_links WHERE workspace_id = $1", [workspaceId]);
  return { enabled: !!token, url: token ? inviteUrl(token) : null };
}

workspacesRouter.get("/workspaces/:id/invite-link", async (req, res) => {
  if (!invitesOn(res)) return;
  if (!(await ownerOnly(req, res, "see the invite link"))) return;
  res.json(await inviteLinkOf(String(req.params.id)));
});

/** Turn the invite link on or off: { enabled }. Off forgets the link; on again makes a new one. */
workspacesRouter.put("/workspaces/:id/invite-link", async (req, res) => {
  if (!invitesOn(res)) return;
  if (req.authVia !== "session") return res.status(403).json({ error: "Manage the invite link in the browser." });
  if (!(await ownerOnly(req, res, "change the invite link"))) return;
  const id = String(req.params.id);
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "enabled must be true or false" });
  const done = await tx(async () => {
    if (!(await lockAsOwner(req, id))) return false;
    if (req.body.enabled) {
      await q.run(
        `INSERT INTO workspace_invite_links (workspace_id, token, created_by, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id) DO NOTHING`,
        [id, crypto.randomBytes(24).toString("base64url"), req.user!.id, Date.now()],
      );
    } else {
      await q.run("DELETE FROM workspace_invite_links WHERE workspace_id = $1", [id]);
    }
    return true;
  });
  if (!done) return res.status(403).json({ error: notOwner("change the invite link").error });
  res.json(await inviteLinkOf(id));
});

/** The workspace an invite link leads to, while the link is on. */
export async function inviteLinkWorkspace(token: string): Promise<{ id: string; name: string; icon: string | null } | null> {
  if (!options.invites || !INVITE_TOKEN.test(token)) return null;
  return q.maybe<{ id: string; name: string; icon: string | null }>(
    "SELECT w.id, w.name, w.icon FROM workspace_invite_links l JOIN workspaces w ON w.id = l.workspace_id WHERE l.token = $1",
    [token],
  );
}

/**
 * Join through an invite link: a member from now on (a guest becomes a member; members and
 * owners stay as they are). Refused when the link was turned off meanwhile, or when an owner
 * removed this person (only an owner's invite by email lets them back in).
 */
export async function joinByInviteLink(user: { id: string; email: string }, token: string): Promise<{ workspaceId: string } | { error: string }> {
  const ws = await inviteLinkWorkspace(token);
  if (!ws) return { error: "This invite link is no longer valid. Ask for a new one." };
  const out = await tx(async () => {
    // The same lock as turning the link off, changing roles and removing people.
    await lockMembers(ws.id);
    if (!(await q.value("SELECT 1 FROM workspace_invite_links WHERE workspace_id = $1 AND token = $2", [ws.id, token]))) {
      return { error: "This invite link is no longer valid. Ask for a new one." };
    }
    if (await isRemoved(user.email, ws.id)) return { error: `You were removed from ${ws.name}. Ask an owner to invite you again.` };
    const cur = await workspaceRole(user.id, ws.id);
    if (!cur) {
      await q.run("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'member', $3)", [ws.id, user.id, Date.now()]);
    } else if (cur === "guest") {
      await q.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", [ws.id, user.id]);
    }
    await clearWorkspaceInvite(user.id, ws.id, "member");
    await setLastWorkspace(user.id, ws.id);
    return { changed: !cur || cur === "guest" };
  });
  if (out.error !== undefined) return { error: out.error };
  if (out.changed) {
    await accessChanged(ws.id, user.id);
    await tellMembers(ws.id);
  }
  return { workspaceId: ws.id };
}

// ---------------------------------------------------------------------------
// Uploaded files

export async function readableUpload(userId: string, name: string, tokenWorkspace?: string) {
  const owner = await uploadOwner(name);
  if (!owner || (tokenWorkspace !== undefined && tokenWorkspace !== owner.workspaceId)) return undefined;
  // A workspace membership alone does not grant access to private attachments.
  let allowed: boolean;
  if (owner.pageId) {
    // The upload record, its source page and any imported references must
    // agree on the workspace, including when a referenced page has gone.
    const ids = [owner.pageId, ...(owner.imported ?? [])];
    const { nodes, access } = await loadChains(userId, ids);
    allowed = ids.some(id => nodes.get(id)?.workspaceId === owner.workspaceId && !!access(id));
  } else {
    const role = await workspaceRole(userId, owner.workspaceId);
    allowed = role === "owner" || role === "member";
  }
  return allowed ? owner : undefined;
}

/**
 * GET /uploads/<file>: readers of its page, or members for a workspace file. A token gets only files of its own workspace. Anyone else gets 404, whether
 * the file exists or not.
 */
export async function uploadAccess(req: Request, res: Response, next: NextFunction) {
  let userId: string;
  let tokenWorkspace: string | undefined;
  if (/^Bearer\s/i.test(req.headers.authorization ?? "")) {
    const raw = bearerFrom(req.headers.authorization);
    const auth = raw ? await verifyToken(raw) : null;
    if (!auth) return res.status(401).json({ error: "Invalid or expired token" });
    userId = auth.user.id;
    tokenWorkspace = workspaceForToken(auth, req.get(WORKSPACE_HEADER), req.method);
    if (!tokenWorkspace) return res.status(404).end();
  } else {
    const user = await userFromCookieHeader(req.headers.cookie);
    if (!user) return res.status(401).json({ error: "Not signed in" });
    userId = user.id;
  }
  let name = "";
  try {
    const decoded = decodeURIComponent(req.path);
    name = path.posix.basename(decoded);
    if (!name || decoded !== "/" + name) return res.status(404).end();
  } catch {
    return res.status(404).end();
  }
  if (!["GET", "HEAD"].includes(req.method)) return res.status(404).end();
  const owner = await readableUpload(userId, name, tokenWorkspace);
  if (!owner) return res.status(404).end();
  res.locals.uploadFilename = req.query.download === "1"
    ? downloadFilename(req.query.filename, owner.originalName)
    : owner.originalName;
  if (owner.key) return sendRemote(owner.key, name, req, res);
  next();
}
