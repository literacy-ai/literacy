import fs from "node:fs";
import { fileURLToPath } from "node:url";

// Keep schema checks usable by the recovery CLI before an app database exists.
export const migrationsDir = fileURLToPath(new URL("./migrations/", import.meta.url));
export const migrationFiles = fs.readdirSync(migrationsDir).filter(name => /^\d+_.+\.sql$/.test(name)).sort();
const known = new Set(migrationFiles.map(name => name.slice(0, -4)));

export function supportedSchema(versions: Iterable<string>) {
  for (const version of versions) if (!known.has(version)) return false;
  return true;
}

export const incompatibleSchema = "Database contains migrations unknown to this version of Literacy. Use the matching or a newer app image.";
