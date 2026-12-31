// Import a Notion export (.zip of "Markdown & CSV" or "HTML"), plain Markdown (.md or .zip),
// a single HTML page, or a CSV file.
//
// Pipeline:
//  1. The upload is streamed to a temp file (never held in memory). Zips are read straight from
//     disk with a small central-directory reader; inner "Part-N.zip" files are extracted to temp
//     files and read the same way. Only text files (.md, .csv, .html) are loaded into memory;
//     attachments are streamed into storage once per archive path.
//  2. Build a node tree: pages (.md / .html), databases (.csv or an HTML collection table, + rows),
//     folder pages.
//  3. Finalize databases: choose property types (from HTML type icons, else inferred from values),
//     resolve relations to imported rows and people to workspace users.
//  4. Convert content in memory: rewrite links / images / sub-page links, build each page's
//     Yjs state. Unlinked attachments become file blocks in their source folder.
//  5. One transaction saves everything with a few bulk statements (pages, databases, content,
//     access, uploads, links, search): the import is saved whole or not at all. When it fails,
//     the copied attachments are removed again.
//
// What each Notion format carries (see the report in tests/e2e/import.spec.ts):
//  - Markdown & CSV: titles, bodies, CSV values (numbers raw, people as names, relations as
//    "Title (path.md)"). No page icons, covers, colors or property types.
//  - HTML: page icons and covers, structured properties, formatting and callouts. A workspace
//    export may replace the database tables with CSV links and omit relation columns entirely.
import { originalFilename, StorageError, storeUpload, removeUpload, type StoredFile } from "../storage.ts";
import { canCreateWorkspace } from "../accessPolicy.ts";
import { ArchiveError, limits } from "./workspaceArchive.ts";
import { restoreWorkspace } from "./restoreWorkspace.ts";
import { Router, type Request, type Response, type NextFunction } from "express";
import { lowSpace, receiveUpload, stageUpload, uploadSpaceMessage } from "../uploadSpace.ts";
import multer from "multer";
import Papa from "papaparse";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { getDocument } from "@blocknote/server-util/dom";
import { DocumentLimitError } from "../docLimits.ts";
import { DEFAULT_WORKSPACE, isMember, json, listUsers, lock, newId, q, tx, UPLOAD_DIR } from "../db.ts";
import { cleanText, setQueryTimeout } from "../pg.ts";
import { SEARCH_BODY_MAX, blocksToLinks, blocksToTextLoaded, checkedState, editor, markdownToBlocks, prefetchNames, type AnyBlock } from "../content.ts";
import { DOC_FRAGMENT } from "../../shared/schema.ts";
import { defaultSchema, defaultView } from "./databases.ts";
import { emit } from "../events.ts";
import {
  TITLE_PROP_ID,
  type PropertyDef,
  type PropValue,
  type SelectColor,
  type SelectOption,
  type User,
} from "../../shared/types.ts";
import { defaultStatusOptions, statusGroupOf, withStatusGroups } from "../../shared/dbModel.ts";

export const importRouter = Router();

// One process serves all workspaces. Bound uploads on disk separately from the
// ZIP contents and from the text retained during conversion.
const MiB = 1024 * 1024;
export const MAX_UPLOAD = 1024 * MiB;
const MAX_EXPANDED = 2 * MAX_UPLOAD;
const MAX_ENTRIES = 20_000;
const MAX_PARTS = 64;
const MAX_DIRECTORY_BYTES = 16 * MiB;
const MAX_TEXT_FILE = 8 * MiB;
const MAX_TEXT_TOTAL = 64 * MiB;
const MAX_ROWS = 50_000;
const MAX_CONCURRENT = 2;
let activeImports = 0;
const upload = multer({
  dest: os.tmpdir(),
  defParamCharset: "utf8",
  limits: { fileSize: MAX_UPLOAD, files: 1, fields: 1, fieldSize: 32, fieldNestingDepth: 0 },
}).single("file");

class ImportLimitError extends Error {
  constructor(reason: string) {
    super(`${reason} Split the export into smaller imports and try again.`);
  }
}

export type ImportResult = {
  rootId: string;
  pages: number;
  databases: number;
  rows: number;
  attachments: number;
  warnings: string[];
};

importRouter.post(
  "/import",
  // Imports add top-level pages: members only (checked before anything is uploaded).
  async (req: Request, res: Response, next: NextFunction) =>
    (await isMember(req.user!.id, req.workspaceId!)) ? next() : res.status(403).json({ error: "Guests can't import pages." }),
  async (req, res) => {
    if (req.destroyed && !req.complete) return;
    if (activeImports >= MAX_CONCURRENT) {
      return res.status(429).set("Retry-After", "30").json({ error: "Other imports are in progress. Try again in 30 seconds." });
    }
    // Reserve before Multer opens a temp file. A browser disconnect after
    // upload does not cancel conversion, so hold the slot until work finishes.
    activeImports++;
    try {
      await receiveUpload(req, res, upload, os.tmpdir(), MAX_UPLOAD);
      const file = req.file;
      if (!file) return res.status(400).json({ error: "No file uploaded" });
      if (/\.literacy$/i.test(file.originalname)) {
        const user = req.user!;
        if (req.authVia !== "session" || !canCreateWorkspace(user.email))
          return res.status(403).json({ error: "You can't create a workspace on this server." });
        try {
          const zip = await Zip.open(file.path, { entries: 0, directoryBytes: 0, expandedBytes: 0, maxEntries: limits.entries });
          try {
            return res.json(await restoreWorkspace(zip, user.id, req.workspaceId!));
          } finally {
            await zip.close();
          }
        } catch (error) {
          if (error instanceof ImportLimitError || error instanceof DocumentLimitError || lowSpace(error)) throw error;
          if (error instanceof StorageError) return res.status(503).json({ error: "Could not store attachments. Please try again." });
          return res.status(400).json({ error: error instanceof ArchiveError ? error.message : "Invalid or incomplete Literacy workspace." });
        }
      }
      const isPrivate = req.body?.isPrivate === "true";
      // Into the workspace the browser shows (named explicitly: the upload ran outside the request's scope).
      const result = await runImport(file.path, file.originalname, req.user!.id, isPrivate, req.workspaceId!);
      res.json(result);
    } catch (e: any) {
      if (req.destroyed && !req.complete) return;
      if (lowSpace(e)) return res.status(507).json({ error: uploadSpaceMessage });
      if (e instanceof multer.MulterError && e.code === "LIMIT_FILE_SIZE")
        return res.status(413).json({ error: "File is too large (max 1 GiB)." });
      if (e instanceof ImportLimitError || e instanceof DocumentLimitError) return res.status(413).json({ error: e.message });
      console.error("import failed", e);
      res.status(400).json({ error: e?.message ?? "Import failed" });
    } finally {
      activeImports--;
      if (req.file?.path) await fs.promises.rm(req.file.path, { force: true }).catch(() => {});
    }
  },
);

// ---------------------------------------------------------------- zip (read from disk)

type ZipItem = { crc: number; name: string; method: number; flags: number; compSize: number; size: number; offset: number };

const inflateRaw = promisify(zlib.inflateRaw);
const UTF8 = new TextDecoder("utf-8", { fatal: true });

async function readAt(fh: fs.promises.FileHandle, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  let off = 0;
  while (off < len) {
    const { bytesRead } = await fh.read(buf, off, len - off, pos + off);
    if (bytesRead === 0) throw new Error("unexpected end of file");
    off += bytesRead;
  }
  return buf;
}

function zipName(raw: Buffer, flags: number): string {
  if (flags & 0x800) return raw.toString("utf8");
  try {
    return UTF8.decode(raw); // most zip tools write UTF-8 without setting the flag
  } catch {
    return raw.toString("latin1");
  }
}

type ZipBudget = Pick<Job, "entries" | "expandedBytes" | "directoryBytes"> & { maxEntries?: number };

/** Reads the central directory (including ZIP64) and gives random access to entries. */
export class Zip {
  private constructor(
    readonly file: string,
    private fh: fs.promises.FileHandle,
    readonly items: ZipItem[],
  ) {}

  static async open(file: string, job: ZipBudget): Promise<Zip> {
    const fh = await fs.promises.open(file, "r");
    try {
      return new Zip(file, fh, await Zip.directory(fh, job));
    } catch (e) {
      await fh.close();
      throw e;
    }
  }

  private static async directory(fh: fs.promises.FileHandle, job: ZipBudget): Promise<ZipItem[]> {
    const { size } = await fh.stat();
    if (size < 22) throw new Error("not a zip file");
    const tailLen = Math.min(size, 22 + 0xffff);
    const tailPos = size - tailLen;
    const tail = await readAt(fh, tailPos, tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        e = i;
        break;
      }
    }
    if (e < 0) throw new Error("not a zip file");
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOffset = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locPos = tailPos + e - 20;
      if (locPos >= 0) {
        const loc = await readAt(fh, locPos, 20);
        if (loc.readUInt32LE(0) === 0x07064b50) {
          const z = await readAt(fh, Number(loc.readBigUInt64LE(8)), 56);
          if (z.readUInt32LE(0) === 0x06064b50) {
            count = Number(z.readBigUInt64LE(32));
            cdSize = Number(z.readBigUInt64LE(40));
            cdOffset = Number(z.readBigUInt64LE(48));
          }
        }
      }
    }
    // Count every part against the same limits, including the ZIPs extracted
    // to disk. Bound the directory itself before allocating from its header.
    job.directoryBytes += cdSize;
    if (job.directoryBytes > MAX_DIRECTORY_BYTES) throw new ImportLimitError("ZIP directories exceed 16 MiB.");
    const limit = job.maxEntries ?? MAX_ENTRIES;
    if (job.entries + count > limit) throw new ImportLimitError(`ZIP files can contain at most ${limit.toLocaleString("en-US")} entries.`);
    if (cdOffset + cdSize > size) throw new Error("the zip file is incomplete (was the download cut short?)");
    const cd = await readAt(fh, cdOffset, cdSize);
    const items: ZipItem[] = [];
    let p = 0;
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
      if (++job.entries > limit) throw new ImportLimitError(`ZIP files can contain at most ${limit.toLocaleString("en-US")} entries.`);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      let compSize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let offset = cd.readUInt32LE(p + 42);
      let name = zipName(cd.subarray(p + 46, p + 46 + nameLen), flags);
      const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      for (let x = 0; x + 4 <= extra.length; ) {
        const id = extra.readUInt16LE(x);
        const len = extra.readUInt16LE(x + 2);
        const data = extra.subarray(x + 4, x + 4 + len);
        if (id === 0x0001) {
          let q = 0;
          const next = () => {
            const v = q + 8 <= data.length ? Number(data.readBigUInt64LE(q)) : 0;
            q += 8;
            return v;
          };
          if (usize === 0xffffffff) usize = next();
          if (compSize === 0xffffffff) compSize = next();
          if (offset === 0xffffffff) offset = next();
        } else if (id === 0x7075 && len > 5 && !(flags & 0x800)) {
          name = data.subarray(5).toString("utf8"); // Info-ZIP Unicode path
        }
        x += 4 + len;
      }
      job.expandedBytes += usize;
      if (job.expandedBytes > MAX_EXPANDED) throw new ImportLimitError("Expanded ZIP contents exceed 2 GiB.");
      items.push({ crc: cd.readUInt32LE(p + 16), name, method, flags, compSize, size: usize, offset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (items.length !== count || p > cd.length) throw new Error("incomplete ZIP directory");
    return items;
  }

  close() {
    return this.fh.close().catch(() => {});
  }

  private check(it: ZipItem) {
    if (it.flags & 1) throw new Error(`${it.name} is encrypted`);
    if (it.method !== 0 && it.method !== 8) throw new Error(`${it.name} uses an unsupported compression method (${it.method})`);
  }

  private async dataStart(it: ZipItem) {
    const h = await readAt(this.fh, it.offset, 30);
    if (h.readUInt32LE(0) !== 0x04034b50) throw new Error(`${it.name}: bad zip entry`);
    return it.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
  }

  private verify(it: ZipItem, size: number, crc: number) {
    if (size !== it.size || crc !== it.crc) throw new Error(`${it.name}: ZIP size or checksum mismatch`);
  }

  async read(it: ZipItem): Promise<Buffer> {
    this.check(it);
    // Text size was budgeted from the directory. Do not trust either size
    // when allocating the input buffer or inflating a mislabelled entry.
    if (it.compSize > 2 * MAX_TEXT_FILE) throw new ImportLimitError("Compressed text file exceeds 16 MiB.");
    const raw = await readAt(this.fh, await this.dataStart(it), it.compSize);
    let data: Buffer = raw;
    if (it.method === 8) {
      try {
        data = await inflateRaw(raw, { maxOutputLength: Math.max(1, it.size) });
      } catch (e: any) {
        if (e.code === "ERR_BUFFER_TOO_LARGE") throw new ImportLimitError("ZIP entry exceeds its declared size.");
        throw e;
      }
    }
    if (data.length > it.size) throw new ImportLimitError("ZIP entry exceeds its declared size.");
    this.verify(it, data.length, zlib.crc32(data));
    return data;
  }

  /** Stream an entry to a file without holding it in memory. */
  async copyTo(it: ZipItem, dest: string) {
    this.check(it);
    if (!it.compSize) {
      this.verify(it, 0, 0);
      return fs.promises.writeFile(dest, "");
    }
    const start = await this.dataStart(it);
    const src = fs.createReadStream(this.file, { start, end: start + it.compSize - 1 });
    let size = 0, crc = 0;
    async function* checked(source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > it.size) throw new ImportLimitError("ZIP entry exceeds its declared size.");
        crc = zlib.crc32(chunk, crc);
        yield chunk;
      }
    }
    if (it.method === 8) await pipeline(src, zlib.createInflateRaw(), checked, fs.createWriteStream(dest));
    else await pipeline(src, checked, fs.createWriteStream(dest));
    this.verify(it, size, crc);
  }
}

// ---------------------------------------------------------------- files

type Entry = { size: number; originalName: string | null; read(): Promise<Buffer>; copyTo(dest: string): Promise<void> };
type FileMap = Map<string, Entry>;
type Job = {
  tmpDir: string; zips: Zip[]; parts: number; directories: Set<string>;
  entries: number; expandedBytes: number; directoryBytes: number;
};

const HEX_RE = /(?:\s+|^)([0-9a-f]{32})$/i;
const HEX_ANY = /([0-9a-f]{32})(?![0-9a-f])/i;
const UUID_ANY = /([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})/i;
const TEXT_EXT = new Set([".md", ".markdown", ".csv", ".html", ".htm"]);
/** Imports of at least this many pages and rows refresh the database statistics afterwards. */
const ANALYZE_AFTER = 500;
const PAGE_EXT = new Set([".md", ".markdown", ".html", ".htm"]);

function normPath(p: string) {
  return p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^(?:\.\/)+/, "").normalize("NFC");
}

function isJunk(p: string) {
  return p.split("/").some(part => part === "__MACOSX" || part.startsWith("."));
}

/** Parts of one export ("Export-<id>-Part-2/…") merge into one folder. */
function mergePartName(p: string) {
  return p.replace(/^(Export-[0-9a-f-]+)-Part-\d+(?=\/)/i, "$1");
}

function diskEntry(file: string, size: number, fileName: string): Entry {
  return {
    size,
    originalName: originalFilename(fileName),
    read: () => fs.promises.readFile(file),
    copyTo: (dest) => fs.promises.copyFile(file, dest),
  };
}

async function collectZip(job: Job, zipFile: string, files: FileMap, warnings: string[], depth = 0) {
  const zip = await Zip.open(zipFile, job);
  job.zips.push(zip);
  // A renamed native file must never be unpacked as ordinary shared pages.
  const root = zip.items.find(it => it.name === "workspace.json");
  if (root && root.size <= limits.manifest) {
    let info;
    try { info = JSON.parse((await zip.read(root)).toString("utf8")); } catch { /* Other ZIP exports can have arbitrary metadata. */ }
    if (info?.format === "literacy") throw new Error("Use the .literacy extension to import this workspace.");
  }
  const items = zip.items.filter(it => {
    const name = normPath(it.name);
    if (!name || isJunk(name)) return false;
    if (!name.endsWith("/")) return true;
    job.directories.add(mergePartName(name));
    return false;
  });
  // Notion wraps big exports in an outer zip that only contains inner zip parts.
  const exportParts = items.length > 0 && items.every(it => /-Part-\d+\.zip$/i.test(it.name));
  for (const it of items) {
    const name = normPath(it.name);
    if (exportParts && depth < 2) {
      if (job.parts >= MAX_PARTS) throw new ImportLimitError("A ZIP can contain at most 64 export parts.");
      const tmp = path.join(job.tmpDir, `part-${job.parts++}.zip`);
      try {
        await stageUpload(tmp, it.size, () => zip.copyTo(it, tmp));
        await collectZip(job, tmp, files, warnings, depth + 1);
      } catch (e: any) {
        if (e instanceof ImportLimitError || lowSpace(e)) throw e;
        warnings.push(`Could not open ${name}: ${e?.message ?? e}`);
      }
      continue;
    }
    const key = mergePartName(name);
    if (files.has(key)) warnings.push(`Duplicate archive path skipped: ${key}`);
    else files.set(key, { size: it.size, originalName: originalFilename(it.name), read: () => zip.read(it), copyTo: (d) => zip.copyTo(it, d) });
  }
}

