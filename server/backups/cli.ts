// Independent of migrations, the app pool and HTTP server. Can run with Literacy stopped.
import { activeSlot } from "./location.ts";
import { BackupError, download, exclusive, listSnapshots, selectExisting, snapshotId } from "./engine.ts";
import { refresh, status, message, restore, takeBackup, verify } from "./service.ts";
import fs from "node:fs/promises";
import path from "node:path";
import { requireSpace } from "./space.ts";

const [action = "backup", arg, file] = process.argv.slice(2);
try {
  if (["test", "restore", "download"].includes(action ?? "") && (arg || action !== "test") && !snapshotId.safeParse(arg).success) {
    throw new BackupError("Use the full 64-character snapshot ID from list.");
  }
  switch (action) {
    case "status": {
      const { settings, pending, active, previous, disk, lastBackup, lastTest, errors, snapshots } = status();
      console.log(JSON.stringify({ settings, pending, active, previous, disk, lastBackup, lastTest,
        errors, snapshots: snapshots.length }, null, 2));
      break;
    }
    case "refresh":
      await refresh();
      console.log("Snapshot inventory refreshed.");
      break;
    case "backup":
      await takeBackup();
      console.log("Backup complete.");
      break;
    case "list":
      console.table(await exclusive(listSnapshots));
      break;
    case "test":
      await verify(arg && snapshotId.parse(arg));
      console.log("Integrity check and restore test passed.");
      break;
    case "download":
      if (!file) throw new BackupError("Provide an output filename");
      await exclusive(async () => {
        const reserve = status().settings.reserveGiB;
        await download(
          snapshotId.parse(arg),
          async (src) => {
            requireSpace(reserve, [[path.dirname(path.resolve(file)), (await fs.stat(src)).size]]);
            await fs.copyFile(src, file, fs.constants.COPYFILE_EXCL);
          },
          reserve,
        );
      });
      break;
    case "restore": {
      if (file !== "--confirm") throw new BackupError("Pass --confirm to select this restore");
      const result = await restore(snapshotId.parse(arg));
      console.log(
        `Restored ${result.pages} pages and ${result.files} files to ${result.slot}. Previous slot: ${activeSlot}. Restart the app.`,
      );
      break;
    }
    case "select":
      if (file !== "--confirm") throw new BackupError("Pass --confirm to change slots");
      await exclusive(() => selectExisting(arg));
      console.log("Restart the app. Previous slot:", activeSlot);
      break;
    default:
      console.error("Usage: status | refresh | backup | list | test [id] | download <id> <file> | restore <id> --confirm | select <slot> --confirm");
      process.exitCode = 1;
  }
} catch (e) {
  console.error(message(e));
  process.exitCode = 1;
}
