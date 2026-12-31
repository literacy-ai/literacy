// Rebuild derived search text without editing pages, revisions or backlinks.
import { blocksToText, indexPage, pageBlocks, SEARCH_BODY_MAX } from "./content.ts";
import { lock, pool, q, tx } from "./pg.ts";

let cursor = "";
let updated = 0;
try {
  for (;;) {
    const pages = await q.all<{ id: string }>(
      `SELECT p.id FROM pages p JOIN docs d ON d.page_id = p.id
       WHERE p.id > $1 AND p.deleted_at IS NULL ORDER BY p.id LIMIT 100`,
      [cursor],
    );
    if (!pages.length) break;
    for (const { id } of pages) {
      await tx(async () => {
        // Serialize with edits, one document at a time.
        await lock("doc", id);
        const text = (await blocksToText(await pageBlocks(id))).slice(0, SEARCH_BODY_MAX);
        if (await q.value("SELECT 1 FROM search WHERE page_id = $1 AND body = $2", [id, text])) return;
        await indexPage(id, text);
        updated++;
      });
      cursor = id;
    }
  }
  console.log(`Updated search text for ${updated} pages.`);
} finally {
  await pool.end();
}
