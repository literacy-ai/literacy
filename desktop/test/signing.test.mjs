import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { signing } from "../scripts/signing.mjs";

const win = { CSC_NAME: "CN=Example", CSC_LINK: "certificate", CSC_KEY_PASSWORD: "password" };
const mac = { ...win, MAC_API_KEY: "key", APPLE_API_KEY_ID: "id", APPLE_API_ISSUER: "issuer" };
const unsigned = { DESKTOP_UNSIGNED: "enabled" };

test("complete publisher settings always sign, even if unsigned builds are allowed", () => {
  for (const [platform, env] of [["darwin", mac], ["win32", win]]) {
    assert.equal(signing(platform, env), "publisher");
    assert.equal(signing(platform, { ...env, ...unsigned }), "publisher");
  }
  assert.equal(signing("linux", {}), "none");
});

test("unsigned builds need the exact setting and no publisher settings at all", () => {
  for (const [platform, env] of [["darwin", mac], ["win32", win]]) {
    // GitHub passes missing secrets and variables as empty strings.
    const empty = Object.fromEntries(Object.keys(env).map(name => [name, ""]));
    assert.equal(signing(platform, { ...empty, ...unsigned }), "unsigned");
    for (const value of [undefined, "", "true", "Enabled", "disabled"]) {
      assert.throws(() => signing(platform, { ...empty, DESKTOP_UNSIGNED: value }), /No publisher certificate/);
    }
    for (const name of Object.keys(env)) {
      assert.throws(() => signing(platform, { ...env, ...unsigned, [name]: " " }), new RegExp("Missing " + name));
      assert.throws(() => signing(platform, { ...empty, ...unsigned, [name]: env[name] }), /Incomplete/);
    }
  }
  assert.throws(() => signing("freebsd", unsigned), /Unsupported/);
});

test("the release script stops when signing is misconfigured", { skip: process.platform === "linux" }, () => {
  const run = env => spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/signing.mjs", import.meta.url))], {
    encoding: "utf8", env: { SYSTEMROOT: process.env.SYSTEMROOT, ...env },
  });
  assert.equal(run(unsigned).stdout, "unsigned\n");
  const failed = run({ CSC_LINK: "private value", ...unsigned });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.doesNotMatch(failed.stderr, /private value/); // Name the settings, never print their values.
});
