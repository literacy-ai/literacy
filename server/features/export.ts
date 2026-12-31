// A workspace copy is limited to what the requesting member can read. Build
// it in private scratch space and recheck access before sending any bytes.
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import JSZip from "jszip";
import * as Y from "yjs";
import { accessResolver, atLeast, getWorkspace, isMember, q, rowToPage, tx, type PageRow } from "../db.ts";
import { canDelete } from "../guard.ts";
import { copyForBackup, originalFilename, StorageError, type StoredFile } from "../storage.ts";
import { lowSpace, withUploadSpace } from "../uploadSpace.ts";
import { defaultSchema, getSchema } from "./databases.ts";
import { readDoc } from "./agent/live.ts";
import { PUBLIC_URL } from "./agent/common.ts";
import { fileName, limits, documentJSON, manifest, type ArchivedPage, type Manifest } from "./workspaceArchive.ts";

class TooLarge extends Error {}
let running = false;

async function visible(user: string, ws: string) {
  const can = await accessResolver(user, ws);
  const rows = await q.all<Pick<PageRow, "id" | "database_id" | "deleted_at">>(
    "SELECT id, database_id, deleted_at FROM pages WHERE workspace_id = $1", [ws],
  );
  const pages = new Map<string, boolean>();
  for (const r of rows) {
    const level = can(r.id);
    if (!level || (r.deleted_at !== null && !canDelete({ databaseId: r.database_id }, level))) continue;
    pages.set(r.id, atLeast(level, "edit"));
  }
  return pages;
}

type Upload = StoredFile & { original_name: string | null; content_type: string | null; page_id: string | null; import_pages: string[] | null; created_by: string | null; created_at: number };

async function uploads(ws: string, ids: string[]) {
  return q.all<Upload>(
    `SELECT name, original_name, content_type, object_key, byte_size, page_id, import_pages, created_by, created_at FROM uploads WHERE workspace_id = $1 AND
      (page_id IS NULL OR page_id = ANY($2::text[]) OR import_pages && $2::text[]) LIMIT 20001`, [ws, ids],
  );
}

