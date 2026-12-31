// No application dependencies or credentials are needed to plan a release.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const repository = "literacy-ai/literacy";
const image = "ghcr.io/" + repository;
const packagePath = "orgs/literacy-ai/packages/container/literacy";
const architectures = ["amd64", "arm64"];
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

export function nextVersion(previous, bump, floor) {
  const index = ["major", "minor", "patch"].indexOf(bump);
  assert(index >= 0, "Choose major, minor or patch");
  const parts = (previous ?? "0.0.0").split(".").map(Number);
  parts[index]++;
  parts.fill(0, index + 1);
  const version = parts.join(".");
  assert(stable.test("v" + floor) && stable.test("v" + version)
    && [...parts, ...floor.split(".").map(Number)].every(Number.isSafeInteger), "Invalid release version");
  return version.localeCompare(floor, "en", { numeric: true }) < 0 ? floor : version;
}

export function plan(bump, exec = run, dryRun = false) {
  const tags = exec("git", "tag", "--list", "v*", "--sort=-version:refname").split("\n");
  const previous = tags.find(tag => stable.test(tag));
  if (previous) {
    exec("git", "merge-base", "--is-ancestor", previous, "HEAD");
    if (!dryRun) assert.notEqual(exec("git", "rev-list", "-1", previous), exec("git", "rev-parse", "HEAD"),
      "This commit already has a server release");
  }
  const floor = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  return { previous, version: nextVersion(previous?.slice(1), bump, floor) };
}

export async function get(path, allowMissing = false) {
  let response;
  for (let attempt = 1; !response; attempt++) {
    try {
      response = await fetch("https://api.github.com/" + path, {
        headers: { Authorization: "Bearer " + process.env.GH_TOKEN },
        redirect: "error", signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      // GitHub closes connections left idle while the images load. A read is safe to repeat.
      if (attempt === 3) throw error;
    }
  }
  if (allowMissing && response.status === 404) return null;
  assert(response.ok, "GitHub returned " + response.status + " for " + path);
  return response.json();
}

// Keep storage, database and network defaults identical to a source install.
export function releaseCompose(source) {
  const build = /^    build: \.$/gm;
  assert.equal(source.match(build)?.length, 1, "Review the release Compose file after changing the build");
  return source.replace(build, "    image: " + image + ":latest");
}

function verifyPackage(pkg) {
  assert.equal(pkg.owner.login + "/" + pkg.name, repository);
  if (pkg.repository) assert.equal(pkg.repository.full_name, repository);
}

export async function publish({ previous, version }, env, exec = run, api = get) {
  const sha = env.GITHUB_SHA;
  assert(env.SERVER_RELEASES === "enabled" && env.DRY_RUN === "false"
    && env.GITHUB_ACTIONS === "true" && ["workflow_dispatch", "push"].includes(env.GITHUB_EVENT_NAME)
    && env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main");
  assert.equal(version, env.VERSION, "The planned version changed during testing");
  assert.equal(exec("git", "rev-parse", "HEAD"), sha);
  assert.equal((await api("repos/" + repository + "/git/ref/heads/main")).object.sha, sha,
    "main moved during testing. Start a new run.");
  const tag = "v" + version;
  assert.equal(await api("repos/" + repository + "/git/ref/tags/" + tag, true), null,
    "The release tag already exists");
  const existing = await api(packagePath, true);
  if (existing) {
    verifyPackage(existing);
    const tags = exec("gh", "api", "--paginate", packagePath + "/versions?per_page=100",
      "--jq", ".[].metadata.container.tags[]").split("\n");
    assert(!tags.includes(version), "This image version already exists. Inspect the previous run.");
  }

  // Load and validate BOTH archives before the first registry write. No second build.
  for (const arch of architectures) {
    exec("docker", "load", "-i", env.RUNNER_TEMP + "/images/literacy-" + arch + ".tar");
    const [info] = JSON.parse(exec("docker", "image", "inspect", "literacy:" + arch));
    const labels = info.Config.Labels;
    assert.equal(info.Os + "/" + info.Architecture, "linux/" + arch);
    assert.equal(labels["org.opencontainers.image.revision"], sha);
    assert.equal(labels["org.opencontainers.image.version"], version);
    assert.equal(labels["org.opencontainers.image.source"], "https://github.com/" + repository);
  }

  const target = image + ":" + version;
  const refs = architectures.map(arch => target + "-" + arch);
  assert.equal((await api("repos/" + repository + "/git/ref/heads/main")).object.sha, sha,
    "main moved while checking images. Start a new run.");
  for (const [index, arch] of architectures.entries()) {
    exec("docker", "tag", "literacy:" + arch, refs[index]);
    exec("docker", "push", "--quiet", "--platform", "linux/" + arch, refs[index]);
  }
  verifyPackage(await api(packagePath));
  const create = (...args) => exec("docker", "buildx", "imagetools", "create", ...args);
  create("--tag", target, ...refs);
  const inspect = ref => JSON.parse(exec("docker", "buildx", "imagetools", "inspect", "--format", "{{json .Manifest}}", ref));
  const index = inspect(target);
  assert.match(index.digest, /^sha256:[a-f0-9]{64}$/);
  const pinned = image + "@" + index.digest;
  assert.deepEqual(index.manifests.map(({ platform: p }) => p.os + "/" + p.architecture).sort(),
    ["linux/amd64", "linux/arm64"]);
  // Desktop installers and their update manifests own releases/latest.
  exec("gh", "release", "create", tag, "--repo", repository, "--latest=false", "--target", sha,
    "--title", "Literacy " + tag, "--notes", "Linux amd64 and arm64. Download compose.yaml for a new installation.\n\n"
      + "Version: `" + target + "`\n\nPinned image: `" + pinned + "`",
    "--generate-notes", ...(previous ? ["--notes-start-tag", previous] : []), env.RUNNER_TEMP + "/compose.yaml");
  create("--tag", image + ":latest", pinned);
  assert.equal(inspect(image + ":latest").digest, index.digest);
  return index.digest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const release = plan(process.argv[2], run, process.env.DRY_RUN === "true");
  if (process.argv[3] === "--publish") {
    await publish(release, process.env);
  } else if (process.argv[3] === "--compose") {
    writeFileSync(process.env.RUNNER_TEMP + "/compose.yaml", releaseCompose(readFileSync("docker-compose.yml", "utf8")));
  } else {
    console.log(release.version);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "previous=" + (release.previous?.slice(1) ?? "") + "\n");
  }
}
