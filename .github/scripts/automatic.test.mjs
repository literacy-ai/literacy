import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { enabledChannels, planReleases, workflowPlan } from "./automatic.mjs";
import { nextVersion } from "./release.mjs";

// Real Git history with no remote. All API responses are synthetic.
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "literacy-plan-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
    "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd, encoding: "utf8" }).trimEnd();
  run("init", "-q", "-b", "main");
  function write(path, contents) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  }
  let sequence = 0;
  function commit(...files) {
    for (const file of files) write(file, "change " + sequence);
    run("add", "-A");
    run("commit", "-qm", "change " + sequence++);
    return run("rev-parse", "HEAD");
  }
  for (const dir of ["", "mobile/", "desktop/"]) write(dir + "package.json", '{"version":"0.1.0"}');
  const root = commit("web/old file.ts", "README.md", "website/index.html");
  const prs = [], deployments = [];
  function label(sha, name, files) {
    prs.push({ merged_at: "today", number: prs.length + 1, merge_commit_sha: sha, labels: [{ name }], files });
  }
  function api(path) {
    const url = new URL("https://example.test/" + path);
    const end = url.pathname.split("/").at(-1);
    if (path.includes("releases/tags/")) return { tag_name: end, draft: false, prerelease: false };
    if (end === "statuses") return [{ state: url.pathname.includes("/2/") ? "failure" : "success" }];
    if (end === "deployments") return deployments;
    const start = (Number(url.searchParams.get("page")) - 1) * 100;
    const all = end === "pulls" ? prs : prs[Number(url.pathname.split("/").at(-2)) - 1].files;
    return all.slice(start, start + 100);
  }
  return { root, run, commit, label, deployments, plan: (opts) => planReleases({ run, api, ...opts }) };
}

const changed = plan => Object.keys(plan).filter(k => plan[k].changed);

test("an untagged initial build still includes changes that landed before automation", async t => {
  const f = fixture(t);
  f.commit("mobile/app.ts");
  f.commit(".github/workflows/automatic.yml");
  f.commit("docs/help.md");
  const plan = await f.plan();
  assert.deepEqual(changed(plan), ["server", "desktop", "mobile", "website"]);
  assert.equal(plan.server.version, "0.1.0");
});

test("a docs-only merge is quiet. A failed release survives a later docs-only merge", async t => {
  const f = fixture(t);
  for (const tag of ["v0.1.0", "desktop-v0.1.0", "mobile-v0.1.0"]) f.run("tag", tag);
  f.deployments.push({ id: 1, sha: f.root });
  f.commit(".github/workflows/automatic.yml", "tests/case.ts", "docs/guide.md");
  assert.deepEqual(changed(await f.plan()), []);
  f.commit("shared/model.ts");
  f.commit("README.md");
  const plan = await f.plan();
  assert.deepEqual(changed(plan), ["server", "desktop"]);
  assert.equal(plan.server.version, "0.1.1");
});

test("full diffs cover moves across components, deletes and changes beyond the GitHub file filter limit", async t => {
  const f = fixture(t);
  for (const tag of ["v0.1.0", "desktop-v0.1.0", "mobile-v0.1.0"]) f.run("tag", tag);
  f.deployments.push({ id: 1, sha: f.root });
  f.run("mv", "web/old file.ts", "mobile/renamed file.ts");
  f.commit(...Array.from({ length: 350 }, (_, i) => "docs/" + i + ".md"), "website/assets/new.webp");
  assert.deepEqual(changed(await f.plan()), ["server", "desktop", "mobile", "website"]);
  f.run("rm", "mobile/renamed file.ts");
  f.commit("web/old file.ts");
  f.run("restore", "--source", f.root, "--", "web/old file.ts");
  f.commit("docs/note.md");
  assert.deepEqual(changed(await f.plan()), ["website"]);
});

test("only lagging channels catch up after a partial release, even if the latest push only changes tests", async t => {
  const f = fixture(t);
  for (const tag of ["v1.0.0", "desktop-v3.10.9", "desktop-v4.0.0-rc.1", "mobile-v1.2.0"]) f.run("tag", tag);
  f.deployments.push({ id: 1, sha: f.root });
  const released = f.commit("docs/agents.md", "website/index.html");
  f.run("tag", "-a", "v1.0.1", "-m", "server");
  f.deployments.unshift({ id: 2, sha: released });
  f.commit("tests/e2e/check.spec.ts");
  const plan = await f.plan();
  assert.deepEqual(changed(plan), ["desktop", "website"]);
  assert.equal(plan.desktop.version, "3.10.10");
  f.run("tag", "desktop-v3.10.10");
  f.deployments.unshift({ id: 3, sha: released });
  assert.deepEqual(changed(await f.plan()), []);
});

