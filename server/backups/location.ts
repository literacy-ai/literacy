// A restore creates a new pair of database + uploads. One atomic file selects both
// at process start. Never swap either underneath a running collaboration server.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const dataRoot = path.resolve(process.env.DATA_DIR ?? "./data");
export const control = path.join(dataRoot, "backup-control");
const selector = path.join(control, "active");
export const configured = !!process.env.LITERACY_BACKUP_PASSWORD;

export function validSlot(slot: string) {
  if (slot !== "original" && !/^literacy_restore_[a-f0-9]{24}$/.test(slot)) throw new Error("Invalid recovery slot");
  return slot;
}
export function selectedSlot() {
  try {
    return validSlot(fs.readFileSync(selector, "utf8").trim());
  } catch (e: any) {
    if (e.code === "ENOENT") return "original";
    throw e;
  }
}

export function saveControl(name: "active" | "status.json", value: string) {
  fs.mkdirSync(control, { recursive: true, mode: 0o700 });
  const tmp = path.join(control, randomUUID());
  fs.writeFileSync(tmp, value, { mode: 0o600, flush: true });
  fs.renameSync(tmp, path.join(control, name));
}

export function uploadsFor(slot: string) {
  return slot === "original" ? path.join(dataRoot, "uploads") : path.join(dataRoot, "recoveries", validSlot(slot), "uploads");
}

export const activeSlot = selectedSlot();
export function databaseFor(base: string, slot = activeSlot) {
  if (slot === "original") return base;
  const url = new URL(base);
  url.pathname = "/" + validSlot(slot);
  return url.toString();
}
