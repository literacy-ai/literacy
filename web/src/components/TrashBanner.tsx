import { useState } from "react";
import { api, queryClient } from "../lib/api";
import { forgetPage } from "../lib/undo";
import { closeDeletedPage } from "../lib/pageTabs";
import { ConfirmDialog } from "./ConfirmDialog";
import { DELETE_CONFIRM, restoreFromTrash, useTrashRetention } from "./TrashPanel";
import { toast } from "./Toast";

const DAY = 86_400_000;

/** The red banner on a page that is in Trash: when it goes for good, Restore page, Delete from Trash. */
export function TrashBanner({ pageId, deletedAt, canDelete }: { pageId: string; deletedAt: number | null; canDelete: boolean }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const days = useTrashRetention();
  const left = days && deletedAt ? Math.max(1, Math.ceil((deletedAt + days * DAY - Date.now()) / DAY)) : null;
  return (
    <div className="lit-deleted-banner">
      <span>
        This page is in Trash.{left ? ` It will automatically be deleted in ${left} day${left === 1 ? "" : "s"}.` : ""}
      </span>
      {canDelete && (
        <>
          <button className="lit-banner-btn" onClick={() => void restoreFromTrash(pageId)}>
            Restore page
          </button>
          <button className="lit-banner-btn" onClick={() => setConfirm(true)}>
            Delete from Trash
          </button>
        </>
      )}
      {confirm && (
        <ConfirmDialog
          message={DELETE_CONFIRM}
          confirmLabel="Yes. Delete this page"
          busy={busy}
          onCancel={() => setConfirm(false)}
          onConfirm={async () => {
            setBusy(true);
            try {
              await api(`pages/${pageId}/permanent`, { method: "DELETE" });
              queryClient.invalidateQueries();
              forgetPage(pageId);
              closeDeletedPage(pageId);
            } catch (e) {
              toast((e as Error).message);
              setBusy(false);
              setConfirm(false);
            }
          }}
        />
      )}
    </div>
  );
}