test("grouped PRs retain the highest label per affected component, including moves and paginated files", async t => {
  const f = fixture(t);
  for (const tag of ["v1.3.0", "desktop-v2.2.9", "mobile-v0.1.0"]) f.run("tag", tag);
  const web = f.commit("web/core.ts");
  const native = f.commit("mobile/client.ts", "desktop/app/main.mjs");
  const last = f.commit("desktop/app/menu.mjs");
  for (let i = 0; i < 100; i++) f.label(f.root, "release:major", [{ filename: "web/core.ts" }]);
  f.label(web, "release:minor", [{ filename: "web/core.ts" }]);
  f.label(native, "release:major", [...Array(100).fill({ filename: "docs/test.md" }),
    { filename: "mobile/client.ts", previous_filename: "desktop/app/old.ts" }]);
  f.label(last, "release:minor", [{ filename: "desktop/app/menu.mjs" }]);
  const plan = await f.plan();
  assert.deepEqual([plan.server.version, plan.desktop.version, plan.mobile.version], ["1.4.0", "3.0.0", "1.0.0"]);
  f.run("tag", "v1.4.0", web);
  f.commit("web/fix.ts");
  assert.equal((await f.plan()).server.version, "1.4.1");
});

test("a truncated PR file list cannot hide a requested bump or trigger an unrelated build", async t => {
  const f = fixture(t);
  for (const tag of ["v1.0.0", "desktop-v2.0.0", "mobile-v0.1.0"]) f.run("tag", tag);
  const commit = f.commit("mobile/launcher.ts");
  f.label(commit, "release:minor", Array(3000).fill({ filename: "docs/info.md" }));
  const plan = await f.plan();
  assert.equal(plan.mobile.version, "0.2.0");
  assert.equal(plan.desktop.changed || plan.server.changed, false);
});

test("a preview emits no releases, and only enabled changes on main reach build jobs", async t => {
  const f = fixture(t);
  for (const tag of ["v1.0.0", "desktop-v2.0.0", "mobile-v0.1.0"]) f.run("tag", tag);
  f.deployments.push({ id: 1, sha: f.root });
  const commit = f.commit("web/editor.ts", "website/index.html");
  f.label(commit, "release:minor", [{ filename: "web/editor.ts" }, { filename: "website/index.html" }]);
  const plan = await f.plan();
  const env = {
    GITHUB_REPOSITORY: "literacy-ai/literacy", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
    VISIBILITY: "public", SERVER_RELEASES: "enabled", DESKTOP_RELEASES: "enabled",
    MOBILE_RELEASES: "enabled", WEBSITE_PUBLISH: "enabled",
  };
  assert.deepEqual(workflowPlan(plan, env).outputs, ["server=1.1.0", "desktop=2.1.0", "website=true", "bump=minor"]);
  const preview = workflowPlan(plan, { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" });
  assert.deepEqual(preview.outputs, []);
  assert.match(preview.summary, /Preview only[\s\S]*2\.1\.0/);
  assert.deepEqual(workflowPlan(plan, { ...env, VISIBILITY: "private" }).outputs, ["server=1.1.0", "desktop=2.1.0", "bump=minor"]);
  assert.throws(() => workflowPlan(plan, { ...env, GITHUB_REF: "refs/heads/feature" }));
  assert.throws(() => workflowPlan(plan, { ...env, GITHUB_REPOSITORY: "other/literacy" }));
});

test("no guessing after incomplete history, an unpublished tag or an API error", async t => {
  const f = fixture(t);
  f.run("tag", "v1.1.0");
  await assert.rejects(f.plan({ api: () => null }), /no published stable release/);
  await assert.rejects(f.plan({ api: () => { throw Error("offline"); } }), /offline/);
  await assert.rejects(f.plan({ run: () => "true" }), /Full history/);
});

test("release flags are independent, and only the website needs a public repository", () => {
  const all = { server: true, desktop: true, mobile: true, website: true };
  const none = { server: false, desktop: false, mobile: false, website: false };
  const flags = { SERVER_RELEASES: "enabled", DESKTOP_RELEASES: "enabled", MOBILE_RELEASES: "enabled", WEBSITE_PUBLISH: "enabled" };
  assert.deepEqual(enabledChannels({}), none);
  assert.deepEqual(enabledChannels({ ...flags, VISIBILITY: "public" }), all);
  assert.deepEqual(enabledChannels({ ...flags, VISIBILITY: "private" }), { ...all, website: false });
  assert.deepEqual(enabledChannels({ VISIBILITY: "public", SERVER_RELEASES: "public" }), none);
  assert.equal(nextVersion("2.9.0", "minor", "2.1.0"), "2.10.0");
  assert.equal(nextVersion("2.9.0", "patch", "3.0.0"), "3.0.0");
});
