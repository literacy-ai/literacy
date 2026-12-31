// Reset (drop and create empty) or drop e2e test databases on the E2E_DATABASE_URL server.
// The Playwright web servers run it before they start.
//
//   npx tsx tests/e2e/reset-db.mts <name>...          reset each database
//   npx tsx tests/e2e/reset-db.mts --drop <name>...   drop each database
import { adminUrl, dropDatabase, resetDatabase } from "./pg.ts";

const args = process.argv.slice(2);
const drop = args.includes("--drop");
const names = args.filter((a) => a !== "--drop");
if (!names.length || names.some((n) => n.startsWith("--"))) {
  console.error("Usage: npx tsx tests/e2e/reset-db.mts [--drop] <name>...");
  process.exit(1);
}
try {
  for (const name of names) await (drop ? dropDatabase(name) : resetDatabase(name));
} catch (e) {
  const where = new URL(adminUrl());
  console.error(`Could not ${drop ? "drop" : "reset"} ${names.join(", ")} on ${where.host} (E2E_DATABASE_URL): ${(e as Error).message}`);
  process.exit(1);
}
