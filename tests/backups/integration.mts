// Runs at /app/integration.mts in the disposable Compose project only.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import * as Y from "yjs";

assert.equal(process.env.DATABASE_URL, "postgres://postgres:fixture@db:5432/test_literacy");
assert.equal(process.env.DATA_DIR, "/tmp/literacy-fixture");
// Simulate only the private upload origin. PostgreSQL, Restic, the archive
// and the restore into a separate data directory are real.
const filename = "abcdefghijklmnop.png";
const objectKey = "uploads/original/" + filename;
Object.assign(process.env, {
  LITERACY_UPLOAD_S3_BUCKET: "media",
  LITERACY_UPLOAD_S3_ENDPOINT: "https://media.invalid",
  LITERACY_UPLOAD_S3_ACCESS_KEY_ID: "fixture",
  LITERACY_UPLOAD_S3_SECRET_ACCESS_KEY: "fixture",
});
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), "https://media.invalid/media/" + objectKey);
  if (options?.method === "HEAD") return new Response(null);
  assert.equal(options?.method, "GET");
  return new Response("remote data");
};
const { q, UPLOAD_DIR } = await import("./server/db.ts");
const { pool } = await import("./server/pg.ts");
const { status, maintenance, takeBackup, restore, verify } = await import("./server/backups/service.ts");
const { download, exclusive, selectExisting } = await import("./server/backups/engine.ts");
const { uploadsFor, selectedSlot } = await import("./server/backups/location.ts");

