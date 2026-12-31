import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApk, checkSigner, preflight, versionCode } from "./mobile.mjs";

test("mobile build codes increase across patch, minor and major releases without collisions", () => {
  const versions = ["0.1.0", "0.1.1", "0.1.9999", "0.2.0", "0.999.9999", "1.0.0", "209.999.9999"];
  const codes = versions.map(versionCode);
  assert.equal(codes[0], 10000);
  assert(codes.every((n, i) => n <= 2100000000 && n > (codes[i - 1] || 0)));
  for (const invalid of ["", "1.1", "1.1.01", "0.0.0", "1.1.10000", "1.1000.0", "210.0.0", "1.2.3-rc"]) {
    assert.throws(() => versionCode(invalid));
  }
});

test("only a current main push can publish a new mobile version", () => {
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "literacy-ai/literacy", GITHUB_REF: "refs/heads/main",
    GITHUB_EVENT_NAME: "push", GITHUB_SHA: "candidate", MOBILE_RELEASES: "enabled", VERSION: "1.2.3",
  };
  const gh = (sha = "candidate", versions = "1.2.1\n1.2.2") => (_, path, flag) => {
    if (path === "repos/literacy-ai/literacy/git/ref/heads/main") return sha;
    assert.equal(path, "repos/literacy-ai/literacy/tags?per_page=100");
    assert.equal(flag, "--paginate");
    return versions;
  };
  preflight(env, gh());
  for (const change of [
    { GITHUB_ACTIONS: "false" }, { GITHUB_REPOSITORY: "other/literacy" }, { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" }, { GITHUB_EVENT_NAME: "pull_request" },
    { MOBILE_RELEASES: "" }, { VERSION: "" }, { VERSION: "1.2.2" }, { VERSION: "1.1.9" },
  ]) assert.throws(() => preflight({ ...env, ...change }, gh()));
  assert.throws(() => preflight(env, gh("new-merge")));
});

test("only a matching non-debug APK with one trusted signer is releasable", () => {
  const apk = "package: name='so.literacy.mobile' versionCode='10053' versionName='0.1.53' compileSdkVersion='36'\n";
  checkApk("0.1.53", apk);
  for (const bad of [apk.replace("10053", "1"), apk.replace("0.1.53", "0.1.52"),
    apk.replace("so.literacy", "org.example"), apk + "application-debuggable\n", "simulator app"]) {
    assert.throws(() => checkApk("0.1.53", bad));
  }
  const pin = "a1".repeat(32);
  const signer = "Signer #1 certificate SHA-256 digest: " + pin + "\n";
  checkSigner(pin.toUpperCase(), signer);
  assert.throws(() => checkSigner(pin, ""));
  assert.throws(() => checkSigner("", signer));
  assert.throws(() => checkSigner("b1".repeat(32), signer));
  assert.throws(() => checkSigner(pin, signer + signer.replace("#1", "#2")));
});
