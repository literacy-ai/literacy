import { allowedOnServer } from "../accessPolicy.ts";
import { INVITES_OFF, options } from "../serverOptions.ts";
// Per-page sharing: invite members or guests (by email)
// at a level, change or remove people (also access inherited from a parent page),
// and set general access ("Everyone at <workspace>") on a page.
//
// Levels: full (edit, share, delete) > edit > comment > view. Access is inherited
// by sub-pages; the row nearest to a page wins (see pageAccess in db.ts).
import { Router, type Request, type Response } from "express";
import {
  DEFAULT_WORKSPACE,
  atLeast,
  deletePermission,
  effectivePermissions,
  ensureRole,
  getPage,
  getUser,
  getUsers,
  getWorkspace,
  isLevel,
  isMember,
  isRemoved,
  loadChains,
  levelsForUsers,
  lockPermissions,
  newId,
  pageAccess,
  lock,
  q,
  setPermission,
  tx,
  updatePage,
  type Chains,
  type PermissionRow,
} from "../db.ts";
import { emit } from "../events.ts";
import { refreshAccess } from "../collab.ts";
import { forbiddenMessage, pageFor } from "../guard.ts";
import { notifyAccessRequest, resolveAccessRequestNotifications } from "./inbox.ts";
import { PUBLIC_URL } from "./agent/common.ts";
import { PublishRefused, publicCache, publish, publishInfo, unpublish, type PublishInfo } from "./publishing.ts";
import type { AccessLevel, Page, User } from "../../shared/types.ts";

export const sharingRouter = Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$|^[^\s@]+@local$/;
const MAX_INVITES = 50;

type Crumb = { id: string; title: string; icon: string | null; kind: string };

export type SharePerson = {
  type: "user" | "email";
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  color: string | null;
  level: AccessLevel;
  guest: boolean;
  you: boolean;
  /** Set when the access comes from a parent page. title is null when the viewer cannot see that page. */
  inheritedFrom: (Crumb & { visible: boolean }) | null;
};

export type ShareInfo = {
  pageId: string;
  unlinked: boolean;
  level: AccessLevel;
  canShare: boolean;
  link: string;
  workspace: {
    id: string;
    name: string;
    level: AccessLevel | null;
    inheritedFrom: (Crumb & { visible: boolean }) | null;
    isTopLevel: boolean;
  };
  people: SharePerson[];
  /** "Anyone on the web with link" in General access. null: this server does not publish. */
  publish: PublishInfo | null;
};

/** The parent page a row is inherited from (rows sit on the page or its ancestors, all in `chains`). */
function origin(row: PermissionRow, pageId: string, chains: Chains) {
  if (row.pageId === pageId) return null;
  const p = chains.nodes.get(row.pageId);
  if (!p) return null;
  const visible = !!chains.access(p.id);
  return {
    ...(visible ? { id: p.id, title: p.title, icon: p.icon, kind: p.kind } : { id: p.id, title: "", icon: null, kind: p.kind }),
    visible,
  };
}

