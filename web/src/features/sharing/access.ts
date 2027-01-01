import { createContext, useContext } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import type { AccessLevel } from "../../../../shared/types";

export type { AccessLevel };

const RANK: Record<AccessLevel, number> = { view: 1, comment: 2, edit: 3, full: 4 };

/** level is at least `need`. A missing level (still loading) counts as no access. */
export function atLeast(level: AccessLevel | null | undefined, need: AccessLevel) {
  return !!level && RANK[level] >= RANK[need];
}

/** Access level names and descriptions, most access first. */
export const LEVEL_INFO: { level: AccessLevel; label: string; description: string }[] = [
  { level: "full", label: "Full access", description: "Edit, comment, and share with others" },
  { level: "edit", label: "Can edit", description: "Edit and comment" },
  { level: "comment", label: "Can comment", description: "Comment, but not edit" },
  { level: "view", label: "Can view", description: "Can't edit, comment, or share" },
];

export const levelLabel = (l: AccessLevel) => LEVEL_INFO.find((x) => x.level === l)!.label;

export const accessKey = (pageId: string) => ["access", pageId] as const;

/**
 * The signed-in user's access level on a page. PageView seeds it from the page itself;
 * other editors (a database row in side peek) fetch it.
 */
export function useAccessQuery(pageId: string, known?: AccessLevel) {
  return useQuery({
    queryKey: accessKey(pageId),
    queryFn: () => api<{ level: AccessLevel }>(`pages/${pageId}/access`).then((r) => r.level),
    enabled: !known && !!pageId,
    staleTime: 30_000,
  });
}

export function useAccess(pageId: string, known?: AccessLevel) {
  const q = useAccessQuery(pageId, known);
  return known ?? q.data ?? null;
}

/**
 * Editor mode for a level: full and edit write, comment adds threads only, view reads.
 * A locked page can't be edited by anyone (the server makes it read-only), but can be commented on.
 */
export function editorMode(level: AccessLevel | null, locked = false): "edit" | "comment" | "view" {
  if (locked) return atLeast(level, "comment") ? "comment" : "view";
  if (atLeast(level, "edit")) return "edit";
  if (level === "comment") return "comment";
  return "view";
}

/** What the user may do with a page, from their level (as the server enforces it). */
export function pageAbilities(
  page: { databaseId?: string | null },
  level: AccessLevel | null | undefined,
) {
  const edit = atLeast(level, "edit");
  const full = atLeast(level, "full");
  return {
    view: !!level,
    comment: atLeast(level, "comment"),
    edit,
    full,
    /** Rows stay in their database. */
    move: full && !page.databaseId,
    /** Database rows can be deleted by people who can edit them; other pages need full access. */
    trash: full || (!!page.databaseId && edit),
  };
}

const PageAccessContext = createContext<AccessLevel | null>(null);

/** Set by PageView for everything on the page (database views and row properties can read it). */
export const PageAccessProvider = PageAccessContext.Provider;

/** The user's level on the open page, or null outside a page. */
export function usePageAccess() {
  return useContext(PageAccessContext);
}
