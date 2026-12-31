import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { retainAssets } from "./retain-assets.mjs";

test("an update keeps only one generation of immutable web assets", t => {
  const root = mkdtempSync(join(tmpdir(), "release-assets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function build(version) {
    const dir = join(root, version);
    mkdirSync(join(dir, "assets"), { recursive: true });
    const script = "assets/app-" + version + ".js";
    const files = { [script]: true, "index.html": false, "version.json": false, "assets/stale.js": false };
    writeFileSync(join(dir, ".static.json"), JSON.stringify(files));
    for (const ext of ["", ".gz", ".br"]) writeFileSync(join(dir, script + ext), version);
    writeFileSync(join(dir, "index.html"), version);
    return dir;
  }
  const a = build("01234567"), b = build("12345678"), c = build("23456789");
  retainAssets(b, a);
  retainAssets(c, b);
  assert.equal(readFileSync(join(c, "index.html"), "utf8"), "23456789");
  assert.equal(readFileSync(join(c, "assets/app-12345678.js.br"), "utf8"), "12345678");
  assert(!existsSync(join(c, "assets/app-01234567.js")));
  const index = JSON.parse(readFileSync(join(c, ".static.json")));
  assert.equal(index["assets/app-12345678.js"], true);
  assert.equal(index["assets/app-01234567.js"], undefined);
});
