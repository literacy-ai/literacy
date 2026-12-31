import assert from "node:assert/strict";
import test from "node:test";
import { downloadLink, downloadGrant } from "../../server/features/agent/attachments.ts";

test("signed download links expire after five minutes and bind the issuer, workspace and file", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
  const file = "abcdefghijklmnop.pdf";
  const link = await downloadLink("pat", "synthetic-hash", "workspace", file);
  const ticket = new URL(link.download_url).searchParams.get("ticket");
  assert.equal(link.expires_in, 300);
  assert.ok(!link.download_url.includes("synthetic-hash"));
  assert.deepEqual(await downloadGrant(file, ticket), { kind: "pat", hash: "synthetic-hash", workspace: "workspace" });
  assert.equal(await downloadGrant("abcdefghijklmnop.png", ticket), undefined);
  assert.equal(await downloadGrant(file, [ticket, ticket]), undefined);
  t.mock.timers.tick(299999);
  assert.ok(await downloadGrant(file, ticket));
  t.mock.timers.tick(1);
  assert.equal(await downloadGrant(file, ticket), undefined);
});
