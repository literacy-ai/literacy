// Loading a page before it is opened: when the pointer rests on a link to it (or presses on it),
// its details and its live document start loading, so the click shows it at once.
import { fetchPage, keys, queryClient, treeNode } from "./api";
import { prefetchEditor } from "../components/LazyEditor";
import { prefetchDoc } from "./collab";
import { editorMode } from "../features/sharing/access";
import { prefetchDatabase } from "../features/database/data";
import { prefetchDatabaseCode } from "../features/database/lazy";

/** How long the pointer rests on a link before it counts as intent. */
const HOVER_MS = 70;
/** Page detail requests started this way at the same time (live documents have their own cap). */
const MAX_IN_FLIGHT = 2;
let inFlight = 0;

/**
 * Start loading a page of the sidebar tree: its details (unless fresh in the cache) and its live
 * document, or a database's rows. Pages not in the tree (rows, other workspaces) open as usual.
 */
export function prefetchPage(id: string) {
  const node = treeNode(id);
  if (!node || !node.level) return;
  const state = queryClient.getQueryState(keys.page(id));
  const fresh = !!state?.data && !state.isInvalidated && Date.now() - state.dataUpdatedAt < 30_000;
  if (!fresh && state?.fetchStatus !== "fetching" && inFlight < MAX_IN_FLIGHT) {
    inFlight++;
    void queryClient.prefetchQuery({ queryKey: keys.page(id), queryFn: () => fetchPage(id) }).finally(() => inFlight--);
  }
  if (node.kind === "database") {
    prefetchDatabaseCode();
    prefetchDatabase(id);
  } else {
    prefetchEditor();
    prefetchDoc(id, editorMode(node.level, node.locked));
  }
}

/** The page a link points to: sidebar rows, recents, breadcrumbs, backlinks, mentions, sub-page blocks. */
function linkedPage(target: EventTarget | null): string | null {
  const el = (target as Element | null)?.closest?.("[data-page-id], .lit-tree-item[data-id], [data-recent-id], a[href^='/p/']");
  if (!el) return null;
  const h = el as HTMLElement;
  return h.dataset.pageId ?? h.dataset.recentId ?? h.dataset.id ?? h.getAttribute("href")?.match(/^\/p\/([a-z0-9]+)/i)?.[1] ?? null;
}

/** Watch the pointer over the whole app (one listener, nothing per link). */
export function installIntentPrefetch() {
  if (currentId()) prefetchEditor();
  let timer = 0;
  let pending: string | null = null;
  const cancel = () => {
    clearTimeout(timer);
    pending = null;
  };
  const over = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    const id = linkedPage(e.target);
    if (id === pending) return;
    cancel();
    if (!id || id === currentId()) return;
    pending = id;
    timer = window.setTimeout(() => {
      pending = null;
      prefetchPage(id);
    }, HOVER_MS);
  };
  const down = (e: PointerEvent) => {
    const id = linkedPage(e.target);
    cancel();
    if (id && id !== currentId()) prefetchPage(id);
  };
  document.addEventListener("pointerover", over, { passive: true });
  document.addEventListener("pointerdown", down, { passive: true, capture: true });
  return () => {
    cancel();
    document.removeEventListener("pointerover", over);
    document.removeEventListener("pointerdown", down, { capture: true });
  };
}

const currentId = () => location.pathname.match(/^\/p\/([a-z0-9]+)/i)?.[1] ?? null;