function ext(p: string) {
  return path.posix.extname(p).toLowerCase();
}

function stem(p: string) {
  return p.slice(0, -ext(p).length);
}

function stripBom(s: string) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** "My Page 0123…cdef" -> { title: "My Page", hex: "0123…cdef" } */
function splitName(name: string): { title: string; hex: string | null } {
  const m = HEX_RE.exec(name.trim());
  if (!m) return { title: name.trim(), hex: null };
  return { title: name.trim().slice(0, m.index).trim(), hex: m[1].toLowerCase() };
}

/** The last Notion id in a path or URL (the file's own id, not a parent folder's). */
function hexFrom(s: string): string | null {
  const uuids = [...s.matchAll(new RegExp(UUID_ANY.source, "gi"))];
  if (uuids.length) return uuids.at(-1)!.slice(1).join("").toLowerCase();
  const hexes = [...s.matchAll(new RegExp(HEX_ANY.source, "gi"))];
  return hexes.length ? hexes.at(-1)![1].toLowerCase() : null;
}

function safeDecode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------------------------------------------------------------- tree

type IconRef = { emoji: string } | { href: string; from: string };

/** One database cell. CSV and Markdown give only text; HTML adds structure. */
type Cell = {
  text: string;
  /** File the cell came from (relative links resolve from here). */
  base?: string;
  links?: { href: string; title: string }[];
  options?: { name: string; color: SelectColor | null }[];
  status?: boolean;
  people?: string[];
  checked?: boolean;
};

type Column = { name: string; notionType: string | null };

type TNode = {
  kind: "page" | "database" | "folder";
  id: string;
  title: string;
  hex: string | null;
  dir?: string;
  /** .md / .html / .csv path in the archive */
  file?: string;
  /** Markdown body (title and row property lines removed) */
  body?: string;
  /** Pre-converted blocks (HTML pages) */
  blocks?: AnyBlock[];
  /** hrefs in body order (HTML pages), used to order children */
  links?: string[];
  icon?: IconRef | null;
  cover?: { href: string; from: string } | null;
  children: TNode[];
  /** Database rows */
  rows: TNode[];
  isRow?: boolean;
  /** For rows: their database */
  db?: TNode;
  /** Row cells by column name, and Notion property types seen on the row page (HTML) */
  cells?: Record<string, Cell>;
  cellTypes?: Record<string, string>;
  props?: Record<string, PropValue>;
  /** Exported file properties are viewable on the row even without a native file column. */
  propertyFiles?: Set<string>;
  /** Database columns and final schema */
  columns?: Column[];
  /** A view CSV without "_all" partner or row folder: maybe a linked view of a database elsewhere. */
  viewOnly?: boolean;
  /** A separate collection in another page points at this database. */
  linked?: boolean;
  sorts?: { name: string; dir: "asc" | "desc" }[];
  properties?: PropertyDef[];
  parent?: TNode;
};

type Ctx = {
  files: FileMap;
  texts: Map<string, string>;
  dirs: Map<string, { files: string[]; dirs: Set<string> }>;
  /** Actual sibling directories, indexed in both directions. Never rename archive paths. */
  childDirs: Map<string, string>;
  dirOwners: Map<string, string>;
  linkedViews: { from: string; href: string }[];
  /** An inline HTML table may be the only source of types for its companion CSV. */
  inlineTables: Map<string, { from: string; columns: Column[]; rows: HtmlRow[] }>;
  childLinks: WeakSet<AnyBlock>;
  notion: boolean;
  warnings: string[];
  rows: number;
  byPath: Map<string, TNode>;
  byHex: Map<string, TNode>;
  uploads: Map<string, StoredFile & { pages: Set<string>; originalName: string | null }>;
  attachments: number;
  /** Files and folders already used by a database (HTML rows), or to ignore. */
  claimed: Set<string>;
  /** People of the workspace imported into (person properties match them by name or email). */
  users: User[];
  /** The workspace imported into. */
  workspaceId: string;
  userId: string;
};

function makeNode(kind: TNode["kind"], title: string, hex: string | null): TNode {
  return { kind, id: newId(), title, hex, children: [], rows: [] };
}

function indexDirs(paths: string[]) {
  const dirs = new Map<string, { files: string[]; dirs: Set<string> }>();
  const get = (d: string) => {
    let e = dirs.get(d);
    if (!e) {
      if (dirs.size > MAX_ENTRIES) throw new ImportLimitError("Too many folders in the ZIP.");
      dirs.set(d, (e = { files: [], dirs: new Set() }));
    }
    return e;
  };
  get("");
  for (const p of paths) {
    const parts = p.split("/");
    if (parts.length > 129) throw new ImportLimitError("ZIP folders can be at most 128 levels deep.");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const next = cur ? `${cur}/${parts[i]}` : parts[i];
      get(cur).dirs.add(next);
      cur = next;
    }
    const entry = get(cur);
    if (!p.endsWith("/")) entry.files.push(p);
  }
  return dirs;
}

// Notion writes "Page <id>.html" beside either "Page <id>/" or "Page/". Several files
// (HTML, CSV, _all.csv) can describe the same page. Never assign an ambiguous folder by order.
function indexChildDirs(ctx: Ctx) {
  for (const [dir, entry] of ctx.dirs) {
    if (!entry.dirs.size) continue;
    const candidates = new Map<string, Set<string>>();
    for (const file of entry.files) {
      if (!TEXT_EXT.has(ext(file))) continue;
      const base = ext(file) === ".csv" ? stem(file).replace(/_all$/i, "") : stem(file);
      if (entry.dirs.has(base)) {
        ctx.childDirs.set(base, base);
        ctx.dirOwners.set(base, base);
        continue;
      }
      const { title, hex } = splitName(path.posix.basename(base));
      if (!hex || !title) continue;
      const bare = path.posix.join(dir, title);
      if (!entry.dirs.has(bare)) continue;
      const matches = candidates.get(bare) ?? new Set<string>();
      matches.add(base);
      candidates.set(bare, matches);
    }
    for (const [bare, matches] of candidates) {
      if (ctx.dirOwners.has(bare)) continue;
      if (matches.size !== 1) {
        ctx.warnings.push(`Several pages match the folder "${bare}". Its contents were kept separately.`);
        continue;
      }
      const [owner] = matches;
      ctx.childDirs.set(owner, bare);
      ctx.dirOwners.set(bare, owner);
    }
  }
}

/** Title from a leading "# H1" (removed from the body) or front matter, else the fallback. */
function parseMarkdown(raw: string, fallback: string): { title: string; body: string } {
  let text = stripBom(raw).replace(/\r\n?/g, "\n");
  let title = fallback;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (fm) {
    const t = /^title:\s*["']?(.+?)["']?\s*$/m.exec(fm[1]);
    if (t) title = t[1];
    text = text.slice(fm[0].length);
  }
  const h1 = /^\s*#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\n|$)/.exec(text);
  if (h1) {
    title = h1[1].trim();
    text = text.slice(h1[0].length);
  }
  return { title, body: text.replace(/^\n+/, "") };
}

/** Remove the leading "Key: Value" lines Notion writes for row properties. */
function stripRowProps(body: string, headers: Set<string>): { body: string; values: Record<string, string> } {
  const lines = body.split("\n");
  const values: Record<string, string> = {};
  let i = 0;
  while (i < lines.length) {
    const m = /^([^:\n]{1,100}):[ \t]?(.*)$/.exec(lines[i]);
    if (!m || !headers.has(m[1].trim())) break;
    values[m[1].trim()] = m[2].trim();
    i++;
  }
  if (i === 0) return { body, values };
  return { body: lines.slice(i).join("\n").replace(/^\n+/, ""), values };
}

/** Child pages in the folder next to a page file ("Page <hex>.md" + "Page <hex>/"). */
function attachChildDir(ctx: Ctx, node: TNode, file: string) {
  const d = ctx.childDirs.get(stem(file));
  if (!d || ctx.claimed.has(d)) return;
  ctx.claimed.add(d);
  node.dir = d;
  node.children = [...node.children, ...buildDir(ctx, d)];
}

/** Notion can append filter and sort metadata after the CSV link. Keep only
 * explicit sort directions. Guessing filters could hide imported records. */
function readCsvPage(ctx: Ctx, node: TNode, doc: Document, html: string, base: string, file: string) {
  const body = doc.querySelector(".page-body") ?? doc.body;
  const anchor = body?.querySelector("a[href]");
  if (!anchor) return false;
  const target = resolvePath(html, anchor.getAttribute("href")!);
  if (target !== base && target !== file) return false;
  const metadata = Array.from(body.children).find(e =>
    /^Metadata:\s*Filters & Sorts$/i.test(textOf(e.querySelector("b"))) && e.querySelector("table"));
  if (metadata) metadata.remove();
  if (textOf(body) !== textOf(anchor) || body.querySelector("img, video, audio, figure, table")) return false;
  readHeader(node, doc, html);
  if (metadata) {
    let skipped = 0;
    for (const row of Array.from(metadata.querySelectorAll("tr"))) {
      const [name, type, condition] = Array.from(row.querySelectorAll("td"), e => textOf(e));
      if (!name) continue;
      if (type === "Sort" && (condition === "Ascending" || condition === "Descending")) {
        (node.sorts ??= []).push({ name, dir: condition === "Ascending" ? "asc" : "desc" });
      } else skipped++;
    }
    if (skipped) ctx.warnings.push(`${node.title}: some filters or sorts could not be restored. Check which rows are visible.`);
  }
  return true;
}

function buildDir(ctx: Ctx, dir: string): TNode[] {
  const entry = ctx.dirs.get(dir);
  if (!entry) return [];
  const nodes: TNode[] = [];

  // Databases: "X.csv" and "X_all.csv" are the same database; prefer _all (it has every property).
  const csvByBase = new Map<string, string>();
  for (const f of entry.files.filter((f) => ext(f) === ".csv" && !ctx.claimed.has(f))) {
    const base = f.replace(/_all\.csv$/i, ".csv");
    if (!csvByBase.has(base) || /_all\.csv$/i.test(f)) csvByBase.set(base, f);
  }
  for (const [base, file] of csvByBase) {
    const st = base.slice(0, -4);
    const html = [st + ".html", st + ".htm"].find(p => ctx.texts.has(p));
    const doc = html ? parseHtml(ctx.texts.get(html)!) : null;
    // A workspace export links to _all.csv. All its pages also have the words
    // "collection-content" in their stylesheet. Only a real table carries typed cells.
    const inline = ctx.inlineTables.get(base);
    const hasTable = !!inline || (!!doc && !!databaseTable(doc));
    const node = html && doc && hasTable ? buildHtmlPage(ctx, html, doc) : buildCsvDatabase(ctx, file, st);
    if (inline && !html) {
      node.columns = inline.columns;
      node.rows = buildHtmlRows(ctx, node, inline.rows, inline.from);
    }
    const stub = !hasTable && doc && html && readCsvPage(ctx, node, doc, html, base, file);
    if (!ctx.texts.get(file)?.trim()) ctx.warnings.push(`${node.title}: the CSV was empty or unreadable.`);
    const aliases = [base, file, `${st}_all.csv`];
    if (node.hex && !ctx.texts.has(`${st}.md`)) aliases.push(`${st}.md`);
    if (html && (hasTable || stub)) aliases.push(html);
    for (const p of aliases) {
      ctx.byPath.set(p, node);
      ctx.claimed.add(p);
    }
    // An unrelated note with the same filename keeps its own children.
    const separatePage = (html && !hasTable && !stub) || ctx.texts.has(st + ".md") || ctx.texts.has(st + ".markdown");
    const sibling = separatePage ? undefined : ctx.childDirs.get(st);
    const d = sibling && !ctx.claimed.has(sibling) ? sibling : null;
    if (d) {
      node.dir = d;
      ctx.claimed.add(d);
    }
    if (hasTable) {
      if (d) node.rows.push(...buildLooseRows(ctx, node, d));
      supplementHtmlTable(ctx, node, file);
    } else node.rows = buildCsvRows(ctx, node, d);
    node.viewOnly = !!node.hex && !html && file === base && !d;
    if (d) node.children = buildLeftovers(ctx, d);
    nodes.push(node);
  }

  for (const f of entry.files.filter((f) => PAGE_EXT.has(ext(f)))) {
    if (ctx.claimed.has(f)) continue;
    ctx.claimed.add(f);
    const node = ext(f) === ".md" || ext(f) === ".markdown" ? buildMdPage(ctx, f) : buildHtmlPage(ctx, f);
    if (node.kind === "database") {
      const d = ctx.childDirs.get(stem(f));
      if (d && !ctx.claimed.has(d)) {
        ctx.claimed.add(d);
        node.dir = d;
        node.rows.push(...buildLooseRows(ctx, node, d));
        node.children = buildLeftovers(ctx, d);
      }
    } else attachChildDir(ctx, node, f);
    nodes.push(node);
  }

  for (const d of entry.dirs) {
    if (ctx.claimed.has(d)) continue;
    ctx.claimed.add(d);
    const { title, hex } = splitName(path.posix.basename(d));
    // Notion puts a directory named only with a teamspace ID below its human name.
    // Never flatten folders holding loose media, which need somewhere to attach.
    if (hex && !title && ctx.notion && ctx.dirs.get(d)!.files.every(f => TEXT_EXT.has(ext(f)))) {
      nodes.push(...buildDir(ctx, d));
      continue;
    }
    const node = makeNode("folder", title || "Untitled", hex);
    if (hex) ctx.byHex.set(hex, node);
    node.dir = d;
    node.children = buildDir(ctx, d);
    nodes.push(node);
  }
  return nodes;
}

function register(ctx: Ctx, node: TNode, file: string) {
  node.file = file;
  ctx.byPath.set(file, node);
  if (node.hex && !ctx.byHex.has(node.hex)) ctx.byHex.set(node.hex, node);
}

function buildMdPage(ctx: Ctx, file: string): TNode {
  const { title: nameTitle, hex } = splitName(path.posix.basename(stem(file)));
  const { title, body } = parseMarkdown(ctx.texts.get(file) ?? "", nameTitle);
  const node = makeNode("page", title || nameTitle || "Untitled", hex);
  node.body = body;
  register(ctx, node, file);
  return node;
}

type Table = { headers: string[]; rows: string[][] };

function parseCsv(ctx: Ctx, file: string): Table {
  const text = stripBom(ctx.texts.get(file) ?? "");
  const data: string[][] = [];
  const errors: { message?: string }[] = [];
  let aborted = false;
  Papa.parse<string[]>(text, {
    skipEmptyLines: "greedy",
    step: (row, parser) => {
      data.push(row.data);
      if (row.errors.length) errors.push(...row.errors);
      if (data.length > MAX_ROWS + 1) {
        aborted = true;
        parser.abort();
      }
    },
  });
  if (aborted) throw new ImportLimitError(`Each table can have at most ${MAX_ROWS.toLocaleString("en-US")} rows.`);
  if (errors.length) ctx.warnings.push(`${file}: ${errors.length} CSV parse issue(s) (${errors[0].message})`);
  const [headers = [], ...rows] = data;
  return { headers: headers.map((h) => h.trim()), rows: rows.filter((row) => row.some((c) => c.trim() !== "")) };
}

function uniqueNames(names: string[]) {
  const seen = new Map<string, number>();
  return names.map((h, i) => {
    const name = h || (i === 0 ? "Name" : `Column ${i + 1}`);
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    return n ? `${name} (${n + 1})` : name;
  });
}

const csvTables = new WeakMap<TNode, Table>();

function buildCsvDatabase(ctx: Ctx, file: string, st: string): TNode {
  const { title, hex } = splitName(path.posix.basename(st));
  const node = makeNode("database", title || "Untitled", hex);
  register(ctx, node, file);
  let table: Table = { headers: [], rows: [] };
  try {
    table = parseCsv(ctx, file);
  } catch (e: any) {
    if (e instanceof ImportLimitError) throw e;
    ctx.warnings.push(`${file}: could not read CSV (${e?.message ?? e})`);
  }
  if (table.headers.length === 0) table.headers = ["Name"];
  table.headers = uniqueNames(table.headers);
  csvTables.set(node, table);
  node.columns = table.headers.map((name) => ({ name, notionType: null }));
  return node;
}

function buildRowPage(ctx: Ctx, file: string, headers: Set<string>): TNode {
  ctx.claimed.add(file);
  if (ext(file) === ".html" || ext(file) === ".htm") return buildHtmlPage(ctx, file);
  const node = buildMdPage(ctx, file);
  const stripped = stripRowProps(node.body ?? "", headers);
  node.body = stripped.body;
  node.cells = Object.fromEntries(Object.entries(stripped.values).map(([k, v]) => [k, { text: v, base: file }]));
  return node;
}

function asRow(ctx: Ctx, row: TNode, dbNode: TNode) {
  if (ctx.rows >= MAX_ROWS) throw new ImportLimitError(`Imports can contain at most ${MAX_ROWS.toLocaleString("en-US")} database rows.`);
  ctx.rows++;
  row.isRow = true;
  row.kind = "page";
  row.db = dbNode;
  if (row.file) attachChildDir(ctx, row, row.file);
}

const rowKey = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ");

/** Notion's CSV lacks row IDs. Match within one database, consume each page once,
 * and use the row's properties to disambiguate repeated titles when possible. */
function rowMatcher(ctx: Ctx, db: TNode, rows: TNode[], headers: string[]) {
  const pending = new Map<string, TNode[]>();
  for (const row of rows) {
    const key = rowKey(row.title);
    if (!pending.has(key)) pending.set(key, []);
    pending.get(key)!.push(row);
  }
  let warned = false;
  return (cells: string[]) => {
    const group = pending.get(rowKey(cleanCell(cells[0] ?? "")));
    if (!group?.length) return;
    if (group.length === 1) return group.pop();
    const matches = group.filter(row => headers.every((h, i) => {
      const value = row.cells?.[h]?.text;
      return !i || !value || !cells[i] || rowKey(cleanCell(value)) === rowKey(cleanCell(cells[i]));
    }));
    if (matches.length !== 1 && !warned) {
      ctx.warnings.push(`${db.title}: some rows have identical titles. Check that their page contents match their properties.`);
      warned = true;
    }
    return group.splice(matches.length ? group.indexOf(matches[0]) : 0, 1)[0];
  };
}

// A table can be a filtered view. Keep its structured cells, but recover additional
// properties and records from the companion CSV without duplicating table rows.
function supplementHtmlTable(ctx: Ctx, db: TNode, file: string) {
  const table = parseCsv(ctx, file);
  if (!table.headers.length) return;
  const headers = uniqueNames(table.headers);
  const title = headers.indexOf(db.columns![0].name);
  if (title > 0) {
    headers.unshift(...headers.splice(title, 1));
    for (const row of table.rows) row.unshift(...row.splice(title, 1));
  }
  for (const name of headers.slice(1))
    if (!db.columns!.some(c => c.name === name)) db.columns!.push({ name, notionType: null });
  const match = rowMatcher(ctx, db, db.rows, headers);
  for (const cells of table.rows) {
    let row = match(cells);
    if (!row) {
      row = makeNode("page", cleanCell(cells[0] ?? ""), null);
      asRow(ctx, row, db);
      db.rows.push(row);
    }
    const record = row.cells ??= Object.create(null);
    headers.forEach((name, i) => {
      if (i && !record[name]) record[name] = { text: cells[i] ?? "", base: file };
      // Notion may show the time-zone suffix only in the CSV.
      else if (i && cells[i] && /\((?:UTC|GMT)[^)]*\)/.test(cells[i]) && parseDate(cells[i]) &&
        JSON.stringify(parseDate(cells[i])) === JSON.stringify(parseDate(record[name].text)))
        record[name].text = cells[i];
    });
  }
}

