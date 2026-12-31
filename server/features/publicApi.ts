// Published pages for visitors: the data the app needs to draw a public page with its own
// components (shared/publicPage.ts), for anyone, signed in or not.
//
//   GET /api/public/pages/:id      the page, when it is public
//   GET /p/:id/f/:name             an upload the page shows (publicSite.ts)
//
// This is the boundary: the answer is built here from what is public and nothing else, and every
// field is written on purpose. No cookies are read: a visitor's session changes nothing. Left out:
// people (person and created-by properties, who made or edited a row; @mentions keep a name under
// a made-up id), comments, history, templates, sub-pages and rows with their own sharing, links to
// pages that aren't public, other pages' uploads, reminders, task settings and unknown fields.
import { Router, type Request, type Response } from "express";
import { contentRefs } from "../../shared/contentRefs.ts";
import { pageHref } from "../../shared/pageUrl.ts";
import type { PublicLinkInfo, PublicPageData, PublicTreeNode } from "../../shared/publicPage.ts";
import type { DatabaseSchema, Page } from "../../shared/types.ts";
import { PUBLIC_ORIGIN } from "./agent/common.ts";
import { WindowLimiter } from "./agent/ratelimit.ts";
import { getPage, q, rowToPage, type PageRow } from "../db.ts";
import { pageBlocks } from "../content.ts";
import { getSchema } from "./databases.ts";
import { onEmit } from "../events.ts";
import { visitorKey } from "./publishConfig.ts";
import { PUBLISHING, publicCache, publicState, publicTree, type Publication, type PublicNode, type RenderedPage } from "./publishing.ts";
import { cleanBlocks, cleanPage, cleanSchema, coverOf, iconOf, shownId, stubPage, uploadName, type Ctx } from "./publicClean.ts";

export { uploadName } from "./publicClean.ts";

export const publicApi = Router();

// A page trashed, moved or given its own sharing leaves the web at once (after commit), not when
// its cached copy runs out. Content edits wait for the cache.
onEmit((msg) => {
  if (msg.type === "tree" || msg.type === "access") publicCache.clear(msg.workspaceId);
  // A trashed row (rows have no sidebar entry, so no "tree").
  else if (msg.type === "rows") for (const ws of new Set(msg.rows.filter((r) => r.deletedAt).map((r) => r.workspaceId))) publicCache.clear(ws);
});

/** Pages per visitor a minute. Generous for reading, small for scraping a whole site. */
export const pageLimiter = new WindowLimiter(Number(process.env.PUBLISH_PAGES_PER_MINUTE) || 120, 60_000);
const MAX_ROWS = 1000;
/** Embedded databases drawn with their rows on one page; any further ones show as links. */
const MAX_EMBEDDED = 10;
/** Most pages one answer looks up (rows, relations, mentions, sub-pages), to bound its cost. */
const MAX_LINKED = 5000;
export const PAGE_ID = /^[a-z0-9]{16}$/;

export const visitor = (req: Request) => visitorKey(req.ip ?? req.socket.remoteAddress ?? "unknown");

export function tooMany(res: Response) {
  res.status(429).set("Retry-After", "60").type("text/plain").send("Too many requests. Try again in a minute.");
}

publicApi.get("/api/public/pages/:pageId", async (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" });
  const { pageId } = req.params;
  if (!PUBLISHING || !PAGE_ID.test(pageId)) return res.status(404).json({ error: "Not found" });
  if (pageLimiter.hit(visitor(req)).limited) return tooMany(res);
  const page = await publicPage(pageId);
  if (!page) return res.status(404).json({ error: "Not found" });
  res.type("json").send(page.json);
});

/** A public page's answer, built or from the cache. undefined: not public. */
export async function publicPage(pageId: string): Promise<RenderedPage | undefined> {
  const hit = publicCache.get(pageId);
  if (hit) return hit;
  const gen = publicCache.generation();
  const state = (await publicState([pageId])).get(pageId);
  // The outermost publication: the sidebar shows the whole published site the page belongs to.
  const on = state?.pubs[state.pubs.length - 1];
  if (!on) return undefined;
  const page = await getPage(pageId);
  if (!page || page.workspaceId !== on.pub.workspaceId) return undefined;
  const built = await build(on.pub, page, on.chain);
  publicCache.set(pageId, built, gen);
  return built;
}

// ---------------------------------------------------------------------------


