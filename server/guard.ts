// Request helpers for per-page permissions. Every route that touches a page
// asks guardPage() for the level it needs; the level itself always comes from
// pageAccess() in db.ts.
import type { Response } from "express";
import { atLeast, currentWorkspace, getAncestors, getPage, isMember, loadChains, pageAccess } from "./db.ts";
import type { AccessLevel, Page } from "../shared/types.ts";

export const LEVEL_LABEL: Record<AccessLevel, string> = {
  full: "full access",
  edit: "edit access",
  comment: "comment access",
  view: "view-only access",
};

/** The page and the user's level on it, or null when they cannot see it (or it does not exist). */
export async function pageFor(id: unknown, userId: string): Promise<{ page: Page; level: AccessLevel } | null> {
  if (typeof id !== "string" || !id) return null;
  // Both reads at once: opening a page is the most frequent request.
  const [page, level] = await Promise.all([getPage(id), pageAccess(id, userId)]);
  if (!page) return null;
  // An API token sees only its own workspace (pageAccess by id checked that).
  return level ? { page, level } : null;
}

export function forbiddenMessage(level: AccessLevel, need: AccessLevel) {
  return `You have ${LEVEL_LABEL[level]} to this page; this needs ${LEVEL_LABEL[need]}.`;
}

/**
 * The page when the user has at least `need` on it. Otherwise answers 404 (they
 * cannot see it, so its existence is not revealed) or 403, and returns null.
 */
export async function guardPage(res: Response, id: unknown, userId: string, need: AccessLevel, notFound = "Not found"): Promise<Page | null> {
  const hit = await pageFor(id, userId);
  if (!hit) {
    res.status(404).json({ error: notFound });
    return null;
  }
  if (!atLeast(hit.level, need)) {
    res.status(403).json({ error: forbiddenMessage(hit.level, need) });
    return null;
  }
  return hit.page;
}

/**
 * Locked pages: their content, title, icon, cover and property values
 * can't be changed until someone with full access unlocks them. Comments still work, and so do
 * moving, sharing and trashing. A locked database keeps its properties and views as they are;
 * its rows stay editable unless a row is locked itself.
 */
export const LOCKED = 423;

export function lockedMessage(page: Page) {
  const what = page.kind === "database" ? "database" : page.databaseId ? "row" : "page";
  const name = page.title ? ` "${page.title}"` : "";
  return `The ${what}${name} is locked. Someone with full access needs to unlock it before it can be edited.`;
}

export const DATABASE_LOCKED =
  "This database is locked: its properties and views can't be changed until someone with full access unlocks it. Rows can still be edited.";

/** False (after answering 423) when the page is locked. */
export function guardUnlocked(res: Response, page: Page): boolean {
  if (!page.locked) return true;
  res.status(LOCKED).json({ error: lockedMessage(page) });
  return false;
}

/**
 * Trash, restore and permanent delete: full access, or edit access for a database
 * row (deleting rows is part of editing a database).
 */
export function canDelete(page: Pick<Page, "databaseId">, level: AccessLevel | null) {
  return atLeast(level, "full") || (!!page.databaseId && atLeast(level, "edit"));
}

/** Top-level pages belong to the workspace: only members (not guests) can create or move pages there. */
export async function guardTopLevel(res: Response, userId: string, workspaceId = currentWorkspace()): Promise<boolean> {
  if (await isMember(userId, workspaceId)) return true;
  res.status(403).json({ error: "Guests can't add top-level pages. Add pages inside a page shared with you." });
  return false;
}

/**
 * Where a page may be placed: under a page the user can edit, or at the top level of the
 * workspace for its members. `workspaceId`: the workspace of a page being moved or copied (it
 * never goes to another one); without it, a new page (top level: the current workspace).
 */
export async function guardDestination(res: Response, parentId: string | null, userId: string, workspaceId?: string): Promise<Page | null | false> {
  if (!parentId) return (await guardTopLevel(res, userId, workspaceId ?? currentWorkspace())) ? null : false;
  const parent = await guardPage(res, parentId, userId, "edit", "Parent not found");
  if (!parent) return false;
  if (parent.deletedAt) {
    res.status(404).json({ error: "Parent not found" });
    return false;
  }
  if (workspaceId && parent.workspaceId !== workspaceId) {
    res.status(400).json({ error: OTHER_WORKSPACE });
    return false;
  }
  return parent;
}

export const OTHER_WORKSPACE = "Pages can't be moved to another workspace.";

/** Breadcrumb of a page, without ancestors the user cannot see. */
export async function visibleAncestors(pageId: string, userId: string): Promise<Page[]> {
  const [all, { access }] = await Promise.all([getAncestors(pageId), loadChains(userId, [pageId])]);
  const chain = all.slice(0, -1);
  // Show the chain from the first ancestor the user can see: hidden parents above it are cut off.
  let start = chain.length;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!access(chain[i].id)) break;
    start = i;
  }
  return chain.slice(start);
}