/** Rows come from the CSV, matched by title with the row pages in the database folder. */
function buildCsvRows(ctx: Ctx, dbNode: TNode, dir: string | null): TNode[] {
  const table = csvTables.get(dbNode)!;
  const headers = new Set(table.headers);
  const entry = dir ? ctx.dirs.get(dir) : undefined;
  const pageFiles = entry?.files.filter((f) => PAGE_EXT.has(ext(f)) && !ctx.claimed.has(f)) ?? [];
  const all = pageFiles.map(f => buildRowPage(ctx, f, headers));
  const matchRow = rowMatcher(ctx, dbNode, all, table.headers);
  const rows: TNode[] = [];
  const used = new Set<TNode>();
  for (const cells of table.rows) {
    const title = cleanCell(cells[0] ?? "");
    const match = matchRow(cells);
    const node = match ?? makeNode("page", title, null);
    if (match) used.add(match);
    node.title = title || node.title;
    const record: Record<string, Cell> = Object.create(null);
    table.headers.forEach((h, i) => (record[h] = { text: cells[i] ?? "", base: dbNode.file }));
    // HTML row pages carry typed cells; keep them where the CSV has only text.
    node.cells = { ...node.cells, ...record, ...pickStructured(node.cells) };
    rows.push(node);
  }
  // Row pages that are not in the CSV (e.g. the CSV is a filtered view): keep them.
  for (const m of all) if (!used.has(m)) rows.push(m);
  for (const r of rows) asRow(ctx, r, dbNode);
  return rows;
}

function pickStructured(cells: Record<string, Cell> | undefined) {
  const out: Record<string, Cell> = Object.create(null);
  for (const [k, c] of Object.entries(cells ?? {})) if (c.links || c.options || c.people || c.checked !== undefined) out[k] = c;
  return out;
}

/** Row pages in a database folder that the database table did not list. */
function buildLooseRows(ctx: Ctx, dbNode: TNode, dir: string): TNode[] {
  const entry = ctx.dirs.get(dir)!;
  const headers = new Set((dbNode.columns ?? []).map((c) => c.name));
  // A collection's title cells can be plain text or absolute Notion URLs. If
  // their actual row pages exist here, attach the bodies to the table rows.
  const unbound = new Map<string, number[]>();
  for (const [i, r] of dbNode.rows.entries()) {
    if (r.file) continue;
    const key = rowKey(r.title);
    if (!unbound.has(key)) unbound.set(key, []);
    unbound.get(key)!.push(i);
  }
  const rows: TNode[] = [];
  for (const f of entry.files.filter((f) => PAGE_EXT.has(ext(f)) && !ctx.claimed.has(f))) {
    const r = buildRowPage(ctx, f, headers);
    asRow(ctx, r, dbNode);
    const candidates = unbound.get(rowKey(r.title));
    if (candidates?.length) {
      const j = candidates.findIndex(i => r.hex && dbNode.rows[i].hex === r.hex);
      if (j >= 0 || (candidates.length === 1 && !dbNode.rows[candidates[0]].hex)) {
        const [idx] = candidates.splice(Math.max(0, j), 1);
        const placeholder = dbNode.rows[idx];
        r.icon ??= placeholder.icon;
        r.cells = { ...r.cells, ...placeholder.cells };
        if (r.hex && ctx.byHex.get(r.hex) === placeholder) ctx.byHex.set(r.hex, r);
        dbNode.rows[idx] = r;
        continue;
      }
      ctx.warnings.push(`${dbNode.title}: could not match the row page "${r.title}" uniquely. It was kept separately.`);
    }
    rows.push(r);
  }
  return rows;
}

/** Things in a database folder that are not row pages or row folders (attachments' pages, nested databases). */
function buildLeftovers(ctx: Ctx, dir: string): TNode[] {
  return buildDir(ctx, dir);
}

/**
 * Notion exports every linked view of a database as its own CSV (no row pages). When all its rows
 * and columns are in another imported database, drop the copy and point links at the original.
 */