async function prepare(user: string, ws: string, dir: string, res: Response) {
  const zip = new JSZip();
  let count = 0, jsonBytes = 0, bytes = 0;
  function add(name: string, local: string) {
    if (++count > limits.entries) throw new TooLarge();
    zip.file(name, Readable.from((async function* () { yield* createReadStream(local); })()), { createFolders: false });
  }
  async function write(name: string, data: unknown, max = limits.document) {
    const b = Buffer.from(JSON.stringify(data));
    jsonBytes += b.length;
    if (b.length > max || jsonBytes > limits.json) throw new TooLarge();
    const local = path.join(dir, String(count));
    await withUploadSpace(dir, b.length, () => fs.writeFile(local, b));
    add(name, local);
  }

  // Keep page placement, schemas, snapshots and file ownership consistent
  // even if another session is moving pages while the export runs.
  const { access, archive, files } = await tx(async () => {
    await q.run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const access = await visible(user, ws);
    if (access.size > limits.pages) throw new TooLarge();
    const ids = [...access.keys()];
    const files = await uploads(ws, ids);
    if (files.length > limits.files) throw new TooLarge();
    const { name, icon } = await getWorkspace(ws);
    const archive: Manifest = {
      format: "literacy", version: 1, name, icon, exportedBy: user, origin: PUBLIC_URL, pages: [], attachments: [],
    };
    const pages = await q.all<PageRow & { favorite: number | null; general: ArchivedPage["general"]; sharing_unlinked: boolean }>(
      `SELECT p.*, f.position AS favorite, pp.level AS general
       FROM pages p
       LEFT JOIN favorites f ON f.page_id = p.id AND f.user_id = $3
       LEFT JOIN page_permissions pp ON pp.page_id = p.id AND pp.principal_type = 'workspace' AND pp.principal_id = $1
       WHERE p.workspace_id = $1 AND p.id = ANY($2::text[]) ORDER BY p.position, p.created_at, p.id`, [ws, ids, user],
    );
    const sharedRows = new Set<string>();
    for (const row of pages) {
      if (res.destroyed) throw new Error("Export canceled");
      const { workspaceId: _, ...p } = rowToPage(row);
      // A shared subtree can start below an unreadable parent. Never include
      // its parent's metadata or turn that subtree into a shared root.
      if (p.databaseId && !access.has(p.databaseId)) {
        // A shared row exposes property definitions but not its database's
        // title, views, other rows or files. Give these rows a private table.
        if (!sharedRows.has(p.databaseId)) {
          const source = await getSchema(p.databaseId);
          if (!source) throw new Error("Missing shared row schema");
          const { properties, views } = defaultSchema(p.databaseId, source.properties);
          archive.pages.push({
            id: p.databaseId, parentId: null, databaseId: null, kind: "database", title: "Shared rows",
            icon: null, cover: null, position: p.position, isPrivate: true, isTemplate: false,
            locked: false, fullWidth: false, smallText: false, font: "default", props: {},
            createdAt: p.createdAt, updatedAt: p.updatedAt, createdBy: user, updatedBy: user, deletedAt: null,
            searchHidden: false, favorite: null, restricted: false, database: { properties, views }, document: false, history: [],
          });
          sharedRows.add(p.databaseId);
          if (pages.length + sharedRows.size > limits.pages) throw new TooLarge();
        }
      } else if (p.parentId && !access.has(p.parentId)) {
        p.parentId = null;
        p.isPrivate = true;
      }
      if (!p.parentId && (!row.general || row.general === "none")) p.isPrivate = true;
      const db = p.kind === "database" ? await getSchema(p.id) : null;
      if (p.kind === "database" && !db) throw new Error("Database schema unavailable");
      const doc = await readDoc(p.id);
      const document = doc.share.size > 0;
      if (document) await write("documents/" + p.id + ".json", documentJSON(doc));
      const history = [];
      if (access.get(p.id)) {
        const versions = await q.all<{ id: string; created_at: number; created_by: string | null }>(
          "SELECT id, created_at, created_by FROM snapshots WHERE page_id = $1 ORDER BY created_at DESC, id DESC", [p.id],
        );
        for (const v of versions) {
          const state = await q.value<Buffer>("SELECT state FROM snapshots WHERE id = $1 AND page_id = $2", [v.id, p.id]);
          if (!state) throw new Error("Missing page version");
          const old = new Y.Doc();
          try {
            Y.applyUpdate(old, state);
            await write("history/" + v.id + ".json", documentJSON(old));
          } finally {
            old.destroy();
          }
          history.push({ id: v.id, createdAt: v.created_at, createdBy: v.created_by });
        }
      }
      archive.pages.push({ ...p, searchHidden: false, favorite: row.favorite, restricted: row.sharing_unlinked || row.general === "none",
        general: row.general ?? null, database: db && { properties: db.properties, views: db.views, ...(db.tasks ? { tasks: db.tasks } : {}) }, document, history });
    }
    return { access, archive, files };
  });

  // A filename in an error is private too. Repeat the same access check
  // before returning either a recovery message or the completed archive.
  async function stillAllowed() {
    if (!(await isMember(user, ws))) return false;
    const now = await visible(user, ws);
    if (archive.pages.some(p => access.has(p.id) && (!now.has(p.id) || (p.history.length && !now.get(p.id))))) return false;
    const allowed = new Set((await uploads(ws, [...access.keys()])).map(f => f.name));
    return files.every(f => allowed.has(f.name));
  }
  const denied = () => res.status(403).json({ error: "Workspace access changed. Try exporting again." });

  for (const f of files) {
    if (res.destroyed) return;
    if (!fileName.test(f.name)) throw new Error("Invalid upload name");
    if (bytes + Number(f.byte_size ?? 0) > limits.uploads) throw new TooLarge();
    const local = path.join(dir, f.name);
    try {
      // An upload's size can be unknown. Budget the remaining allowance.
      await withUploadSpace(dir, Number(f.byte_size ?? (limits.uploads - bytes)), () => copyForBackup(f, local));
    } catch (err) {
      const missing = err instanceof StorageError ? err.status === 404 : (err as NodeJS.ErrnoException)?.code === "ENOENT";
      if (!missing && !(err instanceof StorageError)) throw err;
      if (!(await stillAllowed())) return denied();
      const name = originalFilename(f.original_name ?? "") ?? f.name;
      if (missing) return res.status(409).json({ error: `Attachment “${name}” is missing. Restore the file and try exporting again.` });
      return res.status(502).json({ error: `Could not export “${name}”. Check that the attachment is available and try again.` });
    }
    const size = (await fs.stat(local)).size;
    bytes += size;
    if (bytes > limits.uploads) throw new TooLarge();
    add("attachments/" + f.name, local);
    const pages = [...new Set([f.page_id, ...(f.import_pages ?? [])].filter((id): id is string => !!id && access.has(id)))];
    archive.attachments.push({
      name: f.name, originalName: f.original_name ?? undefined, contentType: f.content_type ?? undefined, pages, size, createdAt: f.created_at, createdBy: f.created_by,
    });
  }
  await write("workspace.json", manifest.parse(archive), limits.manifest);
  const output = path.join(dir, "workspace.literacy");
  // The staged files remain on disk while JSZip makes a second, uncompressed
  // copy. Our entry names are at most 61 ASCII bytes, leaving room for headers.
  await withUploadSpace(dir, jsonBytes + bytes + (count + 1) * 256, () =>
    pipeline(zip.generateNodeStream({ streamFiles: true }), createWriteStream(output, { flags: "wx" })));
  if (!(await stillAllowed())) return denied();
  res.attachment("Workspace.literacy");
  res.set("Content-Length", String((await fs.stat(output)).size));
  await pipeline(createReadStream(output), res);
}

export async function exportWorkspace(req: Request, res: Response) {
  res.set("Cache-Control", "private, no-store");
  const user = req.user!.id;
  const ws = req.workspaceId!;
  if (req.authVia !== "session" || !(await isMember(user, ws)))
    return res.status(403).json({ error: "Export requires a signed-in workspace member." });
  if (running) return res.status(409).json({ error: "Another export is running. Try again later." });
  running = true;
  let dir: string | undefined;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "literacy-export-"));
    await prepare(user, ws, dir, res);
  } catch (err) {
    if (err instanceof TooLarge) return res.status(413).json({ error: "This workspace exceeds the portable export limits." });
    if (!res.headersSent && lowSpace(err))
      return res.status(507).json({ error: "Insufficient disk space for this export. Free up storage and try again." });
    if (!res.destroyed) throw err;
  } finally {
    // The client can retry immediately. Cleanup affects only this request's private directory.
    running = false;
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
}
