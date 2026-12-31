// Publish to web: anyone can read a published page and its sub-pages at their usual address
// (/p/<id>), without signing in. People who can open the page in the app see the app as always;
// everyone else sees a read-only copy (publicSite.ts).
//
// Sub-pages are published with their page: everything under it along the sharing chain. A
// sub-page with its own sharing (unlinked from its parent) stays private unless it is published
// itself, so a page someone locked down never goes public with its parent. Trashed pages and
// templates are never public. Nothing is copied: each visit reads the pages as they are now.
//
// Publishing is on unless the server turns it off (PUBLISHING). Workspace owners can turn it off for their workspace,
// which unpublishes every page in it. Only members with full access to a page can publish it;
// anyone with full access can unpublish it.
import { PUBLISHING } from "./publishConfig.ts";
import { PUBLIC_ORIGIN } from "./agent/common.ts";
import { q, workspaceRole, type Role } from "../db.ts";
import { pageHref } from "../../shared/pageUrl.ts";
import type { AccessLevel, Page } from "../../shared/types.ts";

export { PUBLISHING } from "./publishConfig.ts";

export type Publication = { pageId: string; workspaceId: string; publishedBy: string | null; publishedAt: number };

const PUB_COLS = `page_id AS "pageId", workspace_id AS "workspaceId", published_by AS "publishedBy", published_at AS "publishedAt"`;

export async function publicationOf(pageId: string): Promise<Publication | null> {
  return q.maybe<Publication>(`SELECT ${PUB_COLS} FROM publications WHERE page_id = $1`, [pageId]);
}

/** A page on the way from a public page up to the page that was published (inclusive). */
export type PublicNode = { id: string; parentId: string | null; title: string; icon: string | null; kind: Page["kind"]; databaseId: string | null };

/**
 * For each page that is public: the publications that cover it, nearest first, each with the
 * chain of pages from the published page down to this one. Pages that are not public are left out.
 * One query.
 */
export async function publicState(ids: string[]): Promise<Map<string, { pubs: { pub: Publication; chain: PublicNode[] }[] }>> {
  const out = new Map<string, { pubs: { pub: Publication; chain: PublicNode[] }[] }>();
  const uniq = [...new Set(ids.filter((id) => typeof id === "string" && /^[a-z0-9]{1,64}$/.test(id)))];
  if (!PUBLISHING || !uniq.length) return out;
  const rows = await q.all<{
    start: string; depth: number; id: string; parent_id: string | null; workspace_id: string; title: string; icon: string | null;
    kind: Page["kind"]; database_id: string | null; deleted_at: number | null; is_template: boolean; publishing: boolean;
    pub_id: string | null; published_by: string | null; published_at: number | null;
  }>(
    `WITH RECURSIVE up(start, id, depth) AS (
       SELECT id, id, 0 FROM unnest($1::text[]) AS id
       UNION ALL
       SELECT up.start, a.parent_id, up.depth + 1 FROM up JOIN page_access_parents a ON a.id = up.id
       WHERE a.parent_id IS NOT NULL AND up.depth < 200
     )
     SELECT up.start, up.depth, p.id, p.parent_id, p.workspace_id, p.title, p.icon, p.kind, p.database_id, p.deleted_at, p.is_template,
            w.publishing, pub.page_id AS pub_id, pub.published_by, pub.published_at
     FROM up JOIN pages p ON p.id = up.id JOIN workspaces w ON w.id = p.workspace_id
     LEFT JOIN publications pub ON pub.page_id = p.id AND pub.workspace_id = p.workspace_id
     ORDER BY up.start, up.depth`,
    [uniq],
  );
  const byStart = new Map<string, typeof rows>();
  for (const r of rows) byStart.set(r.start, [...(byStart.get(r.start) ?? []), r]);
  for (const [start, chain] of byStart) {
    const ws = chain[0].workspace_id;
    const pubs: { pub: Publication; chain: PublicNode[] }[] = [];
    const seen = new Set<string>();
    for (const [i, r] of chain.entries()) {
      // A trashed page or template anywhere on the way, a page of another workspace or a cycle ends it.
      if (r.deleted_at !== null || r.is_template || r.workspace_id !== ws || !r.publishing || seen.has(r.id)) break;
      seen.add(r.id);
      if (r.pub_id) {
        pubs.push({
          pub: { pageId: r.id, workspaceId: ws, publishedBy: r.published_by, publishedAt: Number(r.published_at) },
          chain: chain.slice(0, i + 1).reverse().map((n) => ({ id: n.id, parentId: n.parent_id, title: n.title, icon: n.icon, kind: n.kind, databaseId: n.database_id })),
        });
      }
    }
    if (pubs.length) out.set(start, { pubs });
  }
  return out;
}