function dropLinkedViews(ctx: Ctx, all: TNode[]) {
  const dbs = all.filter((n) => n.kind === "database");
  const sources = dbs.filter(n => !n.viewOnly);
  const removed = new Set<TNode>();
  for (const v of dbs) {
    if (!v.viewOnly || !v.rows.length || !v.parent) continue;
    const cols = (v.columns ?? []).map((c) => c.name);
    const signature = (row: TNode) => JSON.stringify([row.title, ...cols.slice(1).map(k => cleanCell(row.cells?.[k]?.text ?? ""))]);
    const containsRows = (d: TNode) => {
      const counts = new Map<string, number>();
      for (const row of d.rows) {
        const key = signature(row);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return v.rows.every(row => {
        const key = signature(row);
        const count = counts.get(key) ?? 0;
        counts.set(key, count - 1);
        return count > 0;
      });
    };
    const candidates = sources.filter(
      (d) =>
        d.title === v.title && d.rows.length >= v.rows.length &&
        cols.every((c) => d.columns?.some((x) => x.name === c)) &&
        containsRows(d),
    );
    if (candidates.length !== 1) continue;
    const [src] = candidates;
    src.linked = true;
    removed.add(v);
    v.parent.children = v.parent.children.filter((c) => c !== v);
    for (const [k, n] of ctx.byPath) if (n === v) ctx.byPath.set(k, src);
    if (v.hex) ctx.byHex.set(v.hex, src);
  }
  return removed;
}

// ---------------------------------------------------------------- HTML export

let htmlParser: { parseFromString(s: string, type: string): Document } | null = null;

function parseHtml(html: string): Document {
  if (!htmlParser) {
    const win = getDocument().defaultView as any;
    htmlParser = new win.DOMParser();
  }
  return htmlParser!.parseFromString(html, "text/html");
}

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

function textOf(el: Element | null | undefined, drop = ""): string {
  if (!el) return "";
  // Don't strip date mentions from the live DOM while checking the page shape.
  const e = drop || el.querySelector("time") ? el.cloneNode(true) as Element : el;
  if (drop) e.querySelectorAll(drop).forEach((x) => x.remove());
  e.querySelectorAll("time").forEach((t) => (t.textContent = (t.textContent ?? "").replace(/^@/, "")));
  return (e.textContent ?? "").replace(/\s+/g, " ").trim();
}

const NOTION_COLORS = new Set(["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"]);
function notionColor(c: string): string | null {
  const n = c === "teal" ? "green" : c;
  return NOTION_COLORS.has(n) ? n : null;
}

function selectColor(el: Element): SelectColor | null {
  for (const cls of Array.from(el.classList)) {
    const m = /^select-value-color-([a-z]+)$/.exec(cls);
    if (m) return m[1] === "default" ? "default" : (notionColor(m[1]) as SelectColor | null);
  }
  return null;
}

function iconOf(el: Element | null, from: string): IconRef | null {
  if (!el) return null;
  const emoji = el.getAttribute("data-emoji") || el.querySelector("[data-emoji]")?.getAttribute("data-emoji");
  if (emoji && isEmoji(emoji)) return { emoji };
  const img = el.matches("img") ? el : el.querySelector("img");
  if (img?.getAttribute("src")) return { href: img.getAttribute("src")!, from };
  const t = (el.textContent ?? "").trim();
  return t ? { emoji: t } : null;
}

function isEmoji(s: string) {
  return s.length <= 64 && /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(s) && !/[\s/:]/.test(s);
}

/** Notion's svg class for a property type ("typesMultipleSelect") -> API-style type name. */
const SVG_TYPES: Record<string, string> = {
  typesTitle: "title",
  typesText: "text",
  typesNumber: "number",
  typesSelect: "select",
  typesMultipleSelect: "multi_select",
  typesStatus: "status",
  typesDate: "date",
  typesCheckbox: "checkbox",
  typesUrl: "url",
  typesEmail: "email",
  typesPhone: "phone_number",
  typesPhoneNumber: "phone_number",
  typesPerson: "person",
  typesFile: "file",
  typesRelation: "relation",
  typesFormula: "formula",
  typesRollup: "rollup",
  typesCreatedAt: "created_time",
  typesCreatedTime: "created_time",
  typesLastEditedTime: "last_edited_time",
  typesUpdatedAt: "last_edited_time",
  typesCreatedBy: "created_by",
  typesLastEditedBy: "last_edited_by",
};

function headerType(th: Element): string | null {
  const svg = th.querySelector("svg");
  const cls = svg?.getAttribute("class") ?? "";
  for (const c of cls.split(/\s+/)) if (SVG_TYPES[c]) return SVG_TYPES[c];
  // Recent exports use image icons instead of typed inline SVGs. Only recognize
  // Notion's own property icons, never arbitrary images in the column label.
  const src = th.querySelector(".property-icon img, img.property-icon")?.getAttribute("src");
  const name = src?.match(/^https:\/\/(?:app\.|www\.)?notion\.(?:com|so)\/icons\/([\w-]+?)_[a-z]+\.svg(?:\?|$)/i)?.[1];
  switch (name) {
    case "arrow-circle-down": return "select";
    case "list": return "multi_select";
    case "hashtag": return "number";
    case "checkmark-square": return "checkbox";
    case "username": return "email";
    case "phone-call": return "phone_number";
    case "calendar": return "date";
    case "link": return "url";
    case "formula": return "formula";
    case "description": return "text";
    case "attachment": return "file";
    case "friends": return "person";
    case "burst": return "status";
    case "arrow-northeast": return "relation";
    default: return null;
  }
}

function cellOf(td: Element, base: string): Cell {
  const cell: Cell = { text: textOf(td, ".icon, .user-icon, .status-dot, svg"), base };
  const opts = Array.from(td.querySelectorAll(".selected-value, .status-value"));
  if (opts.length) {
    cell.options = opts.map((o) => ({ name: textOf(o, ".status-dot"), color: selectColor(o) })).filter((o) => o.name);
    cell.status = opts.some(o => o.classList.contains("status-value"));
  }
  const users = Array.from(td.querySelectorAll(".user"));
  if (users.length) cell.people = users.map((u) => textOf(u, ".icon, .user-icon")).filter(Boolean);
  const links = Array.from(td.querySelectorAll("a[href]"));
  if (links.length) cell.links = links.map((a) => ({ href: a.getAttribute("href")!, title: textOf(a, ".icon") }));
  const images = Array.from(td.querySelectorAll("img[src]")).filter(img => !img.closest("a, .icon, .user, .user-icon"));
  for (const image of images) {
    const href = image.getAttribute("src")!;
    (cell.links ??= []).push({ href, title: image.getAttribute("alt") || path.posix.basename(safeDecode(href)) });
  }
  const cb = td.querySelector(".checkbox");
  if (cb) cell.checked = cb.classList.contains("checkbox-on");
  if (cell.options && !cell.people) cell.text = cell.options.map((o) => o.name).join(", ");
  if (cell.people) cell.text = cell.people.join(", ");
  return cell;
}

type HtmlRow = { href: string | null; title: string; icon: IconRef | null; cells: Record<string, Cell> };

function parseCollection(table: Element, file: string): { columns: Column[]; rows: HtmlRow[] } {
  const ths = Array.from(table.querySelectorAll("thead th"));
  const names = uniqueNames(ths.map((th) => textOf(th, ".property-icon, svg, img")));
  const types = ths.map(headerType);
  let titleIdx = types.indexOf("title");
  if (titleIdx < 0) {
    const cells = table.querySelector("tbody tr")?.children;
    const index = cells ? Array.from(cells).findIndex(c => c.classList.contains("cell-title")) : -1;
    if (index < names.length) titleIdx = index;
  }
  if (titleIdx < 0) titleIdx = 0;
  const order = [titleIdx, ...names.map((_, i) => i).filter((i) => i !== titleIdx)];
  const columns: Column[] = order.map((i) => ({ name: names[i] ?? "Name", notionType: i === titleIdx ? "title" : types[i] }));
  if (columns.length === 0) columns.push({ name: "Name", notionType: "title" });
  const rows: HtmlRow[] = [];
  for (const tr of Array.from(table.querySelectorAll("tbody tr"))) {
    const tds = Array.from(tr.children).filter((c) => c.tagName.toLowerCase() === "td");
    const titleTd = tds.find((td) => td.classList.contains("cell-title")) ?? tds[titleIdx];
    const tIdx = titleTd ? tds.indexOf(titleTd) : -1;
    const a = titleTd?.querySelector("a[href]");
    const row: HtmlRow = {
      href: a?.getAttribute("href") ?? null,
      title: textOf(titleTd, ".icon"),
      icon: iconOf(titleTd?.querySelector(".icon") ?? null, file),
      cells: Object.create(null),
    };
    // Map the other cells to columns in their original order.
    const others = tds.filter((_, i) => i !== tIdx);
    const otherCols = order.slice(1);
    otherCols.forEach((colIdx, k) => {
      const td = others[k];
      if (td) row.cells[names[colIdx]] = cellOf(td, file);
    });
    if (rows.length >= MAX_ROWS) throw new ImportLimitError(`Each table can have at most ${MAX_ROWS.toLocaleString("en-US")} rows.`);
    rows.push(row);
  }
  return { columns, rows };
}

/** Resolve a relative href to an archive path. */
function resolvePath(from: string, href: string): string {
  const baseDir = path.posix.dirname(from);
  return normPath(path.posix.normalize(path.posix.join(baseDir === "." ? "" : baseDir, safeDecode(href.replace(/[?#].*$/, "")))));
}

/** Database rows listed in an HTML collection table. Row pages are claimed so they aren't imported twice. */
function buildHtmlRows(ctx: Ctx, dbNode: TNode, rows: HtmlRow[], file: string): TNode[] {
  const out: TNode[] = [];
  for (const r of rows) {
    const p = r.href && !/^[a-z][a-z0-9+.-]*:/i.test(r.href) ? resolvePath(file, r.href) : null;
    let node: TNode;
    if (p && [".html", ".htm"].includes(ext(p)) && ctx.texts.has(p) && !ctx.claimed.has(p)) {
      ctx.claimed.add(p);
      node = buildHtmlPage(ctx, p);
    } else {
      node = makeNode("page", r.title || "Untitled", r.href ? hexFrom(r.href) : null);
      if (node.hex && !ctx.byHex.has(node.hex)) ctx.byHex.set(node.hex, node);
    }
    node.title = r.title || node.title;
    node.icon ??= r.icon;
    node.cells = { ...(node.cells ?? {}), ...r.cells };
    asRow(ctx, node, dbNode);
    out.push(node);
  }
  return out;
}

function databaseTable(doc: Document): Element | null {
  const body = doc.querySelector(".page-body") ?? doc.body;
  const tables = body?.querySelectorAll("table.collection-content");
  if (tables?.length !== 1 || textOf(body) !== textOf(tables[0])) return null;
  const table = tables[0];
  if (table.parentElement?.closest(".collection-content")) return null;
  if (Array.from(body.querySelectorAll("img, video, audio, figure, hr")).some(e => !table.contains(e))) return null;
  return table;
}

function readHeader(node: TNode, doc: Document, file: string) {
  const header = doc.querySelector("article > header") ?? doc.querySelector("header");
  node.title = textOf(header?.querySelector(".page-title")) || textOf(doc.querySelector("title")) || node.title;
  node.icon = iconOf(header?.querySelector(".page-header-icon") ?? null, file);
  const emoji = doc.querySelector("article")?.getAttribute("data-notion-page-icon");
  if (!node.icon && emoji && isEmoji(emoji)) node.icon = { emoji };
  const cover = header?.querySelector("img.page-cover-image")?.getAttribute("src");
  node.cover = cover ? { href: cover, from: file } : null;
}

function buildHtmlPage(ctx: Ctx, file: string, doc = parseHtml(ctx.texts.get(file) ?? "")): TNode {
  const { title: nameTitle, hex: nameHex } = splitName(path.posix.basename(stem(file)));
  const article = doc.querySelector("article");
  const hex = nameHex ?? (article?.id ? hexFrom(article.id) : null);
  const header = doc.querySelector("article > header") ?? doc.querySelector("header");
  const body = doc.querySelector(".page-body") ?? doc.body;
  const table = databaseTable(doc);
  const node = makeNode(table ? "database" : "page", nameTitle || "Untitled", hex);
  register(ctx, node, file);
  readHeader(node, doc, file);

  // Row properties ("<tr class="property-row property-row-select">").
  const propRows = Array.from(header?.querySelectorAll("table.properties tr") ?? []);
  if (propRows.length) {
    const cells: Record<string, Cell> = node.cells = Object.create(null);
    const types: Record<string, string> = node.cellTypes = Object.create(null);
    for (const tr of propRows) {
      const name = textOf(tr.querySelector("th"), ".property-icon, svg, img");
      const td = tr.querySelector("td");
      if (!name || !td) continue;
      cells[name] = cellOf(td, file);
      const t = Array.from(tr.classList).map((c) => /^property-row-(.+)$/.exec(c)?.[1]).find(Boolean);
      if (t) types[name] = t.replace(/-/g, "_");
    }
  }

  if (table) {
    const { columns, rows } = parseCollection(table, file);
    node.columns = columns;
    node.rows = buildHtmlRows(ctx, node, rows, file);
    return node;
  }
  if (body) {
    if (body.querySelector(".column-list") && !ctx.warnings.includes(COLUMN_NOTICE)) ctx.warnings.push(COLUMN_NOTICE);
    const h: HtmlCtx = { ctx, node, file, links: [], inlineDbs: [] };
    try {
      node.blocks = htmlBlocks(h, Array.from(body.childNodes));
    } catch (e: any) {
      ctx.warnings.push(`${file}: could not convert content (${e?.message ?? e})`);
      node.blocks = [];
    }
    node.links = h.links;
    node.children = [...h.inlineDbs, ...node.children];
  }
  return node;
}

// ---- HTML blocks

const COLUMN_NOTICE = "Side-by-side columns were stacked in reading order.";
type HtmlCtx = { ctx: Ctx; node: TNode; file: string; links: string[]; inlineDbs: TNode[] };
type Styles = Record<string, string | boolean>;

const SKIP_TAGS = new Set(["script", "style", "link", "meta", "svg", "head", "title", "template"]);
const BLOCK_TAGS = new Set([
  "ul", "ol", "div", "figure", "p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "table", "details", "hr", "nav",
  "section", "article", "header", "aside", "img", "audio", "video", "iframe",
]);

// Prefer the original TeX. KaTeX exports can contain a stylesheet and two renderings.
function equationText(e: Element) {
  return e.getAttribute("data-notion-equation") || e.getAttribute("data-notion-inline-equation") ||
    e.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() || e.getAttribute("data-equation") ||
    textOf(e, "style, script, .katex-html") || textOf(e, "style, script");
}

function pushText(out: any[], text: string, styles: Styles) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last?.type === "text" && JSON.stringify(last.styles) === JSON.stringify(styles)) last.text += text;
  else out.push({ type: "text", text, styles: { ...styles } });
}

function inlineNodes(h: HtmlCtx | null, nodes: ChildNode[], styles: Styles = {}, out: any[] = []): any[] {
  for (const n of nodes) {
    if (n.nodeType === TEXT_NODE) {
      pushText(out, n.textContent ?? "", styles);
      continue;
    }
    if (n.nodeType !== ELEMENT_NODE) continue;
    const e = n as Element;
    const tag = e.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag) || tag === "img") continue;
    if (e.classList.contains("user-icon") || e.classList.contains("checkbox") || e.classList.contains("status-dot")) continue;
    if (tag === "br") {
      pushText(out, "\n", styles);
      continue;
    }
    if (e.hasAttribute("data-notion-inline-equation") || e.classList.contains("notion-text-equation-token") || e.classList.contains("katex")) {
      const expression = equationText(e);
      if (e.closest("a[href]")) pushText(out, expression, styles);
      else if (expression) out.push({ type: "inlineEquation", props: { expression } });
      continue;
    }
    if (tag === "a" && e.getAttribute("href")) {
      const href = e.getAttribute("href")!.trim();
      if (/^(javascript|vbscript|data):/i.test(href.replace(/[\t\r\n]/g, ""))) {
        inlineNodes(h, Array.from(e.childNodes), styles, out);
        continue;
      }
      h?.links.push(href);
      const inner = inlineNodes(h, Array.from(e.childNodes), styles, []).filter((x) => x.type === "text");
      out.push({ type: "link", href, content: inner.length ? inner : [{ type: "text", text: safeDecode(href), styles: { ...styles } }] });
      continue;
    }
    const s: Styles = { ...styles };
    if (tag === "strong" || tag === "b") s.bold = true;
    else if (tag === "em" || tag === "i") s.italic = true;
    else if (tag === "u" || (tag === "span" && /(?:^|;)\s*border-bottom\s*:[^;]*\bsolid\b/i.test(e.getAttribute("style") ?? ""))) s.underline = true;
    else if (tag === "s" || tag === "del" || tag === "strike") s.strike = true;
    else if (tag === "code") s.code = true;
    for (const cls of Array.from(e.classList)) {
      const m = /^highlight-([a-z]+?)(_background)?$/.exec(cls);
      const c = m && notionColor(m[1]);
      if (c) s[m![2] ? "backgroundColor" : "textColor"] = c;
    }
    if (tag === "time") {
      const label = e.textContent ?? "";
      // Notion stores only the start in datetime, even for ranges.
      const range = /→|->|\u2013|\u2014|\s(?:-|to)\s/i.test(label);
      const raw = e.getAttribute("datetime") || label.replace(/^@/, "");
      const single = /^(?:\d{4}-\d\d-\d\d|[A-Za-z]+ \d{1,2}, \d{4})(?:[ T]\d{1,2}:\d\d(?: [AP]M)?)?$/i.test(raw);
      const parsed = !range && single && !e.closest("a[href]") ? parseOneDate(raw) : null;
      if (parsed) {
        const [date, time = ""] = parsed.split("T");
        out.push({ type: "dateMention", props: { date, time } });
      } else pushText(out, label || raw, s);
      continue;
    }
    if (e.classList.contains("user")) {
      pushText(out, `@${textOf(e, ".icon, .user-icon")}`, s);
      continue;
    }
    inlineNodes(h, Array.from(e.childNodes), s, out);
  }
  return out;
}

function trimInline(content: any[]): any[] {
  const out = content.filter((c) => c.type !== "text" || c.text !== "");
  const first = out[0];
  if (first?.type === "text") first.text = first.text.replace(/^\s+/, "");
  const last = out[out.length - 1];
  if (last?.type === "text") last.text = last.text.replace(/\s+$/, "");
  return out.filter((c) => c.type !== "text" || c.text !== "");
}

function blockColors(e: Element): Record<string, string> {
  const props: Record<string, string> = {};
  for (const cls of Array.from(e.classList)) {
    const m = /^block-color-([a-z]+?)(_background)?$/.exec(cls);
    const c = m && notionColor(m[1]);
    if (c) props[m![2] ? "backgroundColor" : "textColor"] = c;
  }
  return props;
}

const CALLOUT_COLORS: Record<string, string> = {
  blue: "blue", purple: "blue", yellow: "yellow", orange: "yellow", brown: "yellow", red: "red", pink: "red", green: "green",
};

/** Split an element's children into inline content and nested blocks (list items, details). */
function splitInline(h: HtmlCtx, nodes: ChildNode[]): { content: any[]; children: AnyBlock[] } {
  const inl: ChildNode[] = [];
  const blk: ChildNode[] = [];
  for (const c of nodes) {
    if (c.nodeType === ELEMENT_NODE && BLOCK_TAGS.has((c as Element).tagName.toLowerCase())) blk.push(c);
    else if (!blk.length) inl.push(c);
    else if (c.nodeType === TEXT_NODE && !(c.textContent ?? "").trim()) continue;
    else blk.push(c);
  }
  return { content: trimInline(inlineNodes(h, inl)), children: htmlBlocks(h, blk) };
}

const directChild = (e: Element, sel: (c: Element) => boolean) => Array.from(e.children).find(sel) ?? null;

function codeLanguage(code: Element): string {
  const cls = Array.from(code.classList).find((c) => c.startsWith("language-"));
  const lang = (cls?.slice(9) ?? "").toLowerCase().replace(/\s+/g, "");
  return !lang || lang === "plaintext" ? "text" : lang;
}

const INLINE_TAGS = new Set(["a", "span", "strong", "b", "em", "i", "u", "s", "del", "strike", "code", "mark", "time", "br", "sub", "sup", "small", "kbd", "font"]);

function htmlBlocks(h: HtmlCtx, nodes: ChildNode[]): AnyBlock[] {
  const out: AnyBlock[] = [];
  // Runs of text and inline elements outside a <p> (e.g. a callout's first line) form one paragraph.
  let pending: ChildNode[] = [];
  const flush = () => {
    if (!pending.length) return;
    const content = trimInline(inlineNodes(h, pending));
    pending = [];
    if (content.length) out.push({ type: "paragraph", content });
  };
  for (const n of nodes) {
    const inline =
      n.nodeType === TEXT_NODE ||
      (n.nodeType === ELEMENT_NODE && INLINE_TAGS.has((n as Element).tagName.toLowerCase()) && !(n as Element).classList.contains("collection-content"));
    if (inline) {
      pending.push(n);
      continue;
    }
    if (n.nodeType !== ELEMENT_NODE) continue;
    flush();
    const e = n as Element;
    const tag = e.tagName.toLowerCase();
    const cls = e.classList;
    const kids = () => Array.from(e.childNodes);
    if (SKIP_TAGS.has(tag)) continue;
    if (cls.contains("table_of_contents") || cls.contains("table-of-contents")) {
      out.push({ type: "toc" });
      continue;
    }
    if (tag === "nav") continue;

    if (cls.contains("indented")) {
      const inner = htmlBlocks(h, kids());
      const prev = out[out.length - 1];
      if (prev && !["table", "codeBlock", "divider", "image", "file", "video", "audio", "page"].includes(prev.type))
        prev.children = [...(prev.children ?? []), ...inner];
      else out.push(...inner);
      continue;
    }
    if (cls.contains("collection-content") || cls.contains("collection-content-wrapper")) {
      out.push(...inlineDatabase(h, e));
      continue;
    }
    switch (tag) {
      case "p":
        if (Array.from(e.children).some(c => c.matches("img, audio, video, iframe"))) {
          out.push(...htmlBlocks(h, kids()));
          continue;
        }
        out.push({ type: "paragraph", props: blockColors(e), content: trimInline(inlineNodes(h, kids())) });
        continue;
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        out.push({ type: "heading", props: { level: Math.min(3, +tag[1]), ...blockColors(e) }, content: trimInline(inlineNodes(h, kids())) });
        continue;
      case "hr":
        out.push({ type: "divider" });
        continue;
      case "blockquote": {
        const { content, children } = splitInline(h, kids());
        out.push({ type: "quote", props: blockColors(e), content, children });
        continue;
      }
      case "pre": {
        const code = e.querySelector("code") ?? e;
        out.push({ type: "codeBlock", props: { language: codeLanguage(code) }, content: [{ type: "text", text: code.textContent ?? "", styles: {} }] });
        continue;
      }
      case "ul":
      case "ol": {
        for (const li of Array.from(e.children).filter((c) => c.tagName.toLowerCase() === "li")) out.push(listItem(h, e, li));
        continue;
      }
      case "details": {
        out.push(toggle(h, e));
        continue;
      }
      case "aside":
      case "figure": {
        out.push(...figure(h, e));
        continue;
      }
      case "img":
      case "audio":
      case "video":
      case "iframe": {
        out.push(...mediaElement(h, e, ""));
        continue;
      }
      case "table": {
        out.push(simpleTable(h, e));
        continue;
      }
    }
    if (cls.contains("column-list") || cls.contains("column")) {
      out.push(...htmlBlocks(h, kids()));
      continue;
    }
    // Wrappers (div, section, display:contents …): blocks inside, or a paragraph of inline content.
    const hasBlocks = Array.from(e.children).some((c) => BLOCK_TAGS.has(c.tagName.toLowerCase()));
    if (hasBlocks) out.push(...htmlBlocks(h, kids()));
    else {
      const content = trimInline(inlineNodes(h, kids()));
      if (content.length) out.push({ type: "paragraph", props: blockColors(e), content });
    }
  }
  flush();
  return out;
}

function listItem(h: HtmlCtx, list: Element, li: Element): AnyBlock {
  const cls = list.classList;
  if (cls.contains("to-do-list")) {
    const checked = !!li.querySelector(":scope > .checkbox-on");
    const rest = Array.from(li.childNodes).flatMap(c => {
      if (c.nodeType !== ELEMENT_NODE) return [c];
      if ((c as Element).classList.contains("checkbox")) return [];
      return /to-do-children/.test((c as Element).className) ? Array.from(c.childNodes) : [c];
    });
    return { type: "checkListItem", props: { checked, ...blockColors(list) }, ...splitInline(h, rest) };
  }
  if (cls.contains("toggle")) {
    const det = directChild(li, (c) => c.tagName.toLowerCase() === "details");
    if (det) return toggle(h, det, blockColors(list));
  }
  const { content, children } = splitInline(h, Array.from(li.childNodes));
  const type = list.tagName.toLowerCase() === "ol" ? "numberedListItem" : "bulletListItem";
  return { type, props: { ...blockColors(list), ...blockColors(li) }, content, children };
}

function toggle(h: HtmlCtx, det: Element, extra: Record<string, string> = {}): AnyBlock {
  const summary = directChild(det, (c) => c.tagName.toLowerCase() === "summary");
  const content = summary ? trimInline(inlineNodes(h, Array.from(summary.childNodes))) : [];
  const children = htmlBlocks(h, Array.from(det.childNodes).filter((c) => c !== summary));
  const size = /font-size:\s*([\d.]+)em/.exec(summary?.getAttribute("style") ?? "")?.[1];
  const level = size ? (+size >= 1.8 ? 1 : +size >= 1.4 ? 2 : 3) : 0;
  if (level) return { type: "heading", props: { level, ...extra }, content, children };
  return { type: "toggleListItem", props: { ...extra }, content, children };
}

function webAddress(url: string) {
  return /^https?:\/\//i.test(url) && URL.canParse(url);
}

// A local source is resolved by convertBlocks, like other attachment references.
// Never load a third-party frame from an archive. Keep its link as a bookmark.
function mediaElement(h: HtmlCtx, e: Element, caption: string): AnyBlock[] {
  // Some exports give an image figure an anchor alone instead of an img.
  const tag = e.matches("a") ? "img" : e.tagName.toLowerCase();
  const url = (e.getAttribute("src") || e.getAttribute("href") || e.querySelector("source[src]")?.getAttribute("src") || "").trim();
  const label = e.getAttribute("title") || e.getAttribute("alt") || "";
  const local = isBrokenLocal(url) && !/[\x00-\x1f\\]/.test(url);
  if (tag !== "iframe" && (local || (tag === "img" && webAddress(url)))) {
    const name = local ? path.posix.basename(resolvePath(h.file, url)) : label;
    const type = tag === "img" ? "image" : tag;
    return [{ type, props: { url, name, caption } }];
  }
  if (webAddress(url)) return [{ type: "bookmark", props: { url, title: label || url, description: caption } }];
  const fallback = [label, caption, textOf(e)].filter(Boolean).join(" ");
  return fallback ? [{ type: "paragraph", content: fallback }] : [];
}

function figure(h: HtmlCtx, e: Element): AnyBlock[] {
  const cls = e.classList;
  const caption = textOf(directChild(e, (c) => c.tagName.toLowerCase() === "figcaption"));
  if (cls.contains("callout") || e.hasAttribute("data-notion-callout")) {
    const iconDiv = directChild(e, d => d.matches(".icon") || !!d.querySelector(":scope > .icon"));
    const ref = iconOf(iconDiv, h.file);
    const icon = e.getAttribute("data-notion-callout-icon") ?? "";
    const emoji = isEmoji(icon) ? icon : ref && "emoji" in ref ? ref.emoji : "";
    const bg = e.getAttribute("data-notion-callout-background")?.replace(/_background$/, "") || Object.values(blockColors(e))[0] || "";
    const inner = htmlBlocks(h, Array.from(e.childNodes).filter(c => c !== iconDiv));
    const first = inner[0];
    const firstInline = first && first.type === "paragraph" && !first.children?.length;
    return [
      {
        type: "callout",
        props: { emoji: emoji || "💡", backgroundColor: CALLOUT_COLORS[bg] ?? "gray" },
        content: firstInline ? first.content : [],
        children: firstInline ? inner.slice(1) : inner,
      },
    ];
  }
  if (cls.contains("equation") || e.hasAttribute("data-notion-equation")) {
    return [{ type: "equation", props: { expression: equationText(e) } }];
  }
  if (cls.contains("image")) {
    const img = e.querySelector("img[src]") ?? e.querySelector("a[href]");
    if (img) return mediaElement(h, img, caption);
  }
  const media = e.querySelector("video, audio, iframe");
  if (media) return mediaElement(h, media, caption);
  const a = e.querySelector("a[href]");
  if (a) {
    const href = a.getAttribute("href")!.trim();
    const text =
      textOf(a.querySelector(".bookmark-title")) || textOf(a, ".bookmark-description, .bookmark-href, img, .icon") || safeDecode(href);
    if (webAddress(href) && (cls.contains("bookmark") || a.classList.contains("bookmark") || a.querySelector(".bookmark-title"))) {
      const description = [textOf(a.querySelector(".bookmark-description")), caption].filter(Boolean).join("\n");
      return [{ type: "bookmark", props: { url: href, title: text, description } }];
    }
    if (isBrokenLocal(href)) {
      const file = resolvePath(h.file, href);
      if (h.ctx.files.has(file) && !TEXT_EXT.has(ext(file))) {
        const block = mediaBlockFor(file, href, text);
        if (cls.contains("file")) block.type = "file";
        block.props.caption = caption;
        return [block];
      }
    }
    if (cls.contains("link-to-page")) {
      const block: AnyBlock = { type: "paragraph", content: inlineNodes(h, [a]) };
      h.ctx.childLinks.add(block);
      return [block];
    }
  }
  // Preserve captions and other visible text for unsupported figure types.
  return htmlBlocks(h, Array.from(e.childNodes));
}

function simpleTable(h: HtmlCtx, e: Element): AnyBlock {
  const trs = Array.from(e.querySelectorAll("tr"));
  const width = Math.max(1, ...trs.map((tr) => tr.children.length));
  const rows = trs.map((tr) => {
    const cells = Array.from(tr.children).map((td) => ({
      type: "tableCell",
      content: trimInline(inlineNodes(h, Array.from(td.childNodes))),
      props: { colspan: 1, rowspan: 1, backgroundColor: "default", textColor: "default", textAlignment: "left" },
    }));
    while (cells.length < width)
      cells.push({ type: "tableCell", content: [], props: { colspan: 1, rowspan: 1, backgroundColor: "default", textColor: "default", textAlignment: "left" } });
    return { cells };
  });
  const header = !!e.querySelector("thead") || !!trs[0]?.querySelector("th");
  return {
    type: "table",
    content: { type: "tableContent", columnWidths: Array(width).fill(null), ...(header ? { headerRows: 1 } : {}), rows },
  };
}

/** An inline database inside an HTML page. Linked views of a database elsewhere become a link to it. */
function inlineDatabase(h: HtmlCtx, el: Element): AnyBlock[] {
  const table = el.matches("table") ? el : el.querySelector("table.collection-content");
  const title = textOf(el.querySelector(".collection-title")) || "Untitled";
  const linked = (href: string, isSource = false): AnyBlock[] => {
    if (!isSource) h.ctx.linkedViews.push({ from: h.file, href });
    h.links.push(href);
    const block = { type: "paragraph", content: [{ type: "link", href, content: [{ type: "text", text: title, styles: {} }] }] };
    h.ctx.childLinks.add(block);
    return [block];
  };
  if (!table) {
    // Newer exports link to the database CSV instead of inlining the table.
    const a = el.querySelector("a[href]");
    if (!a) {
      h.ctx.warnings.push(`${h.node.title}: no table or source was exported for "${title}".`);
      return [];
    }
    return linked(a.getAttribute("href")!);
  }
  const { columns, rows } = parseCollection(table, h.file);
  const pageDir = h.ctx.childDirs.get(stem(h.file)) ?? stem(h.file);
  // An embedded source has its own ID on the collection, even if the view
  // contains zero records. A linked view has a different ID. Never join by title.
  const sourceId = hexFrom(el.id || "");
  if (sourceId) {
    const csv = h.ctx.dirs.get(pageDir)?.files.find(p =>
      ext(p) === ".csv" && splitName(path.posix.basename(p).replace(/(?:_all)?\.csv$/i, "")).hex === sourceId);
    if (csv) {
      const base = csv.replace(/_all\.csv$/i, ".csv");
      if (!h.ctx.texts.has(stem(base) + ".html") && !h.ctx.texts.has(stem(base) + ".htm"))
        h.ctx.inlineTables.set(base, { from: h.file, columns, rows });
      return linked(path.posix.relative(path.posix.dirname(h.file), csv).split("/").map(encodeURIComponent).join("/"), true);
    }
  }
  const rowPaths = rows.map((r) => (r.href && !/^[a-z][a-z0-9+.-]*:/i.test(r.href) ? resolvePath(h.file, r.href) : null));
  // Row pages that are in the export, and those inside this page's folder.
  const existing = rowPaths.filter((p): p is string => !!p && h.ctx.texts.has(p));
  // A linked view can occur *before* the source table, even as a sibling of the
  // source in the same page. Don't consume its rows as a second inline database.
  const dirs = new Set(existing.map(p => path.posix.dirname(p)));
  if (dirs.size === 1) {
    const owner = h.ctx.dirOwners.get([...dirs][0]);
    if (owner && owner !== stem(h.file)) {
      const source = [".html", ".htm", "_all.csv", ".csv"].map(s => owner + s).find(p => h.ctx.texts.has(p));
      if (source && (ext(source) === ".csv" || h.ctx.texts.has(owner + ".csv") ||
        h.ctx.texts.has(owner + "_all.csv") || databaseTable(parseHtml(h.ctx.texts.get(source)!)))) {
        return linked(path.posix.relative(path.posix.dirname(h.file), source).split("/").map(encodeURIComponent).join("/"));
      }
    }
  }
  const own = existing.filter((p) => p.startsWith(`${pageDir}/`));
  if (existing.length && own.length === 0) {
    const first = existing[0];
    const dbHex = hexFrom(path.posix.basename(path.posix.dirname(first)));
    if (!dbHex) {
      h.ctx.warnings.push(`${h.node.title}: could not identify the source of "${title}". Kept the title as text.`);
      return [{ type: "paragraph", content: [{ type: "text", text: title, styles: {} }] }];
    }
    return linked(`https://www.notion.so/${dbHex}`);
  }
  const dbDir = own.length ? path.posix.dirname(own[0]) : null;
  const hex = (el.id ? hexFrom(el.id) : null) ?? (dbDir ? splitName(path.posix.basename(dbDir)).hex : null);
  const dbNode = makeNode("database", title, hex);
  if (hex && !h.ctx.byHex.has(hex)) h.ctx.byHex.set(hex, dbNode);
  dbNode.columns = columns;
  dbNode.rows = buildHtmlRows(h.ctx, dbNode, rows, h.file);
  if (dbDir && h.ctx.dirs.has(dbDir) && !h.ctx.claimed.has(dbDir)) {
    dbNode.dir = dbDir;
    h.ctx.claimed.add(dbDir);
    dbNode.rows.push(...buildLooseRows(h.ctx, dbNode, dbDir));
    dbNode.children = buildLeftovers(h.ctx, dbDir);
  }
  h.inlineDbs.push(dbNode);
  return [{ type: "page", props: { pageId: dbNode.id } }];
}

// ---------------------------------------------------------------- property types and values

const COLORS: SelectColor[] = ["blue", "green", "orange", "purple", "pink", "red", "yellow", "brown", "gray", "default"];
const COMPUTED = /^(created time|last edited time|created by|last edited by|created|last edited|created at|updated at)$/i;
const SELECT_HINT = /^(status|stage|type|kind|category|categories|priority|tags?|labels?|group)$/i;
const MULTI_HINT = /^(tags?|labels?|categories)$/i;
const PERSON_HINT = /^(owners?|assignees?|assigned to|assign|persons?|people|authors?|reviewers?|attendees?|members?|lead|responsible|participants?|created by|last edited by)$/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Notion writes relations as "Title (Title%20hex.md)" or "Title (https://www.notion.so/…)". Keep the titles. */
function cleanCell(v: string) {
  const rel = parseRelationCell(v);
  return rel?.length ? rel.map(r => r.title).join(", ") : v.trim();
}

/** "A (A%20<hex>.md), B (https://www.notion.so/B-<hex>)" -> items; null if the cell is not a relation list. */
function parseRelationCell(v: string): { title: string; ref: string }[] | null {
  const s = v.trim();
  if (!s) return [];
  const re = /\s*(.*?)\s*\(((?:[^()]|\([^()]*\))*)\)\s*(?:,|$)/y;
  const out: { title: string; ref: string }[] = [];
  let i = 0;
  while (i < s.length) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m || m[0].length === 0) return null;
    const ref = m[2].trim();
    const target = ref.split(/[?#]/)[0];
    const notion = /^https?:\/\/([\w-]+\.)*notion\.(so|site|com)\//i.test(ref);
    const local = !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref) && /\.(md|html?|csv)$/i.test(target);
    if ((!notion && !local) || !hexFrom(path.posix.basename(safeDecode(target)))) return null;
    out.push({ title: m[1].trim() || ref, ref });
    i = re.lastIndex;
  }
  return out;
}

function splitMulti(v: string) {
  return v
    .split(/,\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBool(v: string): boolean | null {
  const s = v.trim().toLowerCase();
  if (s === "yes" || s === "true" || s === "checked") return true;
  if (s === "no" || s === "false" || s === "unchecked") return false;
  return null;
}

type NumFormat = NonNullable<PropertyDef["numberFormat"]>;
type Num = { value: number; format: NumFormat; currency?: string };
// Notion currency formats Literacy can show; the rest import as plain numbers.
const CURRENCY_PREFIX: [string, NumFormat][] = [["US$", "dollar"], ["$", "dollar"], ["€", "euro"], ["₪", "shekel"]];
const OTHER_CURRENCY = /^(R\$|CA\$|A\$|NZ\$|HK\$|S\$|MX\$|NT\$|CN¥|£|¥|₹|₩|₽|₺|₫|฿|₱|₴|₦|zł|kr|CHF|Rp|RM|SAR|AED|Kč|Ft|lei|RON|DKK|NOK|SEK)\s?/;

function parseNum(v: string): Num | null {
  let s = v.trim();
  let format: NumFormat = "number";
  let currency: string | undefined;
  let pct = false;
  let neg = s.startsWith("-");
  if (neg || s.startsWith("+")) s = s.slice(1).trim();
  const pre = CURRENCY_PREFIX.find(([p]) => s.startsWith(p));
  if (pre) (format = pre[1]), (s = s.slice(pre[0].length));
  else {
    const m = OTHER_CURRENCY.exec(s);
    if (m) (currency = m[1]), (s = s.slice(m[0].length));
  }
  // Suffix symbols ("12.50 €" style) and percent.
  const suf = /\s?(€|₪)$/.exec(s);
  if (!pre && !currency && suf) (format = suf[1] === "€" ? "euro" : "shekel"), (s = s.slice(0, -suf[0].length));
  if (s.endsWith("%")) (pct = true), (format = "percent"), (s = s.slice(0, -1));
  s = s.trim();
  if (s.startsWith("-")) (neg = !neg), (s = s.slice(1));
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  if (!/^(\d+(\.\d+)?|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
  let n = Number(s);
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return null;
  // Store percentages as fractions so 50% round-trips through 0.5.
  if (pct) n = n / 100;
  return { value: neg ? -n : n, format, currency };
}

const pad = (n: number) => String(n).padStart(2, "0");

function validDay(year: number, month: number, day: number) {
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseOneDate(raw: string): string | null {
  const s = raw.replace(/^@/, "").replace(/\s*\((?:GMT|UTC)[^)]*\)\s*$/i, "").trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (m) {
    if (!validDay(+m[1], +m[2], +m[3]) || (m[4] && (+m[4] > 23 || +m[5] > 59))) return null;
    return m[4] ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}` : `${m[1]}-${m[2]}-${m[3]}`;
  }
  let y: number, mo: number, d: number;
  let rest = "";
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(.*)$/.exec(s);
  if (m) {
    mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
    if (mo === 0) return null;
    d = +m[2];
    y = +m[3];
    rest = m[4];
  } else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(.*)$/.exec(s))) {
    mo = +m[1];
    d = +m[2];
    y = +m[3];
    rest = m[4];
  } else if ((m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(.*)$/.exec(s))) {
    y = +m[1];
    mo = +m[2];
    d = +m[3];
    rest = m[4];
  } else return null;
  if (!validDay(y, mo, d)) return null;
  const date = `${y}-${pad(mo)}-${pad(d)}`;
  rest = rest.trim();
  if (!rest) return date;
  const t = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i.exec(rest);
  if (!t) return null;
  let h = +t[1];
  if (t[3]) {
    if (h < 1 || h > 12) return null;
    const pm = t[3].toUpperCase() === "PM";
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
  }
  if (h > 23 || +t[2] > 59) return null;
  return `${date}T${pad(h)}:${t[2]}`;
}

function parseDate(v: string): { start: string; end?: string } | null {
  const parts = v.split(/\s+→\s+|\s+->\s+/);
  const start = parseOneDate(parts[0]);
  if (!start) return null;
  if (parts.length === 2) {
    const end = parseOneDate(parts[1]);
    // "December 14, 2026 3:00 PM → 5:00 PM"
    const endTime = !end && /^\d{1,2}:\d{2}/.test(parts[1]) ? parseOneDate(`${parts[0].split(/\s+\d{1,2}:/)[0]} ${parts[1]}`) : null;
    if (end || endTime) return { start, end: (end ?? endTime)! };
    return null;
  }
  return parts.length === 1 ? { start } : null;
}

const URL_RE = /^https?:\/\/\S+$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function options(names: string[]): SelectOption[] {
  return names.map((name, i) => ({ id: newId(), name, color: COLORS[i % COLORS.length] }));
}

/** Fallback status colors for Markdown exports: To-do gray, In progress blue, Complete green. */
const STATUS_COLOR = { todo: "default", in_progress: "blue", complete: "green" } as const;
function statusOption(name: string): SelectOption {
  const group = statusGroupOf({ id: "", name, color: "default" });
  return { id: newId(), name, color: STATUS_COLOR[group], group };
}

/** Guess a type from text values (CSV, and HTML formulas / rollups / custom-icon properties). */
function inferType(name: string, values: string[]): Omit<PropertyDef, "id" | "name"> {
  if (COMPUTED.test(name) || values.length === 0) return { type: "text" };
  // Numeric coercion would drop the prefix of a phone number or a padded ID.
  if (/^(?:phone|telephone|mobile|cell)(?: number)?$/i.test(name) && values.every(v => /^\+?[\d ().-]+$/.test(v) && /\d/.test(v)))
    return { type: "phone" };
  if (values.some(v => /^[+-]?0\d+$/.test(v))) return { type: "text" };
  if (values.every((v) => parseBool(v) !== null)) return { type: "checkbox" };
  const nums = values.map(parseNum);
  if (nums.every(Boolean)) {
    const formats = new Set(nums.map((n) => n!.format));
    return { type: "number", numberFormat: formats.size === 1 ? [...formats][0] : "number" };
  }
  if (values.every((v) => parseDate(v))) return { type: "date" };
  if (values.every((v) => URL_RE.test(v))) return { type: "url" };
  if (values.every((v) => EMAIL_RE.test(v))) return { type: "email" };

  const shortToken = (t: string) => t.length <= 50 && t.split(/\s+/).length <= 6;
  const hasComma = values.some((v) => v.includes(","));
  if (hasComma) {
    const tokens = values.flatMap(splitMulti);
    const distinct = [...new Set(tokens)];
    if (
      tokens.every(shortToken) &&
      distinct.length <= 60 &&
      (distinct.length < tokens.length || MULTI_HINT.test(name) || SELECT_HINT.test(name))
    )
      return { type: "multi_select", options: options(distinct) };
    return { type: "text" };
  }
  const distinct = [...new Set(values)];
  // Markdown exports don't say which columns are Status properties: a "Status" column becomes one.
  if (/^status$/i.test(name.trim()) && values.every(shortToken) && distinct.length <= 25)
    return { type: "status", options: distinct.map(statusOption) };
  if (values.every(shortToken) && distinct.length <= 25 && (distinct.length < values.length || SELECT_HINT.test(name))) {
    if (MULTI_HINT.test(name)) return { type: "multi_select", options: options(distinct) };
    return { type: "select", options: options(distinct) };
  }
  return { type: "text" };
}

function convertText(prop: PropertyDef, raw: string): PropValue {
  const v = cleanCell(raw);
  switch (prop.type) {
    case "checkbox":
      return parseBool(v) ?? false;
    case "number":
      return v ? (parseNum(v)?.value ?? null) : null;
    case "date":
      return v ? parseDate(v) : null;
    case "select":
    case "status":
      return v ? optionId(prop, v) : null;
    case "multi_select":
      return splitMulti(v).map((t) => optionId(prop, t));
    default:
      return v;
  }
}

function optionId(prop: PropertyDef, name: string, color?: SelectColor | null) {
  const hit = prop.options!.find((o) => o.name === name);
  if (hit) return hit.id;
  if (prop.type === "status" && !color) {
    const st = statusOption(name);
    prop.options!.push(st);
    return st.id;
  }
  const o: SelectOption = { id: newId(), name, color: color ?? COLORS[prop.options!.length % COLORS.length] };
  prop.options!.push(o);
  return o.id;
}

type Plan = { def: Omit<PropertyDef, "id" | "name">; convert: (c: Cell) => PropValue | undefined };

function userMatcher(users: User[]) {
  const byKey = new Map<string, string | null>();
  const add = (k: string, id: string) => {
    const key = k.trim().toLowerCase();
    if (!key) return;
    byKey.set(key, byKey.has(key) && byKey.get(key) !== id ? null : id); // null = ambiguous
  };
  for (const u of users) {
    add(u.name, u.id);
    add(u.email, u.id);
  }
  return (name: string) => byKey.get(name.trim().toLowerCase()) ?? null;
}

/** Relation targets of a cell: [{title, node?}] */
function relationItems(ctx: Ctx, c: Cell): { title: string; node: TNode | null }[] | null {
  const resolve = (ref: string) => {
    const t = resolveHref(ctx, ref, c.base);
    return t && "node" in t ? t.node : null;
  };
  if (c.links?.length) return c.links.map((l) => ({ title: l.title || safeDecode(l.href), node: resolve(l.href) }));
  const items = parseRelationCell(c.text);
  return items ? items.map((i) => ({ title: i.title, node: resolve(i.ref) })) : null;
}

// Even when the column icon is missing or customized, HTML cells can carry
// stronger type information than their visible text (e.g. a "Yes" tag).
function structuredType(name: string, cells: Cell[]) {
  if (!cells.length) return null;
  if (cells.some(c => c.checked !== undefined)) return "checkbox";
  if (cells.some(c => c.people?.length)) return "person";
  if (cells.some(c => c.options?.length)) {
    if (cells.some(c => c.status)) return "status";
    return MULTI_HINT.test(name) || cells.some(c => (c.options?.length ?? 0) > 1) ? "multi_select" : "select";
  }
  const onlyLinks = (pattern: RegExp) =>
    cells.every(c => c.links?.length === 1 && c.links[0].title === c.text && pattern.test(c.links[0].href));
  if (onlyLinks(/^mailto:/i)) return "email";
  if (onlyLinks(/^tel:/i)) return "phone_number";
  if (/^(?:url|website|site|link)$/i.test(name) && onlyLinks(URL_RE)) return "url";
  return null;
}

/** A URL, email or phone property needs the destination, even when the link has a custom label. */
function linkValue(c: Cell, type: "url" | "email" | "phone_number") {
  const text = c.text.trim();
  const href = c.links?.length === 1 ? c.links[0].href.trim() : "";
  if (type === "url" && URL_RE.test(href)) return href;
  if (type === "email" && /^mailto:/i.test(href)) return safeDecode(href.slice(7).split(/[?#]/)[0]) || text;
  if (type === "phone_number" && /^tel:/i.test(href)) {
    const number = safeDecode(href.slice(4));
    if (number && number.replace(/[^+\d]/g, "") !== text.replace(/[^+\d]/g, "")) return number;
  }
  return text;
}

function planColumn(ctx: Ctx, dbNode: TNode, col: Column, cells: (Cell | undefined)[]): Plan {
  const present = cells.filter((c): c is Cell => !!c && (c.text.trim() !== "" || !!c.links?.length || c.checked !== undefined));
  const texts = present.map((c) => cleanCell(c.text)).filter((t) => t !== "");
  const rowTypes = dbNode.rows.map((r) => r.cellTypes?.[col.name]).filter(Boolean) as string[];
  // An explicit row type is stronger evidence than a customizable header icon.
  const t = rowTypes[0] ?? col.notionType ?? structuredType(col.name, present);
  const where = `${dbNode.title} › ${col.name}`;
  if ((t === "date" || !t) && texts.some(value => /\((?:UTC|GMT)[^)]*\)|T\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d)$/.test(value) && parseDate(value))) {
    ctx.warnings.push(`${where}: dates keep the displayed time without the original time zone.`);
  }
  const asText: Plan = {
    def: { type: "text" },
    convert: c => c.text.trim() || c.links?.[0]?.href || (c.checked === undefined ? "" : String(c.checked)),
  };
  const unsupported = () => {
    ctx.warnings.push(`${where}: some values did not match the ${t} format. The column was kept as text.`);
    return asText;
  };

  if (t === "created_time" || t === "last_edited_time" || t === "created_by" || t === "last_edited_by") return asText;
  if (!t && COMPUTED.test(col.name)) return asText;
  if (!present.length && (t === "person" || (!t && dbNode.hex && PERSON_HINT.test(col.name))))
    return { def: { type: "person" }, convert: () => [] };
  if (!present.length && !t && dbNode.hex && /^status$/i.test(col.name))
    return { def: { type: "status", options: [] }, convert: () => null };

  // Keep file labels in the table and attach the actual files to the row.
  // Never download a remote file or guess which of two same-named files to use.
  if (t === "file" || t === "files" || (!t && ctx.notion && /^(?:files?(?: & media)?|attachments?)$/i.test(col.name))) {
    let attached = false;
    for (const row of dbNode.rows) {
      const c = row.cells?.[col.name];
      if (!c) continue;
      const local = (href: string) => {
        const target = resolveHref(ctx, href, c.base);
        return target && "file" in target ? target.file : null;
      };
      const whole = !c.links && local(c.text.trim());
      const files = whole ? [whole] : (c.links?.map(link => link.href) ?? c.text.split(/,\s+/)).map(local);
      for (const file of files) {
        if (!file) continue;
        (row.propertyFiles ??= new Set()).add(file);
        attached = true;
      }
    }
    if (attached) ctx.warnings.push(`${where}: files were attached to their row pages. The column contains text.`);
    return {
      def: { type: "text" },
      convert: c => c.links?.map(({ title, href }) =>
        URL_RE.test(href) && title && title !== href ? `${title} (${href})` : title || href
      ).join(", ") || c.text,
    };
  }

  // Relations: real links when every target is a row of one imported database.
  if (t === "relation" || (!t && present.length && present.every((c) =>
    (parseRelationCell(c.text)?.length ?? 0) > 0 || (c.links?.length && relationItems(ctx, c)?.every(i => i.node?.isRow))))) {
    const all = present.map((c) => relationItems(ctx, c) ?? []);
    const targets = new Set<TNode>();
    let found = 0;
    let missing = all.filter(items => !items.length).length;
    for (const items of all)
      for (const it of items) {
        if (it.node?.isRow && it.node.db) targets.add(it.node.db), found++;
        else missing++;
      }
    if (found && targets.size === 1) {
      const target = [...targets][0];
      if (missing) ctx.warnings.push(`${where}: ${missing} related page(s) are not in the export and were left out`);
      return {
        def: { type: "relation", relationDatabaseId: target.id },
        convert: (c) => {
          const ids = (relationItems(ctx, c) ?? []).filter((i) => i.node?.db === target).map((i) => i.node!.id);
          return [...new Set(ids)];
        },
      };
    }
    if (found && targets.size > 1) ctx.warnings.push(`${where}: relation points at several databases, kept as text`);
    if (!found) ctx.warnings.push(`${where}: no related rows could be matched. The column was kept as text.`);
    return { def: { type: "text" }, convert: (c) => (relationItems(ctx, c) ?? []).map((i) => i.title).join(", ") || cleanCell(c.text) };
  }

  // People: workspace users matched by name or email.
  const names = (c: Cell) => c.people ?? splitMulti(c.text);
  if (t === "person" || (!t && texts.length)) {
    const match = userMatcher(ctx.users);
    const all = present.flatMap(names);
    const unmatched = [...new Set(all.filter((n) => !match(n)))];
    if (all.length && unmatched.length === 0)
      return { def: { type: "person" }, convert: (c) => [...new Set(names(c).map((n) => match(n)!))] };
    // A person column (by type, or by a name like "Owner") whose people aren't all users here: keep text.
    if (t === "person" || (PERSON_HINT.test(col.name) && !texts.every((v) => EMAIL_RE.test(v)))) {
      if (all.length)
        ctx.warnings.push(`${where}: kept as text; no workspace user named ${unmatched.slice(0, 5).map((n) => `"${n}"`).join(", ")}`);
      return { def: { type: "text" }, convert: (c) => names(c).join(", ") };
    }
  }

  switch (t) {
    case "title":
    case "text":
    case "place":
      return asText;
    case "checkbox":
      if (present.some(c => c.checked === undefined && parseBool(c.text) === null)) return unsupported();
      return { def: { type: "checkbox" }, convert: (c) => c.checked ?? parseBool(c.text) ?? false };
    case "url":
    case "email":
    case "phone_number":
      if (t === "url" && present.some(c => {
        const url = linkValue(c, "url");
        return !url || (/^[a-z][\w+.-]*:/i.test(url) && !URL_RE.test(url));
      })) return unsupported();
      return {
        def: { type: t === "phone_number" ? "phone" : t },
        convert: c => linkValue(c, t),
      };
    case "date":
      if (present.some(c => !parseDate(c.text.trim()))) return unsupported();
      return { def: { type: "date" }, convert: (c) => (c.text.trim() ? parseDate(c.text) : null) };
    case "number": {
      const nums = present.map(c => parseNum(c.text)).filter((n): n is Num => !!n);
      if (nums.length !== present.length) return unsupported();
      const formats = new Set(nums.map((n) => n.format));
      const currencies = new Set(nums.map((n) => n.currency).filter(Boolean));
      if (currencies.size) ctx.warnings.push(`${where}: ${[...currencies].join(", ")} amounts imported as plain numbers`);
      return {
        def: { type: "number", numberFormat: formats.size === 1 ? [...formats][0] : "number" },
        convert: (c) => (c.text.trim() ? (parseNum(c.text)?.value ?? null) : null),
      };
    }
    case "select":
    case "status":
    case "multi_select": {
      const def: PropertyDef = { id: "", name: "", type: t === "status" ? "status" : t, options: [] };
      const conv = (c: Cell) => {
        const opts = c.options ?? (t === "multi_select" ? splitMulti(c.text) : [c.text.trim()]).filter(Boolean).map((name) => ({ name, color: null }));
        const ids = opts.map((o) => optionId(def, o.name, o.color));
        return t === "multi_select" ? ids : (ids[0] ?? null);
      };
      present.forEach(conv); // options in first-seen order, with colors from the export
      if (def.type === "status") def.options = withStatusGroups(def.options!);
      return { def: { type: def.type, options: def.options }, convert: conv };
    }
  }

  // CSV columns, formulas, rollups and properties with custom icons: infer from values.
  if (t === "formula" || t === "rollup") {
    ctx.warnings.push(`${where}: only the exported ${t} results are available. They won't recalculate.`);
    if (present.length && present.every(c => c.checked !== undefined))
      return { def: { type: "checkbox" }, convert: c => c.checked ?? false };
    const inferred = inferType("", texts);
    if (inferred.type === "select" || inferred.type === "multi_select") return asText;
    return planFromInferred(inferred, texts);
  }
  return planFromInferred(inferType(col.name, texts), texts);
}

function planFromInferred(def: Omit<PropertyDef, "id" | "name">, _texts: string[]): Plan {
  const full = { id: "", name: "", ...def } as PropertyDef;
  return {
    def,
    convert: (c) => {
      if (full.type === "checkbox" && c.checked !== undefined) return c.checked;
      return convertText(full, c.text);
    },
  };
}

function finalizeDatabase(ctx: Ctx, dbNode: TNode) {
  const columns = dbNode.columns ?? [{ name: "Name", notionType: "title" }];
  // A filtered table or a workspace CSV can omit properties still present in row headers.
  const known = new Set(columns.map(c => c.name));
  for (const row of dbNode.rows) for (const name of Object.keys(row.cellTypes ?? {})) {
    if (!known.has(name)) {
      columns.push({ name, notionType: null });
      known.add(name);
    }
  }
  const props: PropertyDef[] = [{ id: TITLE_PROP_ID, name: columns[0].name, type: "text" }];
  const plans: { def: PropertyDef; convert: Plan["convert"]; name: string }[] = [];
  for (let i = 1; i < columns.length; i++) {
    const col = columns[i];
    const plan = planColumn(ctx, dbNode, col, dbNode.rows.map((r) => r.cells?.[col.name]));
    const def = { id: newId(), name: col.name, ...plan.def } as PropertyDef;
    props.push(def);
    plans.push({ def, convert: plan.convert, name: col.name });
  }
  for (const r of dbNode.rows) {
    const values: Record<string, PropValue> = {};
    for (const p of plans) {
      const c = r.cells?.[p.name];
      if (!c) continue;
      const v = p.convert(c);
      if (v !== undefined) values[p.def.id] = v;
    }
    r.props = values;
  }
  // Options may have been added while converting; the defs share the arrays.
  dbNode.properties = props;
}

function importedSchema(ctx: Ctx, node: TNode) {
  const schema = defaultSchema(node.id, node.properties);
  for (const { name, dir } of node.sorts ?? []) {
    const property = schema.properties.find(p => p.name === name);
    if (property) schema.views[0].sorts.push({ propId: property.id, dir });
    else ctx.warnings.push(`${node.title}: the sort column "${name}" was missing.`);
  }
  const statuses = schema.properties.filter(p => p.type === "status");
  if (!node.linked || statuses.length !== 1) return schema;
  const [status] = statuses;
  // A saved view isn't included in HTML or CSV. Make an editable alternative
  // alongside the table, without claiming to know the original view or its filters.
  schema.views.push({ ...defaultView("board", "By status"), groupBy: status.id });
  const options = status.options ??= [];
  const defaults = defaultStatusOptions().filter(d => !options.some(o => statusGroupOf(o) === d.group));
  options.push(...defaults);
  const added = defaults.length ? ` Added default status options: ${defaults.map(o => o.name).join(", ")}.` : "";
  ctx.warnings.push(`${node.title}: Literacy created a new board grouped by "${status.name}" for the linked view.${added}`);
  return schema;
}

// ---------------------------------------------------------------- links and content

type Target = { node: TNode } | { file: string } | null;

function resolveHref(ctx: Ctx, href: string, fromFile: string | undefined): Target {
  if (!href) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) {
    if (/^https?:\/\/([\w-]+\.)*notion\.(so|site|com)\//i.test(href)) {
      const hex = hexFrom(href.split(/[?#]/)[0]);
      const node = hex ? ctx.byHex.get(hex) : undefined;
      if (node) return { node };
    }
    return null;
  }
  const clean = href.replace(/[?#].*$/, "");
  if (!clean) return null;
  const baseDir = fromFile ? path.posix.dirname(fromFile) : "";
  for (const candidate of [safeDecode(clean), clean]) {
    const p = normPath(path.posix.normalize(path.posix.join(baseDir === "." ? "" : baseDir, candidate)));
    const node = ctx.byPath.get(p);
    if (node) return { node };
    if (ctx.files.has(p)) {
      if (!TEXT_EXT.has(ext(p))) return { file: p };
    }
  }
  const e = ext(clean);
  if (TEXT_EXT.has(e)) {
    const hex = hexFrom(path.posix.basename(safeDecode(clean)));
    const node = hex ? ctx.byHex.get(hex) : undefined;
    // A missing companion CSV has the same ID as the page that links to it.
    if (node && node.file !== fromFile) return { node };
  }
  return null;
}

async function uploadUrl(ctx: Ctx, file: string, page: string): Promise<string | null> {
  const cached = ctx.uploads.get(file);
  if (cached) {
    cached.pages.add(page);
    return `/uploads/${cached.name}`;
  }
  const entry = ctx.files.get(file);
  if (!entry) return null;
  const suffix = ext(file);
  const name = newId() + (/^\.[a-z0-9_-]{1,32}$/.test(suffix) ? suffix : "");
  const dest = path.join(UPLOAD_DIR, name);
  await stageUpload(dest, entry.size, () => entry.copyTo(dest));
  // Recorded with the pages, in the import's transaction.
  const stored = await storeUpload(name);
  const url = `/uploads/${name}`;
  ctx.uploads.set(file, { ...stored, pages: new Set([page]), originalName: entry.originalName });
  ctx.attachments++;
  return url;
}

/** Page icon / cover reference -> stored value (emoji, uploaded file URL, or external URL). */
async function resolveImage(ctx: Ctx, page: string, ref: { href: string; from: string }): Promise<string | null> {
  if (/^https?:\/\//i.test(ref.href)) return ref.href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref.href)) return null;
  const t = resolveHref(ctx, ref.href, ref.from);
  return t && "file" in t ? uploadUrl(ctx, t.file, page) : null;
}

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif", ".heic", ".ico"]);
const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".m4v"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac"]);
const MEDIA_BLOCKS = new Set(["image", "file", "video", "audio"]);

function linkText(content: any): string {
  if (!Array.isArray(content)) return "";
  return content.map((c: any) => (c.type === "text" ? c.text : "")).join("");
}

type PageCtx = { node: TNode; childIds: Set<string>; placed: Set<string> };

async function convertInline(ctx: Ctx, pc: PageCtx, content: any): Promise<any> {
  if (!content) return content;
  if (content.type === "tableContent") {
    for (const row of content.rows ?? []) {
      for (const cell of row.cells ?? []) {
        if (Array.isArray(cell)) {
          const conv = await convertInline(ctx, pc, cell);
          cell.splice(0, cell.length, ...conv);
        } else if (cell?.content) cell.content = await convertInline(ctx, pc, cell.content);
      }
    }
    return content;
  }
  if (!Array.isArray(content)) return content;
  const out: any[] = [];
  for (const c of content) {
    if (c.type !== "link") {
      out.push(c);
      continue;
    }
    const t = resolveHref(ctx, c.href, pc.node.file);
    if (t && "node" in t) {
      out.push({ type: "pageMention", props: { pageId: t.node.id } });
    } else if (t && "file" in t) {
      const url = await uploadUrl(ctx, t.file, pc.node.id);
      out.push(url ? { ...c, href: url } : c);
    } else {
      if (isBrokenLocal(c.href)) ctx.warnings.push(`${label(pc.node)}: link not found: ${safeDecode(c.href)}`);
      out.push(c);
    }
  }
  return out;
}

function isBrokenLocal(href: string) {
  return !!href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("#") && !href.startsWith("/") && !href.startsWith("//");
}

function label(n: TNode) {
  return n.file ?? n.title;
}

/** If a paragraph is only one link (plus whitespace), return it. */
function soleLink(b: AnyBlock): any | null {
  if (b.type !== "paragraph" || !Array.isArray(b.content) || b.children?.length) return null;
  const links = b.content.filter((c: any) => c.type === "link");
  if (links.length !== 1) return null;
  const others = b.content.filter((c: any) => c.type !== "link");
  if (others.some((c: any) => c.type !== "text" || c.text.trim() !== "")) return null;
  return links[0];
}

function mediaBlockFor(file: string, url: string, name: string): AnyBlock {
  const e = ext(file);
  const type = IMAGE_EXT.has(e) ? "image" : VIDEO_EXT.has(e) ? "video" : AUDIO_EXT.has(e) ? "audio" : "file";
  return { type, props: { url, name: name || path.posix.basename(file) } };
}

async function convertBlocks(ctx: Ctx, pc: PageCtx, blocks: AnyBlock[]): Promise<AnyBlock[]> {
  const out: AnyBlock[] = [];
  for (const b of blocks) {
    if (b.type === "page" && b.props?.pageId) {
      pc.placed.add(b.props.pageId);
      out.push(b);
      continue;
    }
    const link = soleLink(b);
    if (link) {
      const t = resolveHref(ctx, link.href, pc.node.file);
      if (t && "node" in t && t.node.linked && ctx.childLinks.has(b) && pc.placed.has(t.node.id)) continue;
      if (t && "node" in t && pc.childIds.has(t.node.id) && !pc.placed.has(t.node.id)) {
        pc.placed.add(t.node.id);
        out.push({ type: "page", props: { pageId: t.node.id } });
        continue;
      }
      if (t && "file" in t) {
        const url = await uploadUrl(ctx, t.file, pc.node.id);
        if (url) {
          out.push(mediaBlockFor(t.file, url, linkText(link.content)));
          continue;
        }
      }
    }
    if (MEDIA_BLOCKS.has(b.type) && typeof b.props?.url === "string" && b.props.url) {
      const t = resolveHref(ctx, b.props.url, pc.node.file);
      if (t && "file" in t) {
        const url = await uploadUrl(ctx, t.file, pc.node.id);
        if (url) b.props = { ...b.props, url };
      } else if (!t && isBrokenLocal(b.props.url)) {
        ctx.warnings.push(`${label(pc.node)}: attachment not found: ${safeDecode(b.props.url)}`);
      }
    }
    if (b.content) b.content = await convertInline(ctx, pc, b.content);
    if (b.children?.length) b.children = await convertBlocks(ctx, pc, b.children);
    out.push(b);
  }
  return out;
}

// Notion exports callouts as "<aside>💡 text</aside>" HTML blocks.
// Scan lines once instead of an anchored lazy regex, which is quadratic on unclosed tags.
function extractCallouts(body: string): { md: string; callouts: string[] } {
  const callouts: string[] = [];
  const out: string[] = [];
  const lines = body.split("\n");
  const startRe = /^[ \t]*<aside>(.*)$/;
  const endRe = /^(.*)<\/aside>[ \t]*\r?$/;
  let pending: string[] | null = null;
  let innerParts: string[] = [];
  for (const line of lines) {
    if (pending) {
      const end = endRe.exec(line);
      if (end) {
        innerParts.push(end[1]);
        callouts.push(innerParts.join("\n"));
        out.push(`\n\nLITCALLOUT${callouts.length - 1}XX\n\n`);
        pending = null;
        innerParts = [];
      } else {
        pending.push(line);
        innerParts.push(line);
      }
      continue;
    }
    const start = startRe.exec(line);
    if (!start) {
      out.push(line);
      continue;
    }
    const end = endRe.exec(start[1]);
    if (end) {
      callouts.push(end[1]);
      out.push(`\n\nLITCALLOUT${callouts.length - 1}XX\n\n`);
    } else {
      pending = [line];
      innerParts = [start[1]];
    }
  }
  if (pending) out.push(...pending);
  return { md: out.join("\n"), callouts };
}
const EMOJI_RE = /^\s*((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:️|‍(?:\p{Extended_Pictographic})|\p{Emoji_Modifier}|\p{Regional_Indicator})*)\s*/u;

// Notion writes display equations on their own lines and inline TeX between
// single dollar signs. Work only on text runs so code, links and prices stay literal.
function notionMath(blocks: AnyBlock[]) {
  for (const block of blocks) {
    if (block.children?.length) notionMath(block.children);
    if (!Array.isArray(block.content) || block.type === "codeBlock") continue;
    const [first] = block.content;
    if (block.type === "paragraph" && block.content.length === 1 && first.type === "text" && !first.styles?.code) {
      const display = /^\$\$\n([\s\S]+)\n\$\$$/.exec(first.text);
      if (display) {
        block.type = "equation";
        block.props = { expression: display[1] };
        delete block.content;
        continue;
      }
    }
    block.content = block.content.flatMap((run: any) => {
      if (run.type !== "text" || run.styles?.code || !run.text.includes("$")) return [run];
      const out = [];
      let offset = 0;
      for (const match of run.text.matchAll(/(?<![\\$])\$(?!\s)([^$\n]+?)(?<![\s\\])\$(?![\d$])/g)) {
        if (match.index > offset) out.push({ ...run, text: run.text.slice(offset, match.index) });
        out.push({ type: "inlineEquation", props: { expression: match[1] } });
        offset = match.index + match[0].length;
      }
      if (!offset) return [run];
      if (offset < run.text.length) out.push({ ...run, text: run.text.slice(offset) });
      return out;
    });
  }
}

async function parseBody(body: string, notion: boolean): Promise<AnyBlock[]> {
  const { md, callouts } = extractCallouts(body);
  const blocks = await markdownToBlocks(md);
  if (notion && body.includes("$")) notionMath(blocks);
  if (!callouts.length) return blocks;
  const out: AnyBlock[] = [];
  for (const b of blocks) {
    const m = b.type === "paragraph" ? /^LITCALLOUT(\d+)XX$/.exec(linkText(b.content).trim()) : null;
    if (!m || callouts[+m[1]] === undefined) {
      out.push(b);
      continue;
    }
    // Drop Notion's custom icon <img>, then take a leading emoji as the callout icon.
    let inner = callouts[+m[1]].replace(/^\s*<img[^>]*>\s*/i, "");
    const e = EMOJI_RE.exec(inner);
    const emoji = e ? e[1] : "💡";
    if (e) inner = inner.slice(e[0].length);
    const innerBlocks = inner.trim() ? await markdownToBlocks(inner.trim()) : [];
    if (notion && inner.includes("$")) notionMath(innerBlocks);
    const first = innerBlocks[0];
    const firstInline = first && first.type === "paragraph" && Array.isArray(first.content);
    out.push({
      type: "callout",
      props: { emoji },
      content: firstInline ? first.content : [],
      children: firstInline ? innerBlocks.slice(1) : innerBlocks,
    });
  }
  return out;
}

/** Order children by where the parent's body links them, then by title. */
function sortChildren(ctx: Ctx, node: TNode) {
  if (node.children.length < 2) return;
  const hrefs: string[] = [...(node.links ?? [])];
  if (node.body) {
    const re = /\]\(\s*<?([^)\s>]+)>?\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(node.body))) hrefs.push(m[1]);
  }
  const order = new Map<string, number>();
  let i = 0;
  // Inline databases sit where their block is.
  const walk = (bs: AnyBlock[]) =>
    bs.forEach((b) => {
      if (b.type === "page" && b.props?.pageId && !order.has(b.props.pageId)) order.set(b.props.pageId, i++);
      if (b.children) walk(b.children);
    });
  if (node.blocks) walk(node.blocks);
  for (const href of hrefs) {
    const t = resolveHref(ctx, href, node.file);
    if (t && "node" in t && !order.has(t.node.id)) order.set(t.node.id, i++);
  }
  node.children.sort((a, b) => {
    const oa = order.get(a.id) ?? Infinity;
    const ob = order.get(b.id) ?? Infinity;
    return oa !== ob ? oa - ob : a.title.localeCompare(b.title, undefined, { numeric: true });
  });
}

// ---------------------------------------------------------------- storing

/**
 * The Yjs state to store for blocks, and the blocks as they read back from it (what search and
 * links are computed from, as for a page saved in the editor). The state is taken before reading
 * back, so anything the read-back drops stays in the stored state.
 */
function storedContent(blocks: AnyBlock[]): { state: Buffer; blocks: AnyBlock[] } {
  const doc = editor.blocksToYDoc(blocks, DOC_FRAGMENT);
  try {
    const update = checkedState(doc);
    const state = Buffer.from(update.buffer, update.byteOffset, update.byteLength);
    return { state, blocks: editor.yDocToBlocks(doc, DOC_FRAGMENT) };
  } finally {
    doc.destroy();
  }
}

/** PostgreSQL text cannot hold NUL characters (exports sometimes have them): drop them (see cleanText). */
function clean<T extends string | null>(v: T): T {
  return (typeof v === "string" ? cleanText(v) : v) as T;
}

/** Rows per bulk statement, and about how much data (bytes) one statement carries at most. */
const BULK_ROWS = 5000;
const BULK_BYTES = 8 * 1024 * 1024;
/**
 * The import's statements may each run this long, at least (on a busy server, one with 8 MB of
 * search text can take seconds). A longer limit set for the server is kept.
 */
const IMPORT_STATEMENT_TIMEOUT_MS = 5 * 60_000;
/** Search keeps at most this much of a title, as indexPage does (PostgreSQL's tsvector is limited to 1 MB). */
const SEARCH_TITLE_MAX = 10_000;

/**
 * Insert many rows with a few statements: `sql` reads one array parameter per column
 * ($1..$n, from `columns`) with unnest(), then any `extra` parameters ($n+1...). Rows go in
 * order, in chunks of at most BULK_ROWS rows and about BULK_BYTES.
 */
async function bulk<T>(rows: T[], sql: string, columns: ((r: T) => unknown)[], extra: unknown[] = [], size?: (r: T) => number) {
  let i = 0;
  while (i < rows.length) {
    let j = i;
    let bytes = 0;
    while (j < rows.length && j - i < BULK_ROWS && (j === i || bytes < BULK_BYTES)) {
      bytes += size ? size(rows[j]) : 0;
      j++;
    }
    const chunk = rows.slice(i, j);
    await q.run(sql, [...columns.map((f) => chunk.map(f)), ...extra]);
    i = j;
  }
}

/** Whether a page exists: true or false, or null when the database cannot tell. */
async function pageExists(id: string): Promise<boolean | null> {
  try {
    return (await q.value("SELECT 1 FROM pages WHERE id = $1", [id])) !== null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- run

/** Import from a file on disk (or a buffer, written to a temp file first). */
export async function runImport(
  source: string | Buffer,
  fileName: string,
  userId: string,
  isPrivate: boolean,
  workspaceId = DEFAULT_WORKSPACE,
): Promise<ImportResult> {
  const job: Job = {
    tmpDir: await fs.promises.mkdtemp(path.join(os.tmpdir(), "literacy-import-")),
    zips: [], parts: 0, directories: new Set(), entries: 0, expandedBytes: 0, directoryBytes: 0,
  };
  try {
    let file = source as string;
    if (Buffer.isBuffer(source)) {
      file = path.join(job.tmpDir, "upload");
      await stageUpload(file, source.length, () => fs.promises.writeFile(file, source));
    }
    return await importFile(job, file, fileName, userId, isPrivate, workspaceId);
  } finally {
    await Promise.all(job.zips.map((z) => z.close()));
    await fs.promises.rm(job.tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function importFile(
  job: Job,
  file: string,
  fileName: string,
  userId: string,
  isPrivate: boolean,
  workspaceId: string,
): Promise<ImportResult> {
  const warnings: string[] = [];
  const files: FileMap = new Map();
  const lower = fileName.toLowerCase();
  const { size } = await fs.promises.stat(file);
  const head = Buffer.alloc(4);
  const fh = await fs.promises.open(file, "r");
  try {
    await fh.read(head, 0, 4, 0);
  } finally {
    await fh.close();
  }
  const isZip = lower.endsWith(".zip") || (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03);
  if (isZip) {
    try {
      await collectZip(job, file, files, warnings);
    } catch (e: any) {
      if (e instanceof ImportLimitError || lowSpace(e)) throw e;
      throw new Error(`Could not read the zip file: ${e?.message ?? e}`);
    }
  } else if (/\.(md|markdown|txt|csv|html?)$/i.test(lower)) {
    const name = lower.endsWith(".txt") ? fileName.replace(/\.txt$/i, ".md") : fileName;
    files.set(normPath(path.posix.basename(name.replace(/\\/g, "/"))), diskEntry(file, size, fileName));
  } else {
    throw new Error("Unsupported file. Upload an export .zip, or a Markdown, HTML or CSV file.");
  }
  if (!files.size && !job.directories.size) throw new Error("The file is empty.");

  // Check the whole batch, including standalone uploads, before reading any
  // text. Binary files stay on disk.
  let textBytes = 0;
  for (const [p, entry] of files) {
    if (!TEXT_EXT.has(ext(p))) continue;
    if (entry.size > MAX_TEXT_FILE) throw new ImportLimitError("Each text, Markdown, HTML or CSV file must be at most 8 MiB.");
    textBytes += entry.size;
    if (textBytes > MAX_TEXT_TOTAL) throw new ImportLimitError("Combined text, Markdown, HTML and CSV files exceed 64 MiB.");
  }
  const texts = new Map<string, string>();
  for (const [p, entry] of files) {
    if (!TEXT_EXT.has(ext(p))) continue;
    try {
      texts.set(p, (await entry.read()).toString("utf8"));
    } catch (e: any) {
      if (e instanceof ImportLimitError || lowSpace(e)) throw e;
      warnings.push(`Could not read ${p}: ${e?.message ?? e}`);
    }
  }

  const fromNotion = [...files.keys()].some(p =>
    p.split("/").some(seg => HEX_RE.test(seg.replace(/(?:_all)?\.(md|csv|html?)$/i, ""))));
  const ctx: Ctx = {
    files,
    texts,
    dirs: indexDirs([...files.keys(), ...job.directories]),
    childDirs: new Map(),
    dirOwners: new Map(),
    linkedViews: [],
    inlineTables: new Map(),
    childLinks: new WeakSet(),
    notion: fromNotion,
    warnings,
    rows: 0,
    byPath: new Map(),
    byHex: new Map(),
    uploads: new Map(),
    attachments: 0,
    claimed: new Set(),
    users: await listUsers(workspaceId),
    workspaceId,
    userId,
  };

  indexChildDirs(ctx);
  // Notion's export index ("index.html" with the workspace tree) is not a page.
  for (const p of texts.keys()) {
    if (path.posix.basename(p) === "index.html" && /Workspace details|<title>\s*Export-/i.test(texts.get(p)!.slice(0, 2000)))
      ctx.claimed.add(p);
  }
  if (fromNotion) ctx.claimed.add("index.html");

  // Unwrap single wrapper folders ("Export-1234/").
  let rootDir = "";
  for (;;) {
    const e = ctx.dirs.get(rootDir)!;
    if (e.files.some(f => !ctx.claimed.has(f)) || e.dirs.size !== 1) break;
    const [only] = e.dirs;
    if (!fromNotion || !/^(?:export[-_ ].*|private & shared)$/i.test(path.posix.basename(only))) break;
    rootDir = only;
  }

  const top = buildDir(ctx, rootDir);
  const rootFiles = ctx.dirs.get(rootDir)!.files.filter(f => !TEXT_EXT.has(ext(f)));
  if (!top.length && !rootFiles.length) throw new Error("Nothing to import.");
  let root: TNode;
  if (top.length === 1 && !rootFiles.length) root = top[0];
  else {
    const wrapper = rootDir ? splitName(path.posix.basename(rootDir)).title : "";
    const zipTitle =
      wrapper && !/^export[-_ ]/i.test(wrapper) ? wrapper : fileName.replace(/\.(zip|md|markdown|csv|html?)$/i, "").trim();
    root = makeNode("folder", fromNotion || !zipTitle ? "Imported pages" : zipTitle, null);
    root.dir = rootDir;
    root.children = top;
  }

  let all: TNode[] = [];
  const counts = { pages: 0, databases: 0, rows: 0 };
  const walk = (n: TNode, fn: (n: TNode) => void) => {
    fn(n);
    n.rows.forEach((r) => walk(r, fn));
    n.children.forEach((c) => walk(c, fn));
  };
  const collect = () => {
    all = [];
    walk(root, (n) => {
      all.push(n);
      n.children.forEach((c) => (c.parent = n));
      n.rows.forEach((r) => (r.parent = n));
    });
  };
  collect();
  if (dropLinkedViews(ctx, all).size) collect();
  for (const view of ctx.linkedViews) {
    const target = resolveHref(ctx, view.href, view.from);
    if (target && "node" in target && target.node.kind === "database") target.node.linked = true;
    else warnings.push(`${view.from}: the linked database was not found in this export.`);
  }
  if (fromNotion && all.some(n => n.kind === "database")) {
    warnings.push("Notion exports can omit relations, unused options and saved views. For missing relations, try exporting the databases together from their parent page as HTML.");
  }
  for (const n of all) if (n.kind === "database") finalizeDatabase(ctx, n);
  for (const n of all) sortChildren(ctx, n);

  // Set once every statement ran: an error after that came from COMMIT.
  let committing = false;
  try {
    // Icons and covers (HTML exports): emoji as is, files uploaded, Notion-hosted images by URL.
    const icons = new Map<string, string | null>();
    const covers = new Map<string, string | null>();
    for (const n of all) {
      if (n.icon) {
        const icon = "emoji" in n.icon ? n.icon.emoji : await resolveImage(ctx, n.id, n.icon);
        if (!icon) warnings.push(`${n.title}: the page icon could not be found in the export.`);
        icons.set(n.id, icon);
      }
      if (n.cover) {
        const cover = await resolveImage(ctx, n.id, n.cover);
        if (!cover) warnings.push(`${n.title}: the page cover could not be found in the export.`);
        covers.set(n.id, cover);
      }
    }

    // ---- content, converted in memory (no database access)
    const saved = new Map<string, { state: Buffer; blocks: AnyBlock[] }>();
    for (const n of all) {
      if (n.kind === "database") continue;
      const pc: PageCtx = { node: n, childIds: new Set(n.children.map((c) => c.id)), placed: new Set() };
      let blocks: AnyBlock[] = [];
      try {
        if (n.blocks?.length) blocks = await convertBlocks(ctx, pc, n.blocks);
        else if (n.body && n.body.trim()) blocks = await convertBlocks(ctx, pc, await parseBody(n.body, fromNotion));
      } catch (e: any) {
        if (e instanceof StorageError || e instanceof ImportLimitError || lowSpace(e)) throw e;
        warnings.push(`${label(n)}: could not convert content (${e?.message ?? e})`);
        blocks = [];
      }
      n.blocks = undefined;
      n.body = undefined;
      for (const file of n.propertyFiles ?? []) {
        if (ctx.uploads.get(file)?.pages.has(n.id)) continue;
        try {
          const url = await uploadUrl(ctx, file, n.id);
          if (url) blocks.push(mediaBlockFor(file, url, path.posix.basename(file)));
        } catch (e: any) {
          if (e instanceof StorageError || e instanceof ImportLimitError || lowSpace(e)) throw e;
          warnings.push(`Could not attach ${file} to ${n.title}: ${e.message}`);
        }
      }
      if (!blocks.length) continue;
      try {
        saved.set(n.id, storedContent(blocks));
      } catch (e: any) {
        if (e instanceof DocumentLimitError) throw e;
        warnings.push(`${label(n)}: could not save content (${e?.message ?? e})`);
      }
    }

    // Resolve references first. Loose files need their own visible blocks, even
    // when the archive contained no Markdown. Reuse the same upload for links.
    for (const n of all) {
      if (n.dir === undefined) continue;
      const files = ctx.dirs.get(n.dir)!.files.filter(f => {
        if (TEXT_EXT.has(ext(f))) return false;
        const uploaded = ctx.uploads.get(f);
        // A plain folder is a destination in its own right, even when a
        // different note embeds the file. Never add a second copy to that note.
        return !uploaded || (!fromNotion && !!n.dir && n.kind !== "database" && !uploaded.pages.has(n.id));
      });
      if (!files.length) continue;
      const owner = n.kind === "database" ? makeNode("folder", "Attachments", null) : n;
      const extra: AnyBlock[] = [];
      for (const file of files) {
        try {
          const url = await uploadUrl(ctx, file, owner.id);
          if (url) extra.push({ type: "file", props: { url, name: path.posix.basename(file) } });
        } catch (e: any) {
          if (e instanceof StorageError || e instanceof ImportLimitError || lowSpace(e)) throw e;
          warnings.push(`Could not import ${file}: ${e.message}`);
        }
      }
      if (!extra.length) continue;
      if (owner !== n) n.children.push(owner);
      saved.set(owner.id, storedContent([...(saved.get(owner.id)?.blocks ?? []), ...extra]));
    }
    // Exporters put referenced media in support directories. Do not create
    // empty pages for those, or an extra wrapper around a single-page export.
    if (fromNotion) {
      for (const n of all.slice().reverse()) {
        n.children = n.children.filter(c => {
          if (c.kind !== "folder" || c.children.length || saved.has(c.id) || !c.dir) return true;
          const dir = ctx.dirs.get(c.dir)!;
          return !dir.files.length && !dir.dirs.size;
        });
      }
    }
    if (root.dir === rootDir && !saved.has(root.id) && root.children.length === 1) root = root.children[0];
    collect();

    // Every page with its parent and position (rows first, then sub-pages, as listed).
    // The root's position is set last, in the transaction.
    type Row = { n: TNode; parent: TNode | null; position: number | null };
    const rows: Row[] = [];
    const place = (n: TNode, parent: TNode | null, position: number | null) => {
      rows.push({ n, parent, position });
      if (n.kind === "database") counts.databases++;
      else if (n.isRow) counts.rows++;
      else counts.pages++;
      n.rows.forEach((r, i) => place(r, n, i + 1));
      n.children.forEach((c, i) => place(c, n, n.rows.length + i + 1));
    };
    place(root, null, null);

    // Links and search text, as contentStored() would find them (search text leaves page
    // mentions out, so it needs no titles).
    await prefetchNames([...saved.values()].map((c) => c.blocks));
    const links: { from: string; to: string }[] = [];
    for (const [id, c] of saved) for (const to of new Set(blocksToLinks(c.blocks))) if (to !== id) links.push({ from: id, to });
    const search = all.map((n) => {
      const c = saved.get(n.id);
      return {
        id: n.id,
        title: clean(n.title).slice(0, SEARCH_TITLE_MAX),
        body: c ? clean(blocksToTextLoaded(c.blocks).slice(0, SEARCH_BODY_MAX)) : "",
      };
    });

    // ---- write everything in one transaction: all of it or nothing
    const now = Date.now();
    await tx(async () => {
      committing = false;
      // The client waits a little longer than the database's limit.
      setQueryTimeout(IMPORT_STATEMENT_TIMEOUT_MS + 30_000);
      await q.run(
        `SELECT set_config('statement_timeout', $1, true) FROM pg_settings
         WHERE name = 'statement_timeout' AND setting::int BETWEEN 1 AND $2 - 1`,
        [String(IMPORT_STATEMENT_TIMEOUT_MS), IMPORT_STATEMENT_TIMEOUT_MS],
      );
      // Membership can change during a large upload. Keep the grant valid through commit.
      if (!(await q.value(
        "SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 AND role IN ('owner','member') FOR SHARE",
        [workspaceId, userId],
      ))) throw new Error("You no longer have permission to import into this workspace.");

      // Parents come before their children, so each chunk only refers to pages already inserted
      // (within one statement the order would not matter: foreign keys are checked at its end).
      await bulk(
        rows,
        `INSERT INTO pages (id, workspace_id, parent_id, kind, database_id, title, icon, cover, props, is_private, position,
           created_by, updated_by, created_at, updated_at)
         SELECT id, $11, parent_id, kind, database_id, title, icon, cover, props::jsonb, is_private, position, $12, $12, $13, $13
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::bool[], $10::float8[])
           AS t(id, parent_id, kind, database_id, title, icon, cover, props, is_private, position)`,
        [
          (r) => r.n.id,
          (r) => r.parent?.id ?? null,
          (r) => (r.n.kind === "database" ? "database" : "page"),
          (r) => (r.n.isRow ? r.parent!.id : null),
          (r) => clean(r.n.title),
          (r) => clean(icons.get(r.n.id) ?? null),
          (r) => clean(covers.get(r.n.id) ?? null),
          (r) => json(r.n.props ?? {}),
          (r) => (r.parent ? false : isPrivate),
          (r) => r.position ?? 0, // the root: set at the end
        ],
        [workspaceId, userId, now],
        (r) => r.n.title.length + JSON.stringify(r.n.props ?? {}).length,
      );

      // A new top-level page: open to the workspace, or private to the person importing (as insertPage).
      if (!isPrivate || userId) {
        await q.run(
          `INSERT INTO page_permissions (page_id, principal_type, principal_id, level, created_by, created_at)
           VALUES ($1, $2, $3, 'full', $4, $5)`,
          [root.id, isPrivate ? "user" : "workspace", isPrivate ? userId : workspaceId, userId, now],
        );
      }

      const databases = all.filter((n) => n.kind === "database").map((n) => importedSchema(ctx, n));
      await bulk(
        databases,
        `INSERT INTO databases (page_id, properties, views)
         SELECT page_id, properties::jsonb, views::jsonb FROM unnest($1::text[], $2::text[], $3::text[]) AS t(page_id, properties, views)`,
        [(d) => d.pageId, (d) => json(d.properties), (d) => json(d.views)],
      );

      const docs = [...saved].map(([id, c]) => ({ id, state: c.state }));
      await bulk(
        docs,
        "INSERT INTO docs (page_id, state) SELECT * FROM unnest($1::text[], $2::bytea[])",
        [(d) => d.id, (d) => d.state],
        [],
        (d) => d.state.byteLength * 2,
      );

      await bulk(
        [...ctx.uploads.values()],
        `INSERT INTO uploads (name, workspace_id, page_id, created_by, created_at, object_key, byte_size, original_name, import_pages)
         SELECT name, $6, pages->>0, $7, $8, key, bytes, original_name,
                CASE WHEN jsonb_array_length(pages)>1 THEN ARRAY(SELECT jsonb_array_elements_text(pages)) END
         FROM unnest($1::text[], $2::text[], $3::bigint[], $4::jsonb[], $5::text[]) AS t(name, key, bytes, pages, original_name)`,
        [(f) => f.name, (f) => f.object_key, (f) => f.byte_size, (f) => JSON.stringify([...f.pages]), (f) => f.originalName],
        [workspaceId, userId, now],
      );

      await bulk(
        links,
        "INSERT INTO links (source_id, target_id) SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT DO NOTHING",
        [(l) => l.from, (l) => l.to],
      );

      await bulk(
        search,
        `INSERT INTO search (page_id, workspace_id, title, body)
         SELECT page_id, $4, title, body FROM unnest($1::text[], $2::text[], $3::text[]) AS t(page_id, title, body)
         ON CONFLICT (page_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, title = EXCLUDED.title, body = EXCLUDED.body`,
        [(r) => r.id, (r) => r.title, (r) => r.body],
        [workspaceId],
        (r) => r.title.length + r.body.length,
      );

      // Last, the import's top page goes after the other top-level pages. Imports and new
      // top-level pages take turns for the next position (as in insertPage). Holding that lock
      // only from here to the commit, the import does not keep them waiting while it writes.
      await lock("position", `top:${workspaceId}`);
      await q.run(
        `UPDATE pages SET position = COALESCE((SELECT MAX(position) FROM pages
           WHERE parent_id IS NULL AND workspace_id = $2 AND id <> $1), 0) + 1
         WHERE id = $1`,
        [root.id, workspaceId],
      );
      committing = true;
    });
  } catch (e) {
    // Remove the files this import copied into the uploads folder, unless its pages may have
    // been saved: an error from COMMIT (a lost connection, say) can come after the commit.
    if (!committing || (await pageExists(root.id)) === false) {
      for (const file of ctx.uploads.values()) await removeUpload(file).catch(() => console.warn("[storage] Import cleanup failed"));
    }
    throw e;
  }

  emit({ type: "tree", workspaceId });
  for (const n of all) if (n.kind === "database") emit({ type: "database", id: n.id });
  // A big import can change the tables' size many times over. Refresh the planner's statistics
  // now rather than at autovacuum's next round, so the first sidebar loads and searches after it
  // get good plans. In the background: the import's answer does not wait for it.
  if (all.length >= ANALYZE_AFTER) {
    void q.run("ANALYZE pages, search, docs, links, page_permissions").catch((e) => console.error("import: analyze failed", e.message));
  }

  const MAX_WARNINGS = 200;
  const shown = warnings.length > MAX_WARNINGS ? [...warnings.slice(0, MAX_WARNINGS), `…and ${warnings.length - MAX_WARNINGS} more`] : warnings;
  return { rootId: root.id, ...counts, attachments: ctx.attachments, warnings: shown };
}
