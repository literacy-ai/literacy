import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseDisposition } from "content-disposition";
import { originalFilename } from "../../shared/filename.ts";

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "literacy-storage-"));
test.after(() => fs.rm(temp, { recursive: true, force: true }));
for (const name of Object.keys(process.env)) if (/^LITERACY_(UPLOAD|BACKUP)_S3_/.test(name)) delete process.env[name];
Object.assign(process.env, {
  DATA_DIR: temp,
  PATH: temp + ":" + process.env.PATH,
  LITERACY_BACKUP_PASSWORD: "fixture-recovery-key",
  DEMO_MODE: "false",
  DATABASE_URL: "postgres://fixture:secret@localhost/fixture",
  LITERACY_UPLOAD_S3_BUCKET: "private-media",
  LITERACY_UPLOAD_S3_ENDPOINT: "https://storage.invalid",
  LITERACY_UPLOAD_S3_REGION: "auto",
  LITERACY_UPLOAD_S3_ACCESS_KEY_ID: "fixture-access",
  LITERACY_UPLOAD_S3_SECRET_ACCESS_KEY: "fixture-secret",
  LITERACY_BACKUP_S3_BUCKET: "encrypted",
  LITERACY_BACKUP_S3_ENDPOINT: "https://backup.invalid",
  LITERACY_BACKUP_S3_ACCESS_KEY_ID: "backup-access",
  LITERACY_BACKUP_S3_SECRET_ACCESS_KEY: "backup-secret",
});
const { bucketConfig, storeUpload, copyForBackup, removeUpload, checkRemote } = await import("../../server/storage.ts");
const { repository } = await import("../../server/backups/space.ts");
const name = "abcdefghijklmnop.txt";
const file = path.join(temp, "uploads", name);
await fs.mkdir(path.dirname(file));

test("download names cannot override file handling or expose folders", async () => {
  const { fileHeaders } = await import("../../server/storage.ts");
  const headers = new Headers();
  const locals = { uploadFilename: originalFilename("folder/sub\\דוח\r\n\u202e.🎯.tar.GZ") };
  const res = { locals, set: (k: string, v: string) => headers.set(k, v) } as unknown as import("express").Response;
  fileHeaders(res, "/data/uploads/abcdefghijklmnop.bin");
  const disposition = parseDisposition(headers.get("content-disposition")!);
  assert.equal(disposition.type, "attachment");
  assert.equal(disposition.parameters.filename, "דוח.🎯.tar.GZ");
  assert.match(headers.get("content-security-policy")!, /sandbox/);
  locals.uploadFilename = "100%20.pdf";
  fileHeaders(res, name);
  assert.equal(parseDisposition(headers.get("content-disposition")!).type, "attachment");
  assert.equal(parseDisposition(headers.get("content-disposition")!).parameters.filename, "100%20.pdf");
  fileHeaders(res, "abcdefghijklmnop.pdf");
  assert.equal(parseDisposition(headers.get("content-disposition")!).type, "inline");
  for (const invalid of ["dir/..", ".", "\r\n", "a".repeat(513)]) assert.equal(originalFilename(invalid), null);
});

test("separate credential scopes and HTTPS-only endpoints", () => {
  assert.equal(repository, "s3:https://backup.invalid/encrypted/literacy-v1");
  for (const endpoint of [
    "http://example.com",
    "https://user@example.com",
    "https://example.com/escape",
    "https://example.com?secret",
  ]) {
    assert.throws(() => bucketConfig("UPLOAD", { ...process.env, LITERACY_UPLOAD_S3_ENDPOINT: endpoint }));
  }
  assert.throws(() => bucketConfig("BACKUP", { LITERACY_BACKUP_S3_REGION: "a" }));
  assert.equal(bucketConfig("UPLOAD", {}), undefined);
});