/** A page's address: the same for the app and for the public copy. */
export function publicUrl(pageId: string): string {
  return PUBLIC_ORIGIN + pageHref(pageId);
}

/** The public sub-pages of a published page, for its site's sidebar (no database rows). */
export async function publicTree(pub: Publication, max = 2000): Promise<(PublicNode & { position: number })[]> {
  return q.all(
    `WITH RECURSIVE d(id, depth) AS (
       SELECT $1::text, 0
       UNION
       SELECT p.id, d.depth + 1 FROM pages p JOIN d ON p.parent_id = d.id
       WHERE NOT p.sharing_unlinked AND p.deleted_at IS NULL AND NOT p.is_template AND p.database_id IS NULL
         AND p.workspace_id = $2 AND d.depth < 30
     )
     SELECT p.id, p.parent_id AS "parentId", p.title, p.icon, p.kind, p.database_id AS "databaseId", p.position
     FROM d JOIN pages p ON p.id = d.id ORDER BY d.depth, p.position, p.created_at LIMIT $3`,
    [pub.pageId, pub.workspaceId, max],
  );
}

/**
 * How many pages a publication makes public, the page itself included (capped). Database rows
 * are public too but not counted: "6 sub-pages" under a page showing 2 read as a mistake.
 */
export async function publicCount(pageId: string, workspaceId: string, cap = 10_000): Promise<number> {
  return (await q.value<number>(
    `WITH RECURSIVE d(id, row) AS (
       SELECT id, false FROM pages WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND NOT is_template
       UNION
       SELECT p.id, p.database_id IS NOT NULL FROM pages p JOIN d ON p.parent_id = d.id
       WHERE NOT p.sharing_unlinked AND p.deleted_at IS NULL AND NOT p.is_template AND p.workspace_id = $2
     )
     SELECT count(*)::int FROM (SELECT 1 FROM d WHERE NOT row LIMIT $3) c`,
    [pageId, workspaceId, cap],
  )) ?? 0;
}

export async function workspacePublishing(workspaceId: string): Promise<boolean> {
  return PUBLISHING && !!(await q.value<boolean>("SELECT publishing FROM workspaces WHERE id = $1", [workspaceId]));
}

const member = (role: Role | null) => role === "owner" || role === "member";

/** What the Share menu's "Anyone on the web with link" shows. null: this server does not publish. */
export type PublishInfo = {
  /** The workspace allows publishing. */
  enabled: boolean;
  canPublish: boolean;
  canUnpublish: boolean;
  /** Why the caller can't publish this page, when they can't. */
  reason: string | null;
  /** Set when this page itself is published. */
  published: { url: string; publishedAt: number } | null;
  /** How many pages publishing this page makes public (itself, sub-pages and database rows), when it is or can be published. */
  pages: number | null;
  /** Set when the page is public as part of a published parent page. title is "" when the viewer can't open it. */
  via: { id: string; title: string; url: string } | null;
  /** The page's own sharing keeps it out of its parent's publication. */
  ownSharing: boolean;
};

