import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upload-space-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, { DATA_DIR: dir, LITERACY_BACKUP_RESERVE_GIB: "2" });
const { withUploadSpace, stageUpload, lowSpace, receiveUpload } = await import("../server/uploadSpace.ts");
const { GiB } = await import("../server/backups/space.ts");

test("writers share a disk reserve across folders and release it on failure", async t => {
  t.mock.method(fs, "statfsSync", () => ({ bavail: 3, bsize: GiB }));
  const sibling = fs.mkdtempSync(path.join(dir, "stage-"));
  await assert.rejects(withUploadSpace(dir, GiB, async () => {
    await assert.rejects(withUploadSpace(sibling, 1, async () => assert.fail()), lowSpace);
    throw new Error("aborted");
  }), /aborted/);
  await withUploadSpace(dir, GiB, async () => {});
  await assert.rejects(withUploadSpace(dir, GiB + 1, async () => assert.fail()), lowSpace);
});

test("multipart reserves before writing and budgets the file limit without Content-Length", async t => {
  t.mock.method(fs, "statfsSync", () => ({ bavail: 2 * GiB + 100, bsize: 1 }));
  let writes = 0;
  const receive = (length?: string) => receiveUpload({ headers: { "content-length": length } } as Request,
    {} as Response, (_req, _res, next) => { writes++; next(); }, dir, 200);
  await assert.rejects(receive(), lowSpace);
  await assert.rejects(receive("101"), lowSpace);
  await receive("100");
  assert.equal(writes, 1);
});

test("a disk error during extraction removes the partial file", async t => {
  t.mock.method(fs, "statfsSync", () => ({ bavail: 3, bsize: GiB }));
  const dest = path.join(dir, "partial");
  await assert.rejects(stageUpload(dest, 10, async () => {
    fs.writeFileSync(dest, "start");
    throw Object.assign(new Error(), { code: "ENOSPC" });
  }), lowSpace);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(lowSpace({ code: "EDQUOT" }), true);
  assert.equal(lowSpace({ code: "ENOENT" }), false);
});