try {
  const doc = new Y.Doc();
  doc.getText("test").insert(0, "a real editor update");
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));
  await q.run("INSERT INTO pages (id,workspace_id,title,created_at,updated_at,is_private) VALUES ('test','default','Original',1,1,true)");
  await q.run("INSERT INTO docs (page_id,state) VALUES ('test',$1)", [state]);
  await q.run("INSERT INTO uploads(name,workspace_id,page_id,created_at) VALUES ('example.png','default','test',1)");
  await fs.writeFile(UPLOAD_DIR + "/example.png", "original bytes");
  await q.run("INSERT INTO uploads(name,workspace_id,page_id,created_at,object_key,byte_size) VALUES ($1,'default','test',1,$2,11)", [
    filename,
    objectKey,
  ]);
  await q.run("INSERT INTO users(id,email,name,color,created_at) VALUES ('owner','me@example.test','Owner','#000000',1)");
  await q.run(`INSERT INTO users(id,email,name,color,created_at,oidc_issuer,oidc_sub)
    VALUES ('peer','peer@example.test','Peer','#000000',1,'https://login.example.test','subject-id')`);
  await q.run("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES ('default','owner','owner',1), ('default','peer','member',1)");
  await q.run("INSERT INTO page_permissions(page_id,principal_type,principal_id,level,created_at) VALUES ('test','user','owner','full',1)");
  await q.run(`INSERT INTO sessions(id,user_id,expires_at,oidc_issuer) VALUES
    ('old','owner',9999999999999,NULL), ('oidc','peer',9999999999999,'https://login.example.test')`);
  await q.run("INSERT INTO api_tokens(id,user_id,workspace_id,name,token_hash,prefix,created_at) VALUES ('t','owner','default','fixture','oldhash','t',1)");
  await q.run("INSERT INTO workspace_invite_links(workspace_id,token,created_at) VALUES ('default','oldlink',1)");
  // One account participates in both workspaces. Another owns only the first.
  await q.run("INSERT INTO workspaces(id,name,created_at) VALUES ('second','Personal',2)");
  await q.run("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES ('second','peer','owner',2)");
  await q.run("UPDATE users SET last_workspace='second' WHERE id='peer'");
  await q.run("INSERT INTO pages(id,workspace_id,title,created_at,updated_at,is_private) VALUES ('other','second','Private',2,2,true)");
  await q.run("INSERT INTO page_permissions(page_id,principal_type,principal_id,level,created_at) VALUES ('other','user','peer','full',2)");
  await q.run("INSERT INTO uploads(name,workspace_id,page_id,created_at) VALUES ('second.txt','second','other',2)");
  await fs.writeFile(UPLOAD_DIR + "/second.txt", "personal attachment");
  await q.run("INSERT INTO api_tokens(id,user_id,workspace_id,name,token_hash,prefix,created_at) VALUES ('t2','peer','second','fixture','otherhash','u',2)");
  await q.run("INSERT INTO workspace_invite_links(workspace_id,token,created_at) VALUES ('second','secondlink',2)");
  assert.equal(status().settings.enabled, true);
  await maintenance();
  const first = status();
  assert.equal(first.lastTest?.files, 3);
  assert.equal(first.lastTest?.pages, 2);
  assert.equal(first.snapshots.length, 1);
  assert.equal(first.pending, false);
  assert.deepEqual(first.errors, {});
  const id = first.snapshots[0].id;
  const cli = (action: string) => execFileSync(process.execPath, ["--import", "tsx", "server/backups/cli.ts", action], { encoding: "utf8" });
  cli("refresh");
  const report = JSON.parse(cli("status"));
  assert.equal(report.snapshots, 1);
  assert.equal(report.lastBackup, first.lastBackup);
  assert.deepEqual(report.settings, first.settings);
  assert.deepEqual(report.errors, {});
  assert.equal(await q.value("SELECT count(*) FROM pg_database WHERE datname LIKE 'literacy_restore_%'"), 0);

  // The standalone copy gets a new snapshot ID. Recover using only that copy
  // and the key, with no preexisting data directory or source database.
  const fresh: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: "postgres://postgres:fixture@destination:5432/never_created",
    DATA_DIR: "/tmp/fresh-literacy",
    LITERACY_BACKUP_DIR: "/tmp/fresh-repository/backup",
  };
  for (const name of Object.keys(fresh)) if (name.startsWith("LITERACY_UPLOAD_S3_")) delete fresh[name];
  let restoreStart = 0;
  await download(
    id,
    async (file) => {
      const dir = "/tmp/fresh-repository";
      restoreStart = performance.now();
      await fs.mkdir(dir);
      execFileSync("tar", ["-xf", file, "-C", dir]);
      const args = ["--repo", dir + "/backup", "--no-cache"];
      const env = { ...process.env, RESTIC_PASSWORD: process.env.LITERACY_BACKUP_PASSWORD };
      const snapshots = JSON.parse(execFileSync("restic", [...args, "snapshots", "--json"], { env, encoding: "utf8" }));
      assert.equal(snapshots.length, 1);
      assert.throws(() =>
        execFileSync("restic", [...args, "snapshots"], { env: { ...env, RESTIC_PASSWORD: "wrong" }, stdio: "ignore" }),
      );
      execFileSync("node", ["--import", "tsx", "server/backups/cli.ts", "restore", snapshots[0].id, "--confirm"], { env: fresh });
    },
    first.settings.reserveGiB,
  );

  assert.match(read(fresh), /Original original bytes 0$/);
  console.log("Fresh cluster restore and verification (ms):", Math.round(performance.now() - restoreStart));

  await q.run("UPDATE pages SET title='Newer' WHERE id='test'");
  await fs.unlink(UPLOAD_DIR + "/example.png");
  await assert.rejects(takeBackup);
  assert.equal(status().snapshots.length, 1);
  await fs.writeFile(UPLOAD_DIR + "/example.png", "new bytes");
  await takeBackup();
  assert.equal(status().errors.Backup, undefined);
  await verify(id);
  const { slot } = await restore(id);
  assert.equal(selectedSlot(), slot);
  assert.equal(await q.value("SELECT title FROM pages WHERE id='test'"), "Newer");
  assert.equal(await fs.readFile(UPLOAD_DIR + "/example.png", "utf8"), "new bytes");
  assert.equal(await fs.readFile(uploadsFor(slot) + "/example.png", "utf8"), "original bytes");
  // A fresh Node process sees the selected pair. A rollback reopens the old pair.
  function read(env = process.env) {
    return execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
    import assert from 'node:assert/strict';
    import * as Y from 'yjs';
    import { q, UPLOAD_DIR, pageAccess, uploadOwner, pickWorkspace, workspaceRole } from './server/db.ts';
    import { pool } from './server/pg.ts';
    import fs from 'node:fs';
    const doc = new Y.Doc();
    Y.applyUpdate(doc, await q.value("SELECT state FROM docs WHERE page_id='test'"));
    assert.equal(doc.getText("test").toString(), "a real editor update");
    assert.equal(await pageAccess("test", "owner"), "full");
    assert.equal(await pageAccess("test", "peer"), null);
    assert.equal(await workspaceRole("peer", "default"), "member");
    assert.equal(await workspaceRole("peer", "second"), "owner");
    assert.deepEqual(await q.one("SELECT oidc_issuer, oidc_sub FROM users WHERE id='peer'"),
      { oidc_issuer: "https://login.example.test", oidc_sub: "subject-id" });
    assert.deepEqual(await q.one("SELECT oidc_issuer, oidc_sub FROM users WHERE id='owner'"),
      { oidc_issuer: null, oidc_sub: null });
    assert.equal(await workspaceRole("owner", "second"), null);
    assert.equal(await pickWorkspace("peer", undefined), "second");
    assert.equal(await pageAccess("other", "peer"), "full");
    assert.equal(await pageAccess("other", "owner"), null);
    assert.equal((await uploadOwner("second.txt")).workspaceId, "second");
    assert.equal(fs.readFileSync(UPLOAD_DIR + '/second.txt', 'utf8'), "personal attachment");
    for (const name of ["example.png", "${filename}"]) {
      assert.equal((await uploadOwner(name)).pageId, "test");
    }
    const expected = UPLOAD_DIR === "/tmp/literacy-fixture/uploads" ? 2 : 0;
    for (const table of ["api_tokens","workspace_invite_links"]) {
      if (await q.value("SELECT count(*) FROM "+table) !== expected) throw new Error("Unexpected credentials after recovery");
    }
    if (await q.value("SELECT count(*) FROM uploads WHERE object_key IS NOT NULL") === 0) {
      if (fs.readFileSync(UPLOAD_DIR + '/${filename}', 'utf8') !== "remote data") throw new Error("Missing restored object");
    } else if (UPLOAD_DIR !== "/tmp/literacy-fixture/uploads") throw new Error("Recovery still depends on upload bucket");
    console.log(await q.value("SELECT title FROM pages WHERE id='test'"), fs.readFileSync(UPLOAD_DIR + '/example.png','utf8'), await q.value("SELECT count(*) FROM sessions"));
    await pool.end();
  `,
      ],
      { encoding: "utf8", env },
    ).trim();
  }
  assert.match(read(), /Original original bytes 0$/);
  await exclusive(() => selectExisting("original"));
  assert.match(read(), /Newer new bytes 2$/);
  console.log("Encrypted backup, automated restore test, portable recovery, activation and rollback passed.");
} finally {
  await pool.end();
}

