// Read-only release planner. Use the actual published baselines, never just the
// last push: a newer merge, failed test or partial release can leave work pending.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { affected } from "./inputs.mjs";
import { get, nextVersion } from "./release.mjs";

const repo = "literacy-ai/literacy";
const prefixes = { server: "v", desktop: "desktop-v", mobile: "mobile-v" };
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 ** 2 }).trimEnd();

async function* pages(api, path) {
  for (let page = 1; ; page++) {
    const rows = await api(`repos/${repo}/${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    assert(Array.isArray(rows));
    yield* rows;
    if (rows.length < 100) return;
  }
}

// Pages has no version tag. A failed or still-pending deployment is not a baseline.
async function deployedSite(api) {
  for await (const deployment of pages(api, "deployments?environment=github-pages")) {
    const [status] = await api(`repos/${repo}/deployments/${deployment.id}/statuses?per_page=1`);
    if (status?.state === "success") return deployment.sha;
  }
}

function changes(run, base) {
  // -z preserves whitespace and unusual filenames. A rename can affect two
  // independent packages. Local Git has no pull request file-count limit.
  // With no publication yet, nothing in this package has shipped.
  const files = base
    ? run("diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", base, "HEAD", "--")
    : run("ls-tree", "-r", "-z", "--name-only", "HEAD");
  return new Set(files.split("\0").filter(Boolean).flatMap(affected));
}

async function applyLabels(api, run, plan) {
  const pending = Object.keys(prefixes).filter(key => plan[key].changed);
  if (!pending.length) return;
  const commits = new Map();
  for (const key of pending) {
    const base = plan[key].base;
    if (!commits.has(base)) {
      const range = base ? base + "..HEAD" : "HEAD";
      commits.set(base, new Set(run("rev-list", "--first-parent", range).split("\n")));
    }
  }
  // Include every merged PR in the pending range. Inspect its own paths so
  // a major mobile change doesn't also make an unrelated desktop fix major.
  for await (const pr of pages(api, "pulls?state=closed&base=main")) {
    if (!pr.merged_at) continue;
    const labels = pr.labels.map(l => l.name.toLowerCase());
    const bump = ["major", "minor"].find(b => labels.includes("release:" + b));
    if (!bump) continue;
    const keys = pending.filter(k => commits.get(plan[k].base).has(pr.merge_commit_sha));
    if (!keys.length) continue;
    const touched = new Set();
    let count = 0;
    for await (const file of pages(api, "pulls/" + pr.number + "/files")) {
      for (const path of [file.filename, file.previous_filename]) {
        if (path) for (const key of affected(path)) touched.add(key);
      }
      if (++count === 3000) break;
    }
    // GitHub truncates enormous PR file lists. Prefer a higher bump in doubt.
    for (const key of keys) {
      if ((count >= 3000 || touched.has(key)) && plan[key].bump !== "major") plan[key].bump = bump;
    }
  }
}

export async function planReleases({ api = get, run = git } = {}) {
  assert.equal(run("rev-parse", "--is-shallow-repository"), "false", "Full history and tags required");
  const tags = run("tag", "--list", "--sort=-version:refname").split("\n");
  const plan = {};
  const diffs = new Map();
  for (const key of [...Object.keys(prefixes), "website"]) {
    let base, previous;
    if (key === "website") {
      base = await deployedSite(api);
    } else {
      const prefix = prefixes[key];
      const tag = tags.find(t => t.startsWith(prefix) && stable.test(t.slice(prefix.length)));
      if (tag) {
        const release = await api("repos/" + repo + "/releases/tags/" + tag, true);
        assert(release && release.tag_name === tag && !release.draft && !release.prerelease,
          "Review " + tag + " before continuing. It has no published stable release.");
        base = run("rev-parse", "--verify", "refs/tags/" + tag + "^{commit}");
        previous = tag.slice(prefix.length);
      }
    }
    if (base) {
      assert.match(base, /^[a-f0-9]{40}$/);
      run("merge-base", "--is-ancestor", base, "HEAD");
    }
    if (!diffs.has(base)) diffs.set(base, changes(run, base));
    plan[key] = { base, previous, changed: diffs.get(base).has(key), bump: "patch" };
  }
  await applyLabels(api, run, plan);
  for (const key of Object.keys(prefixes)) {
    const item = plan[key];
    if (!item.changed) continue;
    const path = key === "server" ? "package.json" : key + "/package.json";
    const { version } = JSON.parse(run("show", "HEAD:" + path));
    item.version = nextVersion(item.previous, item.bump, version);
  }
  return plan;
}

// GitHub Pages needs a public repository on the free plan, so only the website checks visibility.
export function enabledChannels(env) {
  return {
    server: env.SERVER_RELEASES === "enabled",
    desktop: env.DESKTOP_RELEASES === "enabled",
    mobile: env.MOBILE_RELEASES === "enabled",
    website: env.VISIBILITY === "public" && env.WEBSITE_PUBLISH === "enabled",
  };
}

export function workflowPlan(plan, env) {
  const push = env.GITHUB_EVENT_NAME === "push";
  assert.equal(env.GITHUB_REPOSITORY, repo);
  if (push) assert.equal(env.GITHUB_REF, "refs/heads/main");
  const enabled = enabledChannels(env);
  const lines = ["### " + (push ? "Automatic releases" : "Preview only") + " at " + env.GITHUB_SHA,
    "", "| Component | Since | Candidate | Publishing |", "| --- | --- | --- | --- |"];
  const outputs = [];
  for (const [key, item] of Object.entries(plan)) {
    const release = push && enabled[key] && item.changed;
    lines.push(`| ${key} | ${item.base?.slice(0, 10) ?? "First release"} | ${item.changed ? item.version || "Pages" : "Unchanged"} | ${!enabled[key] ? "Disabled" : release ? "After checks" : "No"} |`);
    if (release) outputs.push(key + "=" + (item.version || "true"));
  }
  if (push && enabled.server && plan.server.changed) outputs.push("bump=" + plan.server.bump);
  return { outputs, summary: lines.join("\n") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  assert.equal(git("rev-parse", "HEAD"), env.GITHUB_SHA);
  const { outputs, summary } = workflowPlan(await planReleases(), env);
  appendFileSync(env.GITHUB_OUTPUT, outputs.join("\n") + "\n");
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary + "\n");
}