export async function publishInfo(page: Page & { sharingUnlinked?: boolean }, viewerId: string, level: AccessLevel, canSee: (id: string) => boolean): Promise<PublishInfo | null> {
  if (!PUBLISHING) return null;
  const ws = page.workspaceId!;
  const [enabled, role, own, state, unlinked] = await Promise.all([
    workspacePublishing(ws),
    workspaceRole(viewerId, ws),
    publicationOf(page.id),
    publicState([page.id]),
    q.value<boolean>("SELECT sharing_unlinked FROM pages WHERE id = $1", [page.id]),
  ]);
  const pubs = state.get(page.id)?.pubs ?? [];
  const mine = own && pubs.some((p) => p.pub.pageId === page.id) ? own : null;
  const parent = pubs.find((p) => p.pub.pageId !== page.id);
  const full = level === "full";
  const reason = !enabled ? "An owner turned off publishing for this workspace."
    : !full ? "Only people with full access can publish this page."
    : !member(role) ? "Guests can't publish pages."
    : page.isTemplate || (await inTemplate(page.id)) ? "Templates can't be published."
    : page.deletedAt ? "Pages in the Trash can't be published."
    : null;
  return {
    enabled,
    canPublish: !reason,
    canUnpublish: full && !!own,
    reason,
    published: mine ? { url: publicUrl(page.id), publishedAt: mine.publishedAt } : null,
    pages: mine || !reason ? await publicCount(page.id, ws) : null,
    via: parent ? { id: parent.pub.pageId, title: canSee(parent.pub.pageId) ? parent.chain[0].title : "", url: publicUrl(page.id) } : null,
    ownSharing: !!page.parentId && !!unlinked,
  };
}

/** A public page's answer for visitors (publicApi.ts), and the uploads it shows (the only ones its file route serves). */
export { publicCache, type RenderedPage } from "./publicCache.ts";
import { publicCache } from "./publicCache.ts";

export class PublishRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Publish a page (nothing changes if it already is). Call inside a transaction, after checking the
 * caller's full access again under the permissions lock (lockAsSharer in sharing.ts).
 */
export async function publish(page: Page, userId: string) {
  const ws = page.workspaceId!;
  if (!(await workspacePublishing(ws))) throw new PublishRefused(403, "An owner turned off publishing for this workspace.");
  if (!member(await workspaceRole(userId, ws))) throw new PublishRefused(403, "Guests can't publish pages.");
  if (page.isTemplate || page.deletedAt) throw new PublishRefused(400, page.isTemplate ? "Templates can't be published." : "Pages in the Trash can't be published.");
  if (await inTemplate(page.id)) throw new PublishRefused(400, "Templates can't be published.");
  await q.run(
    `INSERT INTO publications (page_id, workspace_id, published_by, published_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (page_id) DO NOTHING`,
    [page.id, ws, userId, Date.now()],
  );
  publicCache.clear(ws);
}

/** The page sits inside a template (a template's sub-pages are part of the template). */
async function inTemplate(pageId: string): Promise<boolean> {
  return !!(await q.value(
    `WITH RECURSIVE up(id, depth) AS (
       SELECT parent_id, 1 FROM pages WHERE id = $1
       UNION ALL SELECT p.parent_id, up.depth + 1 FROM pages p JOIN up ON p.id = up.id WHERE up.depth < 200
     ) SELECT 1 FROM up JOIN pages p ON p.id = up.id WHERE p.is_template LIMIT 1`,
    [pageId],
  ));
}

/** Unpublish a page. Same rules for the caller as publish(), except that guests with full access may. */
export async function unpublish(page: Page) {
  await q.run("DELETE FROM publications WHERE page_id = $1", [page.id]);
  publicCache.clear(page.workspaceId);
}

/** Turning publishing off for a workspace unpublishes all of it. Turned on again, nothing comes back. */
export async function unpublishWorkspace(workspaceId: string) {
  await q.run("DELETE FROM publications WHERE workspace_id = $1", [workspaceId]);
  publicCache.clear(workspaceId);
}