test("stream through a private bucket, round-trip to backup, then remove", async (t) => {
  const calls: string[] = [];
  let body = "";
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.href, "https://storage.invalid/private-media/uploads/original/" + name);
    assert.equal(options.redirect, "error");
    const headers = new Headers(options.headers);
    assert.match(headers.get("authorization")!, /^AWS4-HMAC-SHA256 Credential=fixture-access\/\d+\/auto\/s3\/aws4_request/);
    assert.ok(!headers.get("authorization")!.includes("fixture-secret"));
    calls.push(options.method!);
    if (options.method === "PUT") {
      body = await new Response(options.body).text();
      assert.equal(body, "hello");
      assert.equal(headers.get("x-amz-content-sha256"), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    }
    return new Response(options.method === "GET" ? body : null);
  });
  await fs.writeFile(file, "hello");
  const stored = await storeUpload(name);
  assert.equal(stored.byte_size, 5);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
  await checkRemote(stored.object_key!);
  await copyForBackup(stored, path.join(temp, "copy"));
  assert.equal(await fs.readFile(path.join(temp, "copy"), "utf8"), "hello");
  await assert.rejects(copyForBackup({ ...stored, byte_size: 9 }, path.join(temp, "bad")), /size mismatch/);
  await removeUpload(stored);
  assert.deepEqual(calls, ["PUT", "HEAD", "GET", "GET", "DELETE"]);
});

test("failed writes cannot issue a file record or leave a public staging file", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("sensitive error", { status: 403 }));
  await fs.writeFile(file, "test");
  await assert.rejects(storeUpload(name), /Upload storage returned HTTP 403/);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
  await assert.rejects(checkRemote("../other"), /Invalid upload key/);
});

test("Restic uses only the backup credential and ignores old local success dates", async () => {
  const { listSnapshots } = await import("../../server/backups/engine.ts");
  const { status } = await import("../../server/backups/service.ts");
  const { defaultBackupSettings } = await import("../../shared/backups.ts");
  const { saveControl } = await import("../../server/backups/location.ts");
  const settings = { ...defaultBackupSettings, enabled: false, intervalHours: 6 };
  saveControl(
    "status.json",
    JSON.stringify({
      settings,
      lastBackup: 1,
      snapshots: [{ id: "a".repeat(64) }],
      errors: {},
      repositoryBytes: 999,
    }),
  );
  const state = status();
  assert.equal(state.disk.remote, true);
  assert.deepEqual(state.settings, settings);
  assert.equal(state.lastBackup, undefined);
  assert.equal(state.repositoryBytes, undefined);
  assert.deepEqual(state.snapshots, []);
  await fs.writeFile(
    path.join(temp, "restic"),
    `#!/bin/sh
set -eu
test "$1" = snapshots
test "$RESTIC_REPOSITORY" = s3:https://backup.invalid/encrypted/literacy-v1
test "$RESTIC_PASSWORD" = fixture-recovery-key
test "$AWS_ACCESS_KEY_ID" = backup-access
test "$AWS_SECRET_ACCESS_KEY" = backup-secret
test "$AWS_DEFAULT_REGION" = us-east-1
if env | grep -Eq '^(DATABASE_URL|LITERACY_)'; then exit 1; fi
echo '[]'
`,
    { mode: 0o700 },
  );
  assert.deepEqual(await listSnapshots(), []);
});

test("private media keeps byte ranges and download headers", async (t) => {
  const { sendRemote } = await import("../../server/storage.ts");
  const key = "uploads/original/" + name;
  const headers = new Headers();
  const { Writable } = await import("node:stream");
  let status = 0;
  let body = "";
  const res = Object.assign(
    new Writable({
      write(chunk, _enc, done) {
        body += chunk.toString();
        done();
      },
    }),
    {
      locals: {},
      status(value: number) {
        status = value;
        return this;
      },
      set(key: string, value: string) {
        headers.set(key, value);
        return this;
      },
      type(value: string) {
        headers.set("content-type", value);
        return this;
      },
    },
  );
  t.mock.method(globalThis, "fetch", async (_url: URL, opts: RequestInit) => {
    const request = new Headers(opts.headers);
    assert.equal(request.get("range"), "bytes=1-3");
    return new Response("ell", {
      status: 206,
      headers: { "Content-Range": "bytes 1-3/5", "Content-Length": "3", "Accept-Ranges": "bytes" },
    });
  });
  await sendRemote(
    key,
    name,
    { method: "GET", headers: { range: "bytes=1-3" } } as import("express").Request,
    res as unknown as import("express").Response,
  );
  assert.equal(status, 206);
  assert.equal(body, "ell");
  assert.equal(headers.get("content-range"), "bytes 1-3/5");
  assert.equal(headers.get("cache-control"), "private, no-store");
  assert.equal(headers.get("content-disposition"), "attachment");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
});
