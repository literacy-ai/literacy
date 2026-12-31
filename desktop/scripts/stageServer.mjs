import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { cp, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readBuildInfo } from "../../shared/buildInfo.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

// Compile once during packaging. The local worker needs no runtime TypeScript loader.
export async function stageServer(dest) {
  const index = join(root, "dist/.static.json");
  const copy = (name, include = () => true) => cp(join(root, name), join(dest, name), {
    recursive: true, force: false, errorOnExist: true,
    filter(source) {
      if (basename(source).startsWith(".") && source !== index) return false;
      const stat = lstatSync(source);
      if (stat.isSymbolicLink()) throw new Error(`Unexpected symlink in desktop server: ${source}`);
      return include(source, stat);
    },
  });
  for (const file of ["package.json", "docs/agents.md"]) await copy(file);
  for (const dir of ["server", "shared"]) {
    await copy(dir, (source, stat) => stat.isDirectory() || /\.(mjs|sql)$/.test(source));
  }
  execFileSync(process.execPath, [
    join(root, "node_modules/typescript/bin/tsc"), "-p", join(import.meta.dirname, "tsconfig.server.json"), "--outDir", dest,
  ], { cwd: root, stdio: "inherit" });
  const { commit, version } = readBuildInfo();
  await writeFile(join(dest, "shared/build-info.txt"), `${commit ?? ""}\n${version ?? ""}\n`);

  // Copy only the files published by Vite, including its precompressed variants.
  await copy("dist/.static.json");
  for (const [name, compressed] of Object.entries(JSON.parse(readFileSync(index, "utf8")))) {
    if (name.split(/[\\/]/).some(part => part.startsWith("."))) throw new Error(`Invalid web asset: ${name}`);
    for (const suffix of compressed ? ["", ".br", ".gz"] : [""]) await copy(join("dist", name + suffix));
  }

  // Follow npm's installed layout, excluding the development loader and compiler.
  const { packages } = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  for (const [name, pkg] of Object.entries(packages)) {
    if (!name || pkg.dev || (pkg.optional && !existsSync(join(root, name)))) continue;
    if (/^node_modules\/(tsx|esbuild|@esbuild|fsevents)(\/|$)/.test(name)) continue;
    await copy(name, source => basename(source) !== "node_modules" && !/\.(map|[mc]?tsx?|tsbuildinfo)$/.test(source));
  }
}
