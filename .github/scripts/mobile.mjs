// Only the protected job can sign. The release APK is the one the build job produced.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const repository = "literacy-ai/literacy";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const run = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();

// Reserve three digits for minor, four for patch. Never wrap a field into the next one.
export function versionCode(version) {
  assert.match(version, stable);
  const [major, minor, patch] = version.split(".").map(Number);
  assert(major < 210 && minor < 1000 && patch < 10000, "Mobile version exceeds the Android build number range");
  const code = major * 10000000 + minor * 10000 + patch;
  assert(code > 0);
  return code;
}

export function preflight(env, gh = run) {
  assert(env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_NAME === "push"
    && env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REPOSITORY === repository
    && env.MOBILE_RELEASES === "enabled", "Mobile publishing is disabled");
  const code = versionCode(env.VERSION);
  const path = "repos/" + repository;
  assert.equal(gh("api", path + "/git/ref/heads/main", "--jq", ".object.sha"), env.GITHUB_SHA);
  const tags = gh("api", path + "/tags?per_page=100", "--paginate", "--jq",
    '.[] | select(.name | startswith("mobile-v")) | .name | sub("^mobile-v"; "")');
  for (const tag of tags.split("\n").filter(value => stable.test(value))) {
    assert(code > versionCode(tag), "Mobile release must be newer than " + tag);
  }
}

export function checkApk(version, manifest) {
  assert(manifest.startsWith("package: name='so.literacy.mobile' versionCode='" + versionCode(version) + "' versionName='" + version + "'"));
  assert.doesNotMatch(manifest, /^application-debuggable/m);
}

export function checkSigner(pin, report) {
  assert.match(pin, /^[a-f\d]{64}$/i);
  const digests = [...report.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f\d]+)$/gim)];
  assert.deepEqual(digests.map(match => match[1].toLowerCase()), [pin.toLowerCase()], "Unexpected Android signing certificate");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { VERSION, GITHUB_SHA, ANDROID_HOME, ANDROID_CERT_SHA256 } = process.env;
  const tool = (name, ...args) => execFileSync(ANDROID_HOME + "/build-tools/36.0.0/" + name, args, { encoding: "utf8" });
  if (process.argv[2] === "code") {
    console.log(versionCode(VERSION));
  } else if (process.argv[2] === "preflight") {
    preflight(process.env);
    checkApk(VERSION, tool("aapt", "dump", "badging", "app-release-unsigned.apk"));
    tool("zipalign", "-c", "-P", "16", "4", "app-release-unsigned.apk");
  } else if (process.argv[2] === "publish") {
    const apk = "Literacy-Android.apk";
    checkApk(VERSION, tool("aapt", "dump", "badging", apk));
    checkSigner(ANDROID_CERT_SHA256, tool("apksigner", "verify", "--print-certs", apk));
    preflight(process.env);
    run("release", "create", "mobile-v" + VERSION, "--repo", repository, "--target", GITHUB_SHA, "--latest=false",
      "--title", "Literacy Mobile " + VERSION,
      "--notes", "Android users can install Literacy-Android.apk. For iPhone, build the tagged source in Xcode using mobile/README.md.", apk);
  } else throw Error("Expected code, preflight or publish");
}