/** Who has access to a page and how, as the Share menu shows it. A fixed number of queries, run at once. */
export async function shareInfo(page: Page, viewer: User, level: AccessLevel): Promise<ShareInfo> {
  const wsId = wsOf(page);
  const [eff, chains, ws, roleRows] = await Promise.all([
    effectivePermissions(page.id),
    loadChains(viewer.id, [page.id]),
    getWorkspace(wsId),
    q.all<{ user_id: string; role: string }>("SELECT user_id, role FROM workspace_members WHERE workspace_id = $1", [wsId]),
  ]);
  const roles = new Map(roleRows.map((r) => [r.user_id, r.role]));
  const member = (id: string) => roles.get(id) === "owner" || roles.get(id) === "member";
  const viewerIsMember = member(viewer.id);
  const users = await getUsers([...eff.values()].filter((r) => r.type === "user").map((r) => r.id));
  const people: SharePerson[] = [];
  for (const row of eff.values()) {
    if (row.level === "none" || row.type === "workspace") continue;
    const u = row.type === "user" ? users.get(row.id) : null;
    if (row.type === "user" && !u) continue;
    // The pending principal's ID and fallback display name are both the address.
    if (row.type === "email" && !viewerIsMember) continue;
    const email = u ? u.email : row.id;
    people.push({
      type: row.type as "user" | "email",
      id: row.id,
      name: u?.name ?? row.id,
      // Guests see names, not other people's addresses.
      email: viewerIsMember || u?.id === viewer.id ? email : "",
      avatar: u?.avatar ?? null,
      color: u?.color ?? null,
      level: row.level as AccessLevel,
      guest: u ? !member(u.id) : true,
      you: u?.id === viewer.id,
      inheritedFrom: origin(row, page.id, chains),
    });
  }
  people.sort((a, b) => Number(b.you) - Number(a.you) || a.name.localeCompare(b.name));
  const general = eff.get(`workspace:${wsId}`);
  const publishing = await publishInfo(page, viewer.id, level, (id) => !!chains.access(id));
  return {
    pageId: page.id,
    unlinked: !!chains.nodes.get(page.id)?.sharingUnlinked,
    level,
    canShare: level === "full",
    link: `${PUBLIC_URL}/p/${page.id}`,
    workspace: {
      id: ws.id,
      name: ws.name,
      level: general && general.level !== "none" ? (general.level as AccessLevel) : null,
      inheritedFrom: general ? origin(general, page.id, chains) : null,
      isTopLevel: !page.parentId,
    },
    people,
    publish: publishing,
  };
}

/** The workspace a page belongs to: its general access is that workspace's. */
const wsOf = (page: Page) => page.workspaceId ?? DEFAULT_WORKSPACE;

