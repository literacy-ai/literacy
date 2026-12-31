import { currentWorkspaceId, pageUrl } from "../../lib/api";

export const PAGE_DRAG = "application/x-literacy-page";

// The transferable text and custom MIME type alone are untrusted. Only a row
// in this window's access-filtered sidebar can start a page reference drag.
let active: { id: string; row: HTMLElement; workspace: string | null; stop: () => void } | undefined;

export function startPageDrag(data: DataTransfer, id: string, row: HTMLElement) {
  active?.stop();
  data.effectAllowed = "copyMove";
  data.setData(PAGE_DRAG, id);
  data.setData("text/plain", pageUrl(id));
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    active = undefined;
  };
  active = { id, row, workspace: currentWorkspaceId(), stop };
  window.addEventListener("dragend", stop, { capture: true, signal: controller.signal });
  window.addEventListener("drop", stop, { signal: controller.signal });
}

export function sidebarPage() {
  if (active?.row.isConnected && active.workspace === currentWorkspaceId()) return active.id;
}
