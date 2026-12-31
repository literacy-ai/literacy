import type { Page, TreeNode } from "../../../shared/types";
import { api, currentWorkspaceId, keys, pageAction, queryClient, treeMap, type Bootstrap, type Crumb, type PageDetail } from "./api";
import { closeDeletedPage, closeDeletedPages } from "./pageTabs";
import { toast } from "../components/Toast";
import { atLeast } from "../features/sharing/access";

type Move = { parentId: string | null; beforeId?: string; afterId?: string; isPrivate?: boolean };
const section = (node: Pick<TreeNode, "section" | "isPrivate">) => node.section ?? (node.isPrivate ? "private" : "workspace");

type BulkAction = "move" | "duplicate" | "favorite" | "trash";
type BulkStep = { action: BulkAction | "restore"; body: Record<string, unknown> };

// Duplicate copies whole branches, including collapsed pages. Mark unsupported
// branches once per visible tree. The server still checks the full selection.
const blockedCopies = new WeakMap<TreeNode[], Set<string>>();
export function canDuplicatePages({ tree, role }: Bootstrap, ids: string[]) {
  const byId = treeMap(tree);
  let blocked = blockedCopies.get(tree);
  if (!blocked) {
    blocked = new Set<string>();
    for (const node of tree) {
      if (node.kind === "page" && node.level === "full") continue;
      let cur: TreeNode | undefined = node;
      while (cur && !blocked.has(cur.id)) {
        blocked.add(cur.id);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
    }
    blockedCopies.set(tree, blocked);
  }
  // Copies are siblings. A nested copy also needs edit access to its parent.
  return ids.every(id => {
    const page = byId.get(id);
    return !!page && !page.isTemplate && !blocked.has(id) &&
      (page.parentId ? atLeast(byId.get(page.parentId)?.level, "edit") : role !== "guest");
  });
}

/** One history entry per selection. Each response supplies the next undo or redo,
 * including any new page IDs and the checks needed to replay it safely. */
export async function actOnPages(action: BulkAction, ids: string[], options: Partial<Move> & { on?: boolean } = {}) {
  const workspace = currentWorkspaceId();
  let next: BulkStep | undefined = { action, body: { ids, ...options } };
  const run = async () => {
    if (!next) return false;
    const { action, body } = next;
    const result = await api<{ ids: string[]; undo?: BulkStep }>(`pages/bulk/${action}`, { body });
    if (currentWorkspaceId() !== workspace) return false;
    next = result.undo;
    if (action === "trash") closeDeletedPages(result.ids);
    if (action === "trash" || action === "restore") {
      queryClient.invalidateQueries({ queryKey: keys.trash });
      queryClient.invalidateQueries({ queryKey: keys.templates });
      queryClient.invalidateQueries({ queryKey: ["database"] });
    }
    if (action !== "favorite") {
      queryClient.invalidateQueries({ queryKey: keys.tabLabels });
      queryClient.invalidateQueries({ queryKey: ["search"] });
    }
    queryClient.invalidateQueries({ queryKey: ["page"] });
    await queryClient.invalidateQueries({ queryKey: keys.bootstrap });
    return !!next;
  };
  const { saved, history } = pageAction(null, run, run);
  const undoable = await saved;
  if (action === "trash" && currentWorkspaceId() === workspace) {
    toast("Moved to Trash", undoable ? { label: "Undo", onClick: history.undo } : undefined);
  }
}

async function placePage(id: string, destination: Move, history?: "record" | "replay", from?: Move) {
  const { parentId, beforeId, afterId } = destination;
  // Show the initial drop straight away. On replay, wait for the server to
  // verify that the move is still allowed and won't change access.
  if (history !== "replay") queryClient.setQueryData<Bootstrap>(keys.bootstrap, (boot) => {
    if (!boot) return boot;
    const siblings = boot.tree.filter((n) => n.id !== id && n.parentId === parentId && !n.isTemplate)
      .sort((a, b) => a.position - b.position);
    let index = siblings.findIndex((n) => n.id === beforeId);
    if (index < 0) {
      const after = siblings.findIndex((n) => n.id === afterId);
      index = after < 0 ? siblings.length : after + 1;
    }
    const lo = siblings[index - 1]?.position;
    const hi = siblings[index]?.position;
    const position = hi === undefined ? (lo ?? 0) + 1 : lo === undefined ? hi - 1 : (lo + hi) / 2;
    const tree = boot.tree.map((n) => {
      if (n.id !== id) return n;
      const isPrivate = parentId ? false : destination.isPrivate ?? n.isPrivate;
      const moved = parentId !== n.parentId || isPrivate !== n.isPrivate || (!parentId && destination.isPrivate === true);
      return { ...n, parentId, position, isPrivate, section: moved ? undefined : n.section };
    });
    return { ...boot, tree };
  });
  try {
    const moved = await api<{ undoable?: boolean }>(`pages/${id}/move`, {
      body: { ...destination, history, expectedParent: from?.parentId, expectedPrivate: from?.parentId ? false : from?.isPrivate },
    });
    return moved.undoable === true;
  } finally {
    queryClient.invalidateQueries({ queryKey: keys.bootstrap });
    queryClient.invalidateQueries({ queryKey: keys.page(id) });
  }
}

/** Use neighbouring ids, since private and hidden siblings make numeric indexes unreliable. */
export async function movePage(id: string, destination: Move) {
  const tree = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.tree ?? [];
  const node = tree.find((n) => n.id === id) ?? queryClient.getQueryData<PageDetail>(keys.page(id))?.page;
  if (!node) {
    await placePage(id, destination);
    return;
  }
  const { parentId, isPrivate } = node;
  const siblings = tree.filter((n) => n.parentId === parentId && !n.isTemplate && (parentId || section(n) === section(node)))
    .sort((a, b) => a.position - b.position);
  const i = siblings.findIndex((n) => n.id === id);
  const beforeId = i >= 0 ? siblings[i + 1]?.id : undefined;
  const afterId = siblings[i - 1]?.id;
  if (i >= 0 && destination.parentId === parentId && (parentId || (destination.isPrivate ?? isPrivate) === isPrivate)
    && !(destination.isPrivate && section(node) === "shared")) {
    if (destination.beforeId ? destination.beforeId === beforeId : destination.afterId ? destination.afterId === afterId : !beforeId) return;
  }
  const origin = { parentId, isPrivate, beforeId, afterId };
  // A reorder omits isPrivate to avoid treating it as a request to unshare.
  // Undo must still verify the actual privacy flag after that reorder.
  const expected = { ...destination, isPrivate: destination.isPrivate ?? isPrivate };
  await pageAction(
    id,
    (redo) => placePage(id, destination, redo ? "replay" : "record", origin),
    () => placePage(id, origin, "replay", expected),
  ).saved;
}

type FavoritePosition = { target: string; after: boolean };

function favoritePosition(id: string): FavoritePosition | undefined {
  const list = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.favorites ?? [];
  const i = list.findIndex((f) => f.id === id);
  if (i < 0) return;
  if (list[i + 1]) return { target: list[i + 1].id, after: false };
  if (i > 0) return { target: list[i - 1].id, after: true };
}

async function placeFavorite(id: string, body: FavoritePosition) {
  await api(`favorites/${id}`, { method: "PATCH", body });
  await queryClient.invalidateQueries({ queryKey: keys.bootstrap });
}

export async function reorderFavorite(id: string, destination: FavoritePosition) {
  const old = favoritePosition(id);
  if (!old || (old.target === destination.target && old.after === destination.after)) return;
  await pageAction(id, () => placeFavorite(id, destination), () => placeFavorite(id, old)).saved;
}

/** Adding a shortcut appends it. Reinsert a removed one at its old position when possible. */
export async function toggleFavorite(id: string, isFavorite: boolean) {
  const old = isFavorite ? favoritePosition(id) : undefined;
  const workspace = currentWorkspaceId();
  const set = async (on: boolean) => {
    const favorites = await api<Crumb[]>(`favorites/${id}`, { method: on ? "POST" : "DELETE" });
    if (currentWorkspaceId() !== workspace) return;
    queryClient.invalidateQueries({ queryKey: keys.page(id) });
    if (on && old && favorites.some((f) => f.id === old.target)) await placeFavorite(id, old);
    else await queryClient.invalidateQueries({ queryKey: keys.bootstrap });
  };
  await pageAction(id, () => set(!isFavorite), () => set(isFavorite)).saved;
}

export async function setTrashed(id: string, trash: boolean) {
  const workspace = currentWorkspaceId();
  type Restore = { at: number; count: number };
  let deletedAt: number | undefined;
  let afterRestore: Restore | undefined;
  const set = async (deleted: boolean) => {
    if (deleted) {
      const result = await api<{ deletedAt?: number }>(`pages/${id}`, { method: "DELETE", body: { history: true, afterRestore } });
      deletedAt = result.deletedAt;
    } else {
      const result = await api<{ afterRestore?: Restore }>(`pages/${id}/restore`, { body: { history: true, expectedDeletedAt: deletedAt } });
      afterRestore = result.afterRestore;
    }
    if (currentWorkspaceId() !== workspace) return false;
    if (deleted) closeDeletedPage(id);
    // Descendants and rows can also leave or return with the page.
    queryClient.invalidateQueries({ queryKey: keys.trash });
    queryClient.invalidateQueries({ queryKey: ["page"] });
    queryClient.invalidateQueries({ queryKey: ["database"] });
    queryClient.invalidateQueries({ queryKey: keys.templates });
    await queryClient.invalidateQueries({ queryKey: keys.bootstrap });
    return deleted ? !!deletedAt : !!afterRestore;
  };
  const { saved, history } = pageAction(id, () => set(trash), () => set(!trash));
  const undoable = await saved;
  if (workspace === currentWorkspaceId()) toast(trash ? "Moved to Trash" : "Page restored", undoable ? { label: "Undo", onClick: history.undo } : undefined);
}

export const trashPage = (page: Pick<Page, "id">) => setTrashed(page.id, true);
