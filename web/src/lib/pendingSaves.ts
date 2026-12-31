import { useSyncExternalStore } from "react";
import { hasPendingEdits, onCollabStatus } from "./collab";
import { otherWindowHasDrafts } from "./drafts";
import { onSaveStatus, saving } from "./saveTracker";

// Reload affects only this window. Restart and server changes close every
// window, so include the same account's other desktop drafts too.
export function hasPendingSaves(allWindows = false): boolean {
  return saving() || hasPendingEdits() || (allWindows && otherWindowHasDrafts());
}

export function onPendingSaves(notify: () => void) {
  const stopWrites = onSaveStatus(notify);
  const stopCollab = onCollabStatus(notify);
  return () => {
    stopWrites();
    stopCollab();
  };
}

export function usePendingSaves(allWindows = false) {
  return useSyncExternalStore(onPendingSaves, () => hasPendingSaves(allWindows));
}
