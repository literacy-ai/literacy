import { stageUpload } from "../uploadSpace.ts";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { blocksToLinks, blocksToTextLoaded, checkedState, docBlocks, indexPage, saveDocState, setLinks } from "../content.ts";
import { createOwnedWorkspace, json, MAX_OWNED, newId, q, setPermission, tx, UPLOAD_DIR, uploadOwner } from "../db.ts";
import { emit } from "../events.ts";
import { originalFilename, removeUpload, storeUpload, type StoredFile } from "../storage.ts";
import { saveSchema } from "./databases.ts";
import { baseline } from "./inbox.ts";
import type { Zip } from "./import.ts";
import { check, fileName, limits, manifest, parseJSON, References, type ArchivedPage, type Manifest } from "./workspaceArchive.ts";

// Only the on-device worker has exclusive access to its store at startup.
// Keep one link to each pending attachment until the transaction commits.
const staging = process.env.LITERACY_DESKTOP_KEY && !process.env.LITERACY_UPLOAD_S3_BUCKET
  ? path.join(UPLOAD_DIR, ".workspace-imports") : null;

async function inspectFile(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** After PostgreSQL recovery and before accepting requests. Do not sweep
 * unregistered uploads. Only remove a matching, uncommitted hard link. */
export async function recoverWorkspaceImports() {
  if (!staging || !(await inspectFile(staging))?.isDirectory()) return;
  const names = (await fs.readdir(staging)).filter(name => fileName.test(name));
  if (!names.length) return;
  const owned = new Set(await q.values<string>("SELECT name FROM uploads WHERE name = ANY($1::text[])", [names]));
  for (const name of names) {
    const tmp = path.join(staging, name);
    const dest = path.join(UPLOAD_DIR, name);
    const staged = await inspectFile(tmp);
    if (!staged?.isFile()) continue;
    const target = await inspectFile(dest);
    if (target) {
      if (!target.isFile() || !staged.ino || staged.nlink < 2n || staged.dev !== target.dev || staged.ino !== target.ino) continue;
      if (!owned.has(name)) await fs.unlink(dest);
    } else if (owned.has(name)) continue; // Preserve a possible recovery copy.
    await fs.unlink(tmp);
  }
}

function orderedPages(archive: Manifest, refs: References) {
  const byId = new Map(archive.pages.map(p => [p.id, p]));
  const visiting = new Set<string>();
  const depths = new Map<string, number>();
  const ordered: ArchivedPage[] = [];
  function visit(p: ArchivedPage, depth: number): number {
    check(depth < 500 && !visiting.has(p.id), "Invalid workspace page hierarchy.");
    if (depths.has(p.id)) return depths.get(p.id)!;
    visiting.add(p.id);
    const parent = p.parentId && byId.get(p.parentId);
    check(!p.parentId || parent, "Missing parent page.");
    const level = parent ? visit(parent, depth + 1) + 1 : 1;
    check(level <= 500 && (!parent || parent.deletedAt === null || p.deletedAt !== null));
    check(!p.databaseId || (parent && p.databaseId === parent.id && parent.kind === "database"));
    check((p.kind === "database") === !!p.database);
    if (p.database) refs.database(p);
    depths.set(p.id, level);
    visiting.delete(p.id);
    ordered.push(p);
    return level;
  }
  for (const p of archive.pages) visit(p, 0);
  return ordered;
}

// Only exact, declared paths are read. Never extract filenames from the ZIP
// onto the destination filesystem. Budget the whole archive before staging.
async function inspect(zip: Zip) {
  const entries = new Map(zip.items.map(it => [it.name, it]));
  check(entries.size === zip.items.length && entries.size <= limits.entries);
  let jsonBytes = 0, uploadBytes = 0;
  function take(name: string, max: number) {
    const entry = entries.get(name);
    check(entry && entry.size <= max, "Missing or oversized entry in Literacy workspace.");
    entries.delete(name);
    if (!name.startsWith("attachments/")) {
      jsonBytes += entry.size;
      check(jsonBytes <= limits.json);
    }
    return entry;
  }
  const raw = parseJSON(await zip.read(take("workspace.json", limits.manifest)));
  check(raw?.format === "literacy", "This file is not a Literacy workspace.");
  check(raw.version === 1, "Unsupported Literacy workspace version. Check for updates and try again.");
  const archive = manifest.parse(raw);
  const docs = new Map<string, Zip["items"][number]>();
  for (const p of archive.pages) {
    if (p.document) {
      check(!docs.has(p.id));
      docs.set(p.id, take("documents/" + p.id + ".json", limits.document));
    }
    for (const v of p.history) {
      check(!docs.has(v.id));
      docs.set(v.id, take("history/" + v.id + ".json", limits.document));
    }
  }
  const files = archive.attachments.map(f => {
    const entry = take("attachments/" + f.name, f.size);
    uploadBytes += f.size;
    check(entry.size === f.size && uploadBytes <= limits.uploads);
    return entry;
  });
  check(!entries.size, "Unexpected files in Literacy workspace.");
  return { archive, files, docs };
}

export async function restoreWorkspace(zip: Zip, user: string, current: string) {
  const { archive, files, docs } = await inspect(zip);
  const refs = new References(archive, user);
  const pages = orderedPages(archive, refs);
  const actor = (id: string | null) => id && refs.person(id);
  const page = (id: string | null) => id && refs.target(id);
  const read = async (id: string) => refs.readDocument(parseJSON(await zip.read(docs.get(id)!)));
  const uploaded: StoredFile[] = [];
  const pending = new Set<string>();
  if (staging && files.length) {
    await fs.mkdir(staging, { recursive: true, mode: 0o700 });
    check((await inspectFile(staging))?.isDirectory(), "Local import storage is unavailable.");
  }
  const dir = staging ?? await fs.mkdtemp(path.join(os.tmpdir(), "literacy-restore-"));
  let workspaceId: string;
  try {
    for (const [i, entry] of files.entries()) {
      const f = archive.attachments[i];
      check(f.pages.every(id => refs.pages.has(id)));
      const name = refs.files.get(f.name)!;
      const tmp = path.join(dir, staging ? name : "attachment");
      const dest = path.join(UPLOAD_DIR, name);
      await stageUpload(tmp, entry.size, async () => {
        if (staging) await fs.writeFile(tmp, "", { flag: "wx" });
        await zip.copyTo(entry, tmp);
      });
      const copy = () => stageUpload(dest, entry.size, () => fs.copyFile(tmp, dest, constants.COPYFILE_EXCL));
      if (staging) {
        pending.add(name);
        try {
          await fs.link(tmp, dest);
        } catch (err) {
          // Keep the ordinary copy path on filesystems without hard links.
          if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
          await copy();
        }
      } else await copy();
      uploaded.push(await storeUpload(name));
    }

    // No externally visible workspace until the last document and its index
    // are ready. Storage writes stay outside this retryable transaction.
    workspaceId = await tx(async () => {
      check(await q.value(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2
        AND role IN ('owner', 'member') FOR SHARE`, [current, user]), "Workspace membership changed.");
      const ws = await createOwnedWorkspace(user, archive.name, archive.icon);
      check(ws, "You already own " + MAX_OWNED + " workspaces.");
      // The archived workspace level (full for a shared top-level page without one). Narrower
      // general access keeps the restorer at full.
      const general = async (id: string, level: NonNullable<ArchivedPage["general"]>) => {
        await setPermission(id, "workspace", ws, level, user);
        if (level !== "full") await setPermission(id, "user", user, "full", user);
      };
      for (const p of pages) {
        const id = refs.target(p.id);
        await q.run(
          `INSERT INTO pages (id, workspace_id, parent_id, database_id, kind, title, icon, cover, props, is_template,
           is_private, full_width, small_text, locked, font, position, created_by, updated_by, created_at, updated_at, deleted_at, sharing_unlinked)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
          [id, ws, page(p.parentId), page(p.databaseId), p.kind, p.title, p.icon && refs.url(p.icon), p.cover && refs.url(p.cover),
            json(refs.row(p)), p.isTemplate, p.isPrivate, p.fullWidth, p.smallText, p.locked, p.font, p.position,
            actor(p.createdBy), actor(p.updatedBy), p.createdAt, p.updatedAt, p.deletedAt, !!p.parentId && !!p.restricted],
        );
        if (!p.parentId || p.restricted || p.isPrivate) {
          if (p.isPrivate || p.restricted) {
            await setPermission(id, "user", user, "full", user);
            if (p.parentId) await setPermission(id, "workspace", ws, p.general ?? "none", user);
          } else await general(id, p.general && p.general !== "none" ? p.general : "full");
        } else if (p.general) await general(id, p.general);
        if (p.favorite !== null)
          await q.run("INSERT INTO favorites (user_id, page_id, position) VALUES ($1,$2,$3)", [user, id, p.favorite]);
        const db = refs.databases.get(p.id);
        if (db) await saveSchema(db);
        if (p.document) {
          const doc = await read(p.id);
          try {
            await saveDocState(id, doc);
            await baseline(id, doc);
            const blocks = docBlocks(doc);
            await indexPage(id, blocksToTextLoaded(blocks));
            await setLinks(id, blocksToLinks(blocks));
          } finally {
            doc.destroy();
          }
        } else await indexPage(id, "");
        for (const version of p.history) {
          const doc = await read(version.id);
          try {
            await q.run("INSERT INTO snapshots (id,page_id,state,created_at,created_by) VALUES ($1,$2,$3,$4,$5)",
              [newId(), id, Buffer.from(checkedState(doc)), version.createdAt, actor(version.createdBy)]);
          } finally {
            doc.destroy();
          }
        }
      }
      for (const [i, f] of archive.attachments.entries()) {
        const file = uploaded[i];
        const ids = f.pages.map(refs.target);
        await q.run(
          `INSERT INTO uploads (name, workspace_id, page_id, import_pages, created_by, created_at, object_key, byte_size, original_name, content_type)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [file.name, ws, ids[0] ?? null, ids.length > 1 ? ids : null, actor(f.createdBy), f.createdAt,
            file.object_key, file.byte_size, originalFilename(f.originalName ?? ""), f.contentType ?? null],
        );
      }
      return ws;
    });
  } catch (error) {
    // If the connection broke during COMMIT, only delete confirmed orphans.
    for (const file of uploaded) {
      try {
        if (!(await uploadOwner(file.name))) await removeUpload(file);
      } catch {
        pending.delete(file.name); // Leave the link for verification at next startup.
        console.warn("[storage] Could not verify cleanup after workspace import");
      }
    }
    throw error;
  } finally {
    if (staging) {
      for (const name of pending) await fs.unlink(path.join(staging, name)).catch(() => {});
    } else await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  emit({ type: "workspaces", userId: user });
  const rows = pages.filter(p => p.databaseId).length;
  const databases = refs.databases.size;
  return {
    workspaceId, workspaceName: archive.name, pages: pages.length - rows - databases, rows, databases,
    attachments: uploaded.length, warnings: refs.missing ? ["Some links point outside this copy and are unavailable."] : [],
  };
}