async function build(pub: Publication, page: Page, chain: PublicNode[]): Promise<RenderedPage> {
  const ws = pub.workspaceId;
  const blocks = page.kind === "database" ? [] : await pageBlocks(page.id);
  const refs = contentRefs(blocks);
  // Embedded databases (and this page, when it is one) with their rows.
  const embedded = new Set<string>(page.kind === "database" ? [page.id] : []);
  (function walk(list: any[]) {
    for (const b of Array.isArray(list) ? list : []) {
      if (b?.type === "page" && b.props?.display === "embedded" && typeof b.props.pageId === "string") embedded.add(b.props.pageId);
      walk(b?.children);
    }
  })(blocks);
  const embeddedPublic = await publicState([...embedded].slice(0, MAX_LINKED));
  const inSite = (s: typeof embeddedPublic, id: string) => !!s.get(id)?.pubs.some((p) => p.pub.workspaceId === ws);
  const dbs = new Map<string, { schema: DatabaseSchema; rows: Page[] }>();
  await Promise.all([...embedded].filter((id) => inSite(embeddedPublic, id)).slice(0, MAX_EMBEDDED).map(async (id) => {
    const [schema, rows] = await Promise.all([
      getSchema(id),
      q.all<PageRow>(
        `SELECT * FROM pages WHERE database_id = $1 AND parent_id = $1 AND workspace_id = $2 AND deleted_at IS NULL
           AND NOT is_template AND NOT sharing_unlinked ORDER BY position, created_at LIMIT $3`, [id, ws, MAX_ROWS]),
    ]);
    if (schema) dbs.set(id, { schema, rows: rows.map(rowToPage) });
  }));
  const parentSchema = page.databaseId ? await getSchema(page.databaseId) : null;

  // Everything it links to: mentions, page blocks, relations, rows, sub-pages and the site's pages.
  const linked = new Set<string>([...refs.pages, ...embedded, ...chain.map((n) => n.id)]);
  const relationTargets = new Map<string, Set<string>>();
  const relations = (schema: DatabaseSchema, rows: Page[]) => {
    for (const prop of schema.properties) {
      if (prop.type !== "relation" || !prop.relationDatabaseId) continue;
      const targets = relationTargets.get(prop.relationDatabaseId) ?? new Set<string>();
      relationTargets.set(prop.relationDatabaseId, targets);
      for (const r of rows) {
        const v: unknown = r.props?.[prop.id];
        if (Array.isArray(v)) for (const id of v) if (typeof id === "string") (linked.add(id), targets.add(id));
      }
    }
  };
  for (const { schema, rows } of dbs.values()) {
    relations(schema, rows);
    for (const r of rows) linked.add(r.id);
  }
  if (parentSchema) relations(parentSchema, [page]);
  const tree = await publicTree(pub);
  for (const n of tree) linked.add(n.id);
  const [state, names] = await Promise.all([publicState([...linked].slice(0, MAX_LINKED)), memberNames(ws, [...refs.users])]);
  // Public in this page's workspace: a page published elsewhere is not part of this site.
  const isPublic = (id: string) => inSite(state, id);

  const links: Record<string, PublicLinkInfo> = {};
  for (const [id, { pubs }] of state) {
    if (!isPublic(id)) continue;
    const self = pubs[0].chain[pubs[0].chain.length - 1];
    links[id] = { title: self.title, icon: iconOf(id, self.icon), kind: self.kind };
  }

  const files = new Set<string>();
  const ownFile = (url: string) => {
    const name = uploadName(url);
    if (!name) return null;
    files.add(name);
    return `${pageHref(page.id)}/f/${name}`;
  };
  const tokens = new Map<string, string>();
  const users: PublicPageData["users"] = [];
  const ctx: Ctx = {
    app: PUBLIC_ORIGIN,
    page: (id) => (isPublic(id) ? pageHref(id) : null),
    file: ownFile,
    user: (id) => {
      const name = names.get(id);
      if (name === undefined) return null;
      let token = tokens.get(id);
      if (!token) {
        token = `u${tokens.size + 1}`;
        tokens.set(id, token);
        users.push({ id: token, name });
      }
      return token;
    },
    databases: new Set(dbs.keys()),
  };

  const databases: PublicPageData["databases"] = {};
  for (const [id, db] of dbs) {
    const schema = cleanSchema(db.schema, isPublic);
    databases[id] = { schema, rows: db.rows.map((r) => cleanPage(r, schema, isPublic, PUBLIC_ORIGIN)) };
  }
  const relationRows: PublicPageData["relations"] = {};
  for (const [dbId, ids] of relationTargets) {
    const shown = shownId(dbId, isPublic);
    relationRows[shown] = [...ids].filter(isPublic).slice(0, MAX_LINKED).map((id) => stubPage(id, shown, links[id]));
  }
  // A row published on its own: its database's properties show its values; the database's views
  // (and what they filter by) stay private unless the database is public too.
  const parentClean = parentSchema ? cleanSchema(parentSchema, isPublic) : null;
  const ownSchema = page.kind === "database" ? databases[page.id]?.schema ?? null
    : parentClean && !isPublic(parentSchema!.pageId) ? { ...parentClean, views: [] } : parentClean;
  const self = cleanPage(page, page.databaseId ? ownSchema : null, isPublic, PUBLIC_ORIGIN);
  // The page's own icon and cover are its uploads: its file route serves them.
  if (page.icon && uploadName(page.icon)) self.icon = ownFile(page.icon);
  if (page.cover) self.cover = coverOf(page.cover, ownFile, PUBLIC_ORIGIN);

  const data: PublicPageData = {
    page: self,
    ancestors: chain.slice(0, -1).map((n) => ({ id: n.id, title: n.title, icon: iconOf(n.id, n.icon), kind: n.kind })),
    database: ownSchema,
    blocks: cleanBlocks(blocks, ctx),
    databases,
    relations: relationRows,
    links,
    users,
    site: { rootId: pub.pageId, tree: tree.map((n): PublicTreeNode => ({ id: n.id, parentId: n.id === pub.pageId ? null : n.parentId, title: n.title, icon: iconOf(n.id, n.icon), kind: n.kind, position: n.position })) },
  };
  return { json: JSON.stringify(data), workspaceId: ws, files };
}

/** Names for @mentions: people of the page's workspace only. */
async function memberNames(workspaceId: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await q.all<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM users u JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = $1 WHERE u.id = ANY($2::text[])`,
    [workspaceId, ids.slice(0, 500)],
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

