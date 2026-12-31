// Published pages' answers for visitors (publicApi.ts), kept briefly. No database here, so it can
// be tested on its own (tests/publish.test.mts).

export type RenderedPage = { json: string; workspaceId: string; files: Set<string> };

/**
 * Rendered public pages, kept briefly so a busy page is rendered a few times a minute, not on every
 * visit. Edits show within PUBLISH_CACHE_MS. Unpublishing, trash and sharing changes clear the
 * workspace's pages (a page's copy shows only pages of its own workspace); a render that started
 * before its workspace was cleared is not kept (generation), so it can't bring an old page back.
 */
export const publicCache = (() => {
  const ms = Number(process.env.PUBLISH_CACHE_MS ?? 30_000);
  const MAX_BYTES = 64 << 20;
  const pages = new Map<string, RenderedPage & { until: number; size: number }>();
  let generation = 0;
  let allCleared = 0;
  const cleared = new Map<string, number>();
  let bytes = 0;
  const drop = (key: string) => {
    const old = pages.get(key);
    if (old) bytes -= old.size;
    pages.delete(key);
  };
  return {
    ms,
    generation: () => generation,
    get(key: string): RenderedPage | undefined {
      const hit = pages.get(key);
      if (hit && hit.until > Date.now()) return hit;
      if (hit) drop(key);
      return undefined;
    },
    /** Keep a page rendered since generation `gen`, unless the cache was cleared meanwhile. */
    set(key: string, page: RenderedPage, gen: number) {
      if (!ms || allCleared > gen || (cleared.get(page.workspaceId) ?? 0) > gen) return;
      const size = page.json.length * 2 + 200;
      if (size > MAX_BYTES / 8) return;
      drop(key);
      while (pages.size && (bytes + size > MAX_BYTES || pages.size >= 1000)) drop(pages.keys().next().value!);
      pages.set(key, { ...page, until: Date.now() + ms, size });
      bytes += size;
    },
    /** Forget a workspace's pages, or every page when it isn't known. */
    clear(workspaceId?: string | null) {
      generation++;
      if (!workspaceId) {
        allCleared = generation;
        cleared.clear();
        pages.clear();
        bytes = 0;
        return;
      }
      cleared.set(workspaceId, generation);
      for (const [key, page] of pages) if (page.workspaceId === workspaceId) drop(key);
    },
  };
})();
