import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { DB, E2E, PORT, ok, signIn, startFresh } from "./fresh";
import { e2eDbUrl, query } from "./pg";

test("shutdown reports failed writes after unload and clears failures only on a successful retry", async () => {
  const srv = await startFresh();
  try {
    const user = await signIn({ name: "Writer" });
    const { id } = await ok(user, "POST", "/api/pages", { title: "Shutdown" });
    // First a failed flush and final retry. Then a failure known before
    // shutdown, with both a failed and a successful last attempt.
    await query(DB, `
      CREATE SEQUENCE write_number;
      CREATE FUNCTION fail_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_sleep(0.03);
        IF nextval('write_number') < 8 THEN RAISE EXCEPTION 'test outage'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_write BEFORE INSERT ON docs FOR EACH ROW EXECUTE FUNCTION fail_write();
    `);
    // Run the real library with the worker's shutdown order. Server imports
    // need Node's TS loader, outside Playwright's browser-test transform.
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import express from "express";
      import { createServer } from "./server/collab.ts";
      import { pool, q } from "./server/pg.ts";
      const { PAGE_ID: page, USER_ID: id } = process.env;
      for (const [debounced, writes, failed] of [[true, 2, true], [false, 5, true], [false, 8, false]]) {
        const server = createServer(express());
        const h = server.hocuspocus;
        const connection = await h.openDirectConnection(page, { user: { id } });
        await connection.transact(doc => doc.getText("test").insert(0, "שלום"));
        await connection.disconnect({ unloadImmediately: !debounced });
        assert.equal(h.failedStores.size, debounced ? 0 : 1);
        await server.destroy();
        assert.equal(h.documents.size, 0);
        assert.equal(h.failedStores.size, 0);
        assert.equal(server.hasUnsavedChanges(), failed);
        assert.equal(await q.value("SELECT last_value FROM write_number"), writes);
      }
      await pool.end();
    `], {
      env: { ...process.env, DATA_DIR: `e2e-runs/${E2E}/shutdown`, DATABASE_URL: e2eDbUrl(PORT),
        PUBLIC_URL: "http://127.0.0.1", LITERACY_DESKTOP_KEY: "test", PAGE_ID: id, USER_ID: user.user.id },
      stdio: "pipe", timeout: 20_000,
    });
    expect(await query(DB, "SELECT updated_by FROM pages WHERE id=$1", [id])).toEqual([{ updated_by: user.user.id }]);
    expect(await query(DB, "SELECT 1 FROM docs WHERE page_id=$1", [id])).toHaveLength(1);
  } finally {
    await srv.stop();
  }
});