/** With invitations off (INVITES=false), pages are shared only with people already in the workspace. */
async function mayShareWith(page: Page, type: "user" | "email", id: string): Promise<boolean> {
  if (options.invites) return true;
  return type === "user" && !!(await q.value("SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [wsOf(page), id]));
}

/** Someone an owner removed from the page's workspace gets none of its pages until an owner invites them again. */
async function removedMessage(page: Page, type: "user" | "email", id: string): Promise<string | null> {
  const u = type === "user" ? await getUser(id) : null;
  const email = u?.email ?? id;
  if (!allowedOnServer(email)) return "This server restricts invitations to approved addresses.";
  if (!(await isRemoved(email, wsOf(page)))) return null;
  return `${u?.name ?? email} was removed from ${(await getWorkspace(wsOf(page))).name}. An owner can invite them again in Settings > Members.`;
}

/** The page when the caller has full access (needed to change sharing). */
async function shareable(req: Request, res: Response): Promise<Page | null> {
  const hit = await pageFor(req.params.id, req.user!.id);
  if (!hit) {
    res.status(404).json({ error: "Not found" });
    return null;
  }
  if (!atLeast(hit.level, "full")) {
    res.status(403).json({ error: forbiddenMessage(hit.level, "full") });
    return null;
  }
  return hit.page;
}

/** A sharing change refused inside its transaction (rolled back), with the answer to give. */
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Lock the permissions of the page's workspace, then check again that the caller has full
 * access: shareable ran before the lock, and a change to their access may have committed since.
 * Call inside the transaction.
 */
async function lockAsSharer(page: Page, userId: string) {
  await lockPermissions(wsOf(page));
  const [level, current] = await Promise.all([pageAccess(page.id, userId), getPage(page.id)]);
  if (!level) throw new Refused(404, "Not found");
  if (!atLeast(level, "full")) throw new Refused(403, forbiddenMessage(level, "full"));
  if (!current || current.parentId !== page.parentId || current.isPrivate !== page.isPrivate)
    throw new Refused(409, "Page sharing changed. Reopen Share and try again.");
}

// Changing an inherited grant freezes the entire access list, including pending
// invitations. Adding a new person is additive and does not sever inheritance.
// The workspace permission lock covers this snapshot and the change that follows.
async function unlinkIfInherited(pageId: string, key: string, level: string) {
  let grants = await effectivePermissions(pageId);
  const before = grants.get(key);
  if (!before || before.pageId === pageId || before.level === level) return before;
  const emails = [...grants.values()].filter(g => g.type === "email").map(g => g.id).sort();
  if (emails.length) {
    // A sign-in can turn a pending email into a user grant while we wait.
    for (const email of emails) await lock("email", email);
    grants = await effectivePermissions(pageId);
    if (!grants.has(key)) throw new Refused(409, "The invitation changed. Reopen Share and try again.");
  }
  const inherited = [...grants.values()].filter(g => g.pageId !== pageId);
  await q.run(
    `INSERT INTO page_permissions (page_id, principal_type, principal_id, level, created_by, created_at)
     SELECT $1, type, id, level, "createdBy", "createdAt"
     FROM jsonb_to_recordset($2::jsonb) AS g(type text, id text, level text, "createdBy" text, "createdAt" bigint)`,
    [pageId, JSON.stringify(inherited)],
  );
  await q.run("UPDATE pages SET sharing_unlinked = true WHERE id = $1", [pageId]);
  return before;
}

/** Everyone affected sees the change at once: sidebars, open pages and open editors. Call after commit. */
async function changed(page: Page) {
  await refreshAccess(page.id);
  emit({ type: "tree", workspaceId: wsOf(page) });
  emit({ type: "page", id: page.id });
  if (page.databaseId) emit({ type: "database", id: page.databaseId });
}

/**
 * The person a level was given to: told through the "shared" event (the Inbox listens for it).
 * Add guest membership under the same permission lock as the grant so a concurrent
 * removal can't leave it behind. Events are delivered only after commit.
 */
async function granted(page: Page, type: "user" | "email", id: string, level: AccessLevel, by: string) {
  const u = type === "user" ? await getUser(id) : null;
  if (u && (await ensureRole(u.id, wsOf(page), "guest"))) emit({ type: "workspaces", userId: u.id });
  emit({
    type: "shared",
    pageId: page.id,
    userId: u?.id ?? null,
    email: u?.email ?? id,
    level,
    by,
  });
}

async function respond(req: Request, res: Response, page: Page) {
  const [fresh, level] = await Promise.all([getPage(page.id), pageAccess(page.id, req.user!.id)]);
  // The caller may have just removed their own access.
  if (!level || !fresh) return res.json({ pageId: page.id, level: null, removed: true });
  res.json(await shareInfo(fresh, req.user!, level));
}

sharingRouter.get("/pages/:id/sharing", async (req, res) => {
  const hit = await pageFor(req.params.id, req.user!.id);
  if (!hit) return res.status(404).json({ error: "Not found" });
  res.json(await shareInfo(hit.page, req.user!, hit.level));
});

/**
 * General access: { level: "full" | "edit" | "comment" | "view" | "none" }.
 * On a top-level page "none" makes it private (only invited people); on a sub-page it
 * overrides what the workspace inherits from the parent.
 */
sharingRouter.put("/pages/:id/sharing/general", async (req, res) => {
  const page = await shareable(req, res);
  if (!page) return;
  const level = req.body?.level;
  if (level !== "none" && !isLevel(level)) return res.status(400).json({ error: "level must be full, edit, comment, view or none" });
  const me = req.user!.id;
  try {
    await tx(async () => {
      await lockAsSharer(page, me);
      if (!page.parentId) {
        if (level === "none") await deletePermission(page.id, "workspace", wsOf(page));
        else await setPermission(page.id, "workspace", wsOf(page), level, me);
        const isPrivate = level === "none";
        if (page.isPrivate !== isPrivate) await updatePage(page.id, { isPrivate }, me);
      } else {
        await unlinkIfInherited(page.id, `workspace:${wsOf(page)}`, level);
        await setPermission(page.id, "workspace", wsOf(page), level, me);
      }
      // Whoever narrows general access keeps full access (their access may have come from it).
      if (!atLeast(await pageAccess(page.id, me), "full")) await setPermission(page.id, "user", me, "full", me);
      await keepFullAccess(page.id);
    });
  } catch (e) {
    return lastFullAccess(res, e);
  }
  await changed(page);
  await respond(req, res, page);
});

/**
 * Publish to web: PUT publishes the page and its sub-pages; DELETE unpublishes. Answers with the
 * Share menu, like the rest.
 */
sharingRouter.put("/pages/:id/publish", async (req, res) => {
  const page = await shareable(req, res);
  if (!page) return;
  try {
    await tx(async () => {
      await lockAsSharer(page, req.user!.id);
      await publish(page, req.user!.id);
    });
  } catch (e) {
    return publishRefused(res, e);
  }
  publicCache.clear(wsOf(page)); // after commit: a visit during the change may have cached the old page
  emit({ type: "access", workspaceId: wsOf(page) });
  await respond(req, res, page);
});

sharingRouter.delete("/pages/:id/publish", async (req, res) => {
  const page = await shareable(req, res);
  if (!page) return;
  try {
    await tx(async () => {
      await lockAsSharer(page, req.user!.id);
      await unpublish(page);
    });
  } catch (e) {
    return publishRefused(res, e);
  }
  publicCache.clear(wsOf(page)); // after commit: a visit during the change may have cached the old page
  emit({ type: "access", workspaceId: wsOf(page) });
  await respond(req, res, page);
});

function publishRefused(res: Response, e: unknown) {
  if (e instanceof Refused || e instanceof PublishRefused) return res.status(e.status).json({ error: e.message });
  throw e;
}

class LastFullAccess extends Error {}

/**
 * Someone must keep full access, or nobody could share or delete the page again.
 * Call inside the transaction that changed permissions: it rolls the change back.
 */
async function keepFullAccess(pageId: string) {
  for (const row of (await effectivePermissions(pageId)).values()) {
    if (row.level === "full" && row.type !== "email") return;
  }
  throw new LastFullAccess();
}

function lastFullAccess(res: Response, e: unknown) {
  if (e instanceof Refused) return res.status(e.status).json({ error: e.message });
  if (!(e instanceof LastFullAccess)) throw e;
  res.status(400).json({ error: "Someone needs to keep full access to this page." });
}

/**
 * Invite people: { people: [{ userId } | { email }], level }. An email that belongs to an
 * account shares with that user; any other email waits until someone signs in with it
 * (they join as a guest and see only what was shared with them).
 */
sharingRouter.post("/pages/:id/sharing/invite", async (req, res) => {
  const page = await shareable(req, res);
  if (!page) return;
  const level = req.body?.level ?? "edit";
  if (!isLevel(level)) return res.status(400).json({ error: "level must be full, edit, comment or view" });
  const list: unknown[] = Array.isArray(req.body?.people) ? req.body.people : [];
  if (!list.length) return res.status(400).json({ error: "No one to invite" });
  if (list.length > MAX_INVITES) return res.status(400).json({ error: `At most ${MAX_INVITES} people at once` });
  const targets: { type: "user" | "email"; id: string }[] = [];
  for (const p of list) {
    const o = (p && typeof p === "object" ? p : {}) as {
      userId?: unknown;
      email?: unknown;
    };
    if (typeof o.userId === "string" && o.userId) {
      if (!(await getUser(o.userId))) return res.status(400).json({ error: "Unknown user" });
      targets.push({ type: "user", id: o.userId });
    } else if (typeof o.email === "string") {
      const email = o.email.trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 200) return res.status(400).json({ error: `"${o.email}" is not an email address` });
      const uid = await q.value<string>("SELECT id FROM users WHERE email = $1", [email]);
      targets.push(uid ? { type: "user", id: uid } : { type: "email", id: email });
    } else return res.status(400).json({ error: "Each person needs a userId or an email" });
  }
  for (const t of targets) if (!(await mayShareWith(page, t.type, t.id))) return res.status(403).json({ error: INVITES_OFF });
  const me = req.user!.id;
  try {
    await tx(async () => {
      await lockAsSharer(page, me);
      // Under the lock: a removal of one of them takes it too, so none slips in between.
      for (const t of targets) {
        const removed = await removedMessage(page, t.type, t.id);
        if (removed) throw new Refused(403, removed);
      }
      // An email invite and that person signing up take turns: the invite is either claimed at
      // sign-up or given to the new account here, never lost in between.
      for (const t of [...targets].sort((a, b) => a.id.localeCompare(b.id))) {
        if (t.type === "email") {
          await lock("email", t.id);
          const uid = await q.value<string>("SELECT id FROM users WHERE email = $1", [t.id]);
          if (uid) Object.assign(t, { type: "user", id: uid });
        }
        await setPermission(page.id, t.type, t.id, level, me);
      }
      await keepFullAccess(page.id);
      for (const t of targets) await granted(page, t.type, t.id, level, me);
    });
  } catch (e) {
    return lastFullAccess(res, e);
  }
  await changed(page);
  await respond(req, res, page);
});

/**
 * Change one person's level on this page, or remove them: { type, id, level }, level "none"
 * to remove. Removing someone whose access comes from a parent page records "no access"
 * on this page, so it stops here and below.
 */
sharingRouter.patch("/pages/:id/sharing/people", async (req, res) => {
  const page = await shareable(req, res);
  if (!page) return;
  const { type, id, level } = req.body ?? {};
  if ((type !== "user" && type !== "email") || typeof id !== "string" || !id)
    return res.status(400).json({ error: "type and id are required" });
  if (level !== "none" && !isLevel(level)) return res.status(400).json({ error: "level must be full, edit, comment, view or none" });
  const me = req.user!.id;
  const principal = type === "email" ? id.trim().toLowerCase() : id;
  const key = `${type}:${principal}`;
  if (type === "user" && !(await getUser(principal))) return res.status(400).json({ error: "Unknown user" });
  if (level !== "none" && !(await mayShareWith(page, type, principal))) return res.status(403).json({ error: INVITES_OFF });
  try {
    await tx(async () => {
      await lockAsSharer(page, me);
      const removed = level !== "none" ? await removedMessage(page, type, principal) : null;
      if (removed) throw new Refused(403, removed);
      const before = await unlinkIfInherited(page.id, key, level);
      if (level === "none") {
        await deletePermission(page.id, type, principal);
        const inherited = (await effectivePermissions(page.id)).get(key);
        if (inherited && inherited.level !== "none") await setPermission(page.id, type, principal, "none", me);
      } else await setPermission(page.id, type, principal, level, me);
      await keepFullAccess(page.id);
      if (level !== "none" && before?.level !== level) await granted(page, type, principal, level, me);
    });
  } catch (e) {
    return lastFullAccess(res, e);
  }
  await changed(page);
  await respond(req, res, page);
});

/**
 * Members and guests of the current workspace to invite, by name or email. Members only: guests
 * cannot browse people. Anyone else is invited by typing their email.
 */
sharingRouter.get("/sharing/people", async (req, res) => {
  const ws = req.workspaceId!;
  if (!(await isMember(req.user!.id, ws))) return res.json([]);
  const text = String(req.query.q ?? "")
    .trim()
    .toLowerCase()
    .slice(0, 100);
  const like = `%${text.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const rows = await q.all<User & { role: string | null }>(
    `SELECT u.id, u.name, u.email, u.avatar, u.color, m.role FROM users u
     JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = $1
     WHERE u.name ILIKE $2 OR u.email ILIKE $2
     ORDER BY u.name COLLATE "C" LIMIT 20`,
    [ws, like],
  );
  res.json(
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      avatar: r.avatar,
      color: r.color,
      guest: r.role !== "owner" && r.role !== "member",
    })),
  );
});

// ---------------------------------------------------------------------------
// Access requests: someone who cannot open a page (or can only read it) asks the people who
// can share it. The request shows in their Inbox with Approve and Decline.

const HOUR = 3_600_000;
/** Tries per person per hour, counted whether or not the page exists. */
const REQUESTS_PER_HOUR = 10;
/** A declined request can be made again after this long. */
const REASK_AFTER = 24 * HOUR;
const MAX_APPROVERS = 20;

type RequestRow = {
  id: string;
  page_id: string;
  user_id: string;
  level: AccessLevel;
  status: "pending" | "approved" | "declined";
  created_at: number;
  resolved_at: number | null;
};

/** Who is asked: people with full access by name and the page's creator; failing that owners, then members, with full access. */
async function approvers(page: Page): Promise<string[]> {
  const ids = new Set<string>();
  for (const row of (await effectivePermissions(page.id)).values()) if (row.type === "user" && row.level === "full") ids.add(row.id);
  if (page.createdBy) ids.add(page.createdBy);
  const full = async (list: string[]) => {
    const level = await levelsForUsers([page.id], list);
    return list.filter((u) => level(page.id, u) === "full");
  };
  let to = await full([...ids]);
  for (const roles of [["owner"], ["member"]]) {
    if (to.length) break;
    to = await full(
      await q.values<string>("SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND role = ANY($2::text[]) ORDER BY created_at, user_id LIMIT 200", [
        wsOf(page),
        roles,
      ]),
    );
  }
  return to.slice(0, MAX_APPROVERS);
}

/**
 * POST /api/pages/:id/access-request { level? } -> { ok: true }
 * Ask for access to a page (level: what is asked for, "view" by default). The answer is the
 * same whether the page exists, was asked for before or is already open to the caller, so it
 * tells nothing about pages the caller cannot see. At most REQUESTS_PER_HOUR tries an hour.
 */
sharingRouter.post("/pages/:id/access-request", async (req, res) => {
  const me = req.user!;
  const pageId = typeof req.params.id === "string" ? req.params.id.slice(0, 64) : "";
  const wanted: AccessLevel = req.body?.level === undefined ? "view" : req.body.level;
  if (!isLevel(wanted) || wanted === "full") return res.status(400).json({ error: "level must be edit, comment or view" });
  try {
    await tx(async () => {
      // One person's requests take turns: the limit and the one-request-per-page rule hold
      // for requests sent at the same time, to any server.
      await lock("access-request", me.id);
      const now = Date.now();
      await q.run("DELETE FROM access_request_attempts WHERE user_id = $1 AND at < $2", [me.id, now - HOUR]);
      const tries = (await q.value<number>("SELECT count(*)::int FROM access_request_attempts WHERE user_id = $1", [me.id])) ?? 0;
      if (tries >= REQUESTS_PER_HOUR) throw new Refused(429, "Too many access requests. Try again in an hour.");
      await q.run("INSERT INTO access_request_attempts (user_id, at) VALUES ($1, $2)", [me.id, now]);

      const page = pageId ? await getPage(pageId) : null;
      if (!page || page.deletedAt || page.isTemplate) return;
      // An API token works in its own workspace only.
      if (req.authVia !== "session" && wsOf(page) !== req.workspaceId) return;
      if (atLeast(await pageAccess(page.id, me.id), wanted)) return;
      if (await isRemoved(me.email, wsOf(page))) return;
      if (!(await mayShareWith(page, "user", me.id))) return;
      const cur = await q.maybe<RequestRow>("SELECT * FROM access_requests WHERE page_id = $1 AND user_id = $2 FOR UPDATE", [page.id, me.id]);
      if (cur?.level === wanted) {
        if (cur.status === "pending") return;
        if (cur.status === "declined" && now - (cur.resolved_at ?? 0) < REASK_AFTER) return;
      }
      const id = cur?.id ?? newId();
      await q.run(
        `INSERT INTO access_requests (id, page_id, workspace_id, user_id, level, status, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6)
         ON CONFLICT (page_id, user_id) DO UPDATE SET level = EXCLUDED.level, status = 'pending', created_at = EXCLUDED.created_at, resolved_at = NULL, resolved_by = NULL`,
        [id, page.id, wsOf(page), me.id, wanted, now],
      );
      // An earlier round of the same request leaves the approvers' inboxes: one row per request.
      const old = await q.values<string>("DELETE FROM notifications WHERE type = 'access_request' AND meta->>'requestId' = $1 RETURNING user_id", [id]);
      for (const userId of new Set(old)) emit({ type: "inbox", userId });
      await notifyAccessRequest(await approvers(page), { id, pageId: page.id, requesterId: me.id, email: me.email, level: wanted, at: now });
    });
  } catch (e) {
    if (e instanceof Refused) return res.status(e.status).json({ error: e.message });
    throw e;
  }
  res.json({ ok: true });
});

/**
 * POST /api/access-requests/:id/approve { level? } and /decline -> { ok, status, level }
 * For people with full access to the page. Approving shares the page with the requester at
 * `level` (default: the level asked for); they are told like for any invite.
 */
for (const action of ["approve", "decline"] as const) {
  sharingRouter.post(`/access-requests/:id/${action}`, async (req, res) => {
    const me = req.user!.id;
    const found = await q.maybe<RequestRow>("SELECT * FROM access_requests WHERE id = $1", [String(req.params.id)]);
    // A request for a page the caller cannot see does not exist for them.
    const hit = found ? await pageFor(found.page_id, me) : null;
    if (!found || !hit) return res.status(404).json({ error: "Not found" });
    if (!atLeast(hit.level, "full")) return res.status(403).json({ error: forbiddenMessage(hit.level, "full") });
    const page = hit.page;
    const level = req.body?.level === undefined ? found.level : req.body.level;
    if (action === "approve" && !isLevel(level)) return res.status(400).json({ error: "level must be full, edit, comment or view" });
    let shared = false;
    try {
      await tx(async () => {
        await lockAsSharer(page, me);
        const r = await q.maybe<RequestRow>("SELECT * FROM access_requests WHERE id = $1 FOR UPDATE", [found.id]);
        if (!r) throw new Refused(404, "Not found");
        if (r.status !== "pending") throw new Refused(409, `This request was already ${r.status}.`);
        if (action === "approve") {
          const removed = await removedMessage(page, "user", r.user_id);
          if (removed) throw new Refused(403, removed);
          if (!(await mayShareWith(page, "user", r.user_id))) throw new Refused(403, INVITES_OFF);
          // Never lowers what they already have.
          if (!atLeast(await pageAccess(page.id, r.user_id), level)) {
            await setPermission(page.id, "user", r.user_id, level, me);
            await granted(page, "user", r.user_id, level, me);
            shared = true;
          }
        }
        const status = action === "approve" ? "approved" : "declined";
        await q.run("UPDATE access_requests SET status = $2, resolved_at = $3, resolved_by = $4 WHERE id = $1", [r.id, status, Date.now(), me]);
        await resolveAccessRequestNotifications(r.id, status, action === "approve" ? level : undefined);
      });
    } catch (e) {
      if (e instanceof Refused) return res.status(e.status).json({ error: e.message });
      throw e;
    }
    if (shared) await changed(page);
    res.json({ ok: true, status: action === "approve" ? "approved" : "declined", level: action === "approve" ? level : undefined });
  });
}
