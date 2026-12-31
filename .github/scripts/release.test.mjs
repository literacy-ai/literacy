import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { get, plan, publish, releaseCompose } from "./release.mjs";
import { parseBuildInfo } from "../../shared/buildInfo.mjs";

test("images and Git archives report only the release number and exact source commit", () => {
  const commit = "a".repeat(40);
  for (const tag of ["0.1.0", "v0.1.0", "v0.1.0-12-gaaaaaaa"]) {
    assert.deepEqual(parseBuildInfo(commit + "\n" + tag + "\n"), { commit, version: "0.1.0" });
  }
  assert.deepEqual(parseBuildInfo(commit + "\ndev"), { commit, version: null });
  assert.deepEqual(parseBuildInfo("$Format:%H$\nbranch"), { commit: null, version: null });
});

test("use the server package version as a minimum and only stable server tags as the base", () => {
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)));
  assert.deepEqual(plan("patch", () => ""), { previous: undefined, version });
  const git = (_, command) => ({
    tag: "v9.0.0-rc.1\nv2.10.3\nv2.9.0\ndesktop-v5.0.1",
    "rev-list": "past", "rev-parse": "head",
  })[command];
  assert.equal(plan("patch", git).version, "2.10.4");
  assert.equal(plan("minor", git).version, "2.11.0");
  assert.equal(plan("major", git).version, "3.0.0");
  assert.throws(() => plan("other", git), /Choose/);
  assert.throws(() => plan("patch", () => "v1.0.0"), /already has/);
  assert.equal(plan("patch", () => "v1.0.0", true).version, "1.0.1");
});

test("downloadable Compose uses the release image and keeps the existing storage", () => {
  const source = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");
  const compose = releaseCompose(source);
  assert.equal(compose.replace("image: ghcr.io/literacy-ai/literacy:latest", "build: ."), source);
  assert.throws(() => releaseCompose(compose));
});

const digest = "sha256:" + "b".repeat(64);
// Never contact a registry or create a tag in tests.
function fixture() {
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: "literacy-ai/literacy", GITHUB_SHA: "abc", VERSION: "1.1.0", RUNNER_TEMP: "/tmp",
    DRY_RUN: "false", SERVER_RELEASES: "enabled",
  };
  const pkg = { owner: { login: "literacy-ai" }, name: "literacy" };
  const state = { pkg, main: "abc", tags: "", ref: null, armRevision: "abc", arches: ["amd64", "arm64"], latest: digest };
  const writes = [];
  const api = async (path, allowMissing) => {
    if (path.includes("/tags/")) return state.ref;
    if (path.includes("/heads/")) return { object: { sha: state.main } };
    if (path.includes("/packages/")) return allowMissing ? state.pkg : pkg;
    assert.fail(path);
  };
  const exec = (...args) => {
    const cmd = args.join(" ");
    if (cmd === "git rev-parse HEAD") return "abc";
    if (cmd.startsWith("gh api ")) return state.tags;
    if (cmd.startsWith("docker load ") || cmd.startsWith("docker tag ")) return;
    if (cmd.startsWith("docker image inspect ")) {
      const arch = args.at(-1).split(":")[1];
      return JSON.stringify([{ Os: "linux", Architecture: arch, Config: { Labels: {
        "org.opencontainers.image.revision": arch === "amd64" ? "abc" : state.armRevision,
        "org.opencontainers.image.version": "1.1.0",
        "org.opencontainers.image.source": "https://github.com/literacy-ai/literacy",
      } } }]);
    }
    if (cmd.includes("imagetools inspect")) return JSON.stringify({
      digest: cmd.endsWith(":latest") ? state.latest : digest,
      manifests: state.arches.map(architecture => ({ platform: { os: "linux", architecture } })),
    });
    if (/^(docker push|docker buildx imagetools create|gh release create) /.test(cmd)) return writes.push(cmd);
    assert.fail(cmd);
  };
  const release = () => publish({ previous: "v1.0.0", version: "1.1.0" }, env, exec, api);
  return { env, state, writes, release };
}

test("API reads retry a dropped connection, but not forever", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls < 3) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ ok: true }));
  });
  assert.deepEqual(await get("repos/literacy-ai/literacy"), { ok: true });
  assert.equal(calls, 3);
  calls = -10;
  await assert.rejects(get("repos/literacy-ai/literacy"), /fetch failed/);
  assert.equal(calls, -7);
});

test("publish both tested architectures and create the release before promoting latest", async () => {
  for (const firstPackage of [true, false]) {
    const { env, state, writes, release } = fixture();
    if (firstPackage) state.pkg = null;
    else env.GITHUB_EVENT_NAME = "push";
    assert.equal(await release(), digest);
    assert.equal(writes.length, 5);
    assert.match(writes[0], /docker push .*linux\/amd64 .*:1\.1\.0-amd64$/);
    assert.match(writes[1], /docker push .*linux\/arm64 .*:1\.1\.0-arm64$/);
    assert.match(writes[2], /create --tag .*:1\.1\.0 .*:1\.1\.0-amd64 .*:1\.1\.0-arm64$/);
    assert.match(writes[3], /gh release create v1\.1\.0 .*--latest=false --target abc .*--generate-notes --notes-start-tag v1\.0\.0/s);
    assert.ok(writes[3].endsWith("/compose.yaml"));
    assert.ok(writes[4].endsWith(":latest ghcr.io/literacy-ai/literacy@" + digest));
  }
});

test("latest is promoted only to the verified digest", async () => {
  const bad = fixture();
  bad.state.latest = "sha256:" + "d".repeat(64);
  await assert.rejects(bad.release());
});

test("reject unsafe destinations, stale inputs and incorrect images before any push", async () => {
  for (const change of [
    f => f.env.DRY_RUN = "true",
    f => f.env.GITHUB_EVENT_NAME = "pull_request",
    f => f.env.GITHUB_REPOSITORY = "other/literacy",
    f => f.env.SERVER_RELEASES = "",
    f => f.env.SERVER_RELEASES = "public",
    f => f.env.GITHUB_REF = "refs/heads/other",
    f => f.env.VERSION = "1.2.0",
    f => f.state.main = "newer",
    f => f.state.ref = { object: { sha: "existing" } },
    f => f.state.pkg.name = "other",
    f => f.state.tags = "latest\n1.1.0",
    f => f.state.armRevision = "wrong",
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.release());
    assert.deepEqual(f.writes, []);
  }
});

test("a missing platform blocks the GitHub release and latest", async () => {
  const f = fixture();
  f.state.arches.pop();
  await assert.rejects(f.release());
  assert.equal(f.writes.length, 3);
});
