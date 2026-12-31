import test from "node:test";
import assert from "node:assert/strict";
import { expired } from "../../server/backups/desktop.ts";

const day = 86400000;
function snapshot(age: number, upgrade = false, inode = "123") {
  return {
    format: "literacy-local-1" as const, upgrade, revision: String(age),
    dir: "snapshot-" + age, time: (100 - age) * day, databaseBytes: 10,
    files: [{ name: "image.png", sha256: "abc", inode, size: 100 }],
  };
}

test("protect the most recent daily and upgrade backups even on a tight budget", () => {
  const backups = [snapshot(0, true), snapshot(9), snapshot(10, true), snapshot(11)];
  assert.deepEqual(expired(backups, 1), ["snapshot-10", "snapshot-11"]);
  assert.deepEqual(expired([snapshot(0), snapshot(1), snapshot(20, true)], 1), ["snapshot-1"]);
});

test("daily backups age out after a week and only count shared file bytes once", () => {
  const days = Array.from({ length: 9 }, (_, i) => snapshot(i));
  assert.deepEqual(expired(days, Infinity), ["snapshot-7", "snapshot-8"]);
  assert.deepEqual(expired(days.slice(0, 4), 130), ["snapshot-3"]);
  assert.deepEqual(expired([snapshot(0), snapshot(1, false, "456")], 130), ["snapshot-1"]);
});
