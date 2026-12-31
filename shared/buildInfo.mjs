// Only used at server startup and desktop packaging. An archive may have no
// Git executable or checkout. Never take a revision from the caller's directory.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export function parseBuildInfo(text) {
  const [sha, tag] = text.trim().split(/\r?\n/);
  const commit = /^[a-f0-9]{40}$/.test(sha) ? sha : null;
  // git describe can include the distance from the last release.
  const version = /^v?(\d+\.\d+\.\d+)(?:-\d+-g[a-f0-9]+)?$/.exec(tag ?? "")?.[1] ?? null;
  return { commit, version };
}

export function readBuildInfo() {
  const root = new URL("../", import.meta.url);
  let text = readFileSync(new URL("shared/build-info.txt", root), "utf8");
  if (text.startsWith("$Format:") && existsSync(new URL(".git", root))) {
    try {
      text = execFileSync("git", ["log", "-1", "--format=%H%n%(describe:tags,match=v[0-9]*)"], {
        cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
      });
    } catch {
      // Source builds can run without Git.
    }
  }
  return parseBuildInfo(text);
}
