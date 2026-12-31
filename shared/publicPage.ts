// What a visitor's browser gets for a published page (GET /api/public/pages/:id): the page as the
// app draws it, with everything that isn't public taken out on the server (server/features/publicApi.ts).
import type { DatabaseSchema, Page, PageKind } from "./types.ts";

export type PublicLinkInfo = { title: string; icon: string | null; kind: PageKind };

/** A page of the published site, for the visitor's sidebar (no database rows). */
export type PublicTreeNode = { id: string; parentId: string | null; title: string; icon: string | null; kind: PageKind; position: number };

export type PublicPageData = {
  page: Page;
  /** The pages above it, from the published page down (the published page is the first). */
  ancestors: { id: string; title: string; icon: string | null; kind: PageKind }[];
  /** The database's schema, for a database or one of its rows. */
  database: DatabaseSchema | null;
  /** The page's content, as BlockNote blocks. */
  blocks: unknown[];
  /** This database and the databases embedded in the page, with their public rows. */
  databases: Record<string, { schema: DatabaseSchema; rows: Page[] }>;
  /** Public rows that relation properties point to, by their database. */
  relations: Record<string, Page[]>;
  /** Titles and icons of the public pages it links to. */
  links: Record<string, PublicLinkInfo>;
  /** People it @mentions: a name under an id made up for this answer (never their account id). */
  users: { id: string; name: string }[];
  site: { rootId: string; tree: PublicTreeNode[] };
};
