// Tabs still open from the previous release can request only its own hashed
// assets. Do not carry forward HTML, version markers or assets it carried itself.
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function retainAssets(current, previous) {
  const manifest = ".static.json", original = ".release-files.json";
  const read = file => JSON.parse(readFileSync(file, "utf8"));
  const index = join(current, manifest);
  const merged = read(index);
  const old = read(join(previous, existsSync(join(previous, original)) ? original : manifest));
  writeFileSync(join(current, original), JSON.stringify(merged));
  for (const [name, compressed] of Object.entries(old)) {
    if (Object.hasOwn(merged, name) || !/^assets\/[\w.-]+-[\w-]{8,}\.(js|css|woff2?|ttf|png|svg)$/.test(name)) continue;
    for (const suffix of compressed ? ["", ".gz", ".br"] : [""]) {
      const file = join(previous, name + suffix);
      if (!lstatSync(file).isFile()) throw Error("Invalid previous web asset");
      copyFileSync(file, join(current, name + suffix), constants.COPYFILE_EXCL);
    }
    merged[name] = compressed;
  }
  writeFileSync(index, JSON.stringify(merged));
}
