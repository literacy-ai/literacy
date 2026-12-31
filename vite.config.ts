import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { Features } from "lightningcss";
import { thirdPartyLicenses } from "./web/thirdPartyLicenses";

// Keep compressed bytes on disk. Only files in this build's index are public,
// even if an operator copies dist over another release's files.
const staticFiles: Plugin = {
  name: "literacy-static-files",
  apply: "build",
  writeBundle({ dir }, bundle) {
    if (!dir) return;
    const files: Record<string, boolean> = Object.create(null);
    const names = new Set(Object.keys(bundle));
    const { publicDir, build } = this.environment.config;
    if (build.copyPublicDir && publicDir && fs.existsSync(publicDir)) {
      for (const entry of fs.readdirSync(publicDir, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) names.add(path.relative(publicDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
      }
    }
    // Fingerprint the public web output, including lazy chunks. Identical
    // builds on different servers must agree. Never embed checkout metadata.
    const hash = createHash("sha256");
    for (const name of [...names].sort()) {
      const data = fs.readFileSync(path.join(dir, name));
      hash.update(name + "\0" + data.length + "\0").update(data);
    }
    const version = hash.digest("hex").slice(0, 16);
    const index = path.join(dir, "index.html");
    const html = fs.readFileSync(index, "utf8");
    fs.writeFileSync(index, html.replace("</head>", `<meta name="literacy-version" content="${version}" />\n  </head>`));
    fs.writeFileSync(path.join(dir, "version.json"), JSON.stringify({ version }));
    names.add("version.json");
    for (const name of names) {
      const file = path.join(dir, name);
      if (name.startsWith(".") || /\.(br|gz)$/.test(name)) continue;
      const compress = /\.(js|mjs|css|html|svg|json|map|txt|wasm)$/i.test(name) && fs.statSync(file).size > 1024;
      files[name] = compress;
      if (!compress) continue;
      const raw = fs.readFileSync(file);
      const params = { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length };
      fs.writeFileSync(file + ".br", zlib.brotliCompressSync(raw, { params }));
      fs.writeFileSync(file + ".gz", zlib.gzipSync(raw, { level: 9 }));
    }
    fs.writeFileSync(path.join(dir, ".static.json"), JSON.stringify(files));
  },
};

const target = `http://localhost:${loadEnv("development", process.cwd(), "PORT").PORT || 18370}`;
export default defineConfig({
  root: "web",
  plugins: [react(), thirdPartyLicenses, staticFiles],
  // Rewriting :dir(rtl) to :lang(he, ...) loses per-block dir="auto" in an English UI.
  css: { lightningcss: { exclude: Features.DirSelector } },
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      "/api": target,
      "/auth": target,
      "/uploads": target,
      "/mcp": target,
      "/oauth": target,
      "/.well-known": target,
      "/docs": target,
      "/collab": { target, ws: true },
      "/events": { target, ws: true },
    },
  },
});
