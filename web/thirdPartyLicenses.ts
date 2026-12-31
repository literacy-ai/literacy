import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

const filename = "third-party-licenses.txt";

function notices() {
  const read = (pkg: string, file: string) =>
    fs.readFileSync(path.resolve(import.meta.dirname, "../node_modules", pkg, file), "utf8").trim();
  function version(pkg: string, license: string) {
    const meta = JSON.parse(read(pkg, "package.json"));
    if (meta.license !== license || !/^\d+\.\d+\.\d+$/.test(meta.version))
      throw new Error(`Review third-party notices for ${pkg} ${meta.version}`);
    return meta.version;
  }

  const packages = ["core", "react", "mantine", "code-block", "server-util"].map(name => "@blocknote/" + name);
  const mpl = read("@blocknote/core", "LICENSE");
  const versions = new Set<string>();
  const components = packages.map(pkg => {
    const v = version(pkg, "MPL-2.0");
    if (read(pkg, "LICENSE") !== mpl) throw new Error(`Review the new license for ${pkg}`);
    versions.add(v);
    return `${pkg} ${v}`;
  });

  return [
    "BlockNote",
    components.join("\n"),
    // Release tags correspond to the published packages. The npm gitHead
    // fields can refer to older commits or be missing entirely.
    "The BlockNote source code is available under the Mozilla Public License 2.0 at\n" +
      [...versions].map(v => `https://github.com/TypeCellOS/BlockNote/tree/v${v}/packages`).join("\n"),
    mpl,
    read("@blocknote/core", "NOTICE.txt"),
    "KaTeX " + version("katex", "MIT"),
    read("katex", "LICENSE"),
    "Mantine " + version("@mantine/core", "MIT"),
    read("@mantine/core", "LICENSE"),
    // BlockNote's published files include icons from react-icons 5.6.0 (MIT), which collects
    // these sets. Its toolbars show Remix icons; the others are credited as they may ship too.
    [
      "Icons included by BlockNote, through react-icons (MIT, https://github.com/react-icons/react-icons):",
      "- Remix Icon 4.2.0, Apache License 2.0, https://github.com/Remix-Design/RemixIcon",
      "- Material Design icons, Apache License 2.0, https://github.com/google/material-design-icons",
      "- Font Awesome Free 5 icons by Fonticons, Inc., CC BY 4.0, https://fontawesome.com/license/free",
      "- Ant Design Icons, MIT, https://github.com/ant-design/ant-design-icons",
      "- Tabler Icons, MIT, https://github.com/tabler/tabler-icons",
      "- GitHub Octicons, MIT, https://github.com/primer/octicons",
      "- Lucide, ISC, https://github.com/lucide-icons/lucide",
      "Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0",
      "CC BY 4.0: https://creativecommons.org/licenses/by/4.0/",
    ].join("\n"),
    "Noto Sans and Noto Sans Hebrew (Google), SIL Open Font License 1.1: see /Noto-LICENSE.txt",
  ].join("\n\n") + "\n";
}

// Serve the same notices in development and in the compressed static build.
// Only read published package files locally, without a registry request.
export const thirdPartyLicenses: Plugin = {
  name: "literacy-third-party-licenses",
  configureServer(server) {
    const text = notices();
    server.middlewares.use("/" + filename, (_req, res) => {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(text);
    });
  },
  generateBundle() {
    this.emitFile({ type: "asset", fileName: filename, source: notices() });
  },
};
