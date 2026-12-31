import { useEscapeToClose } from "../lib/useEscapeToClose";
import { createPortal } from "react-dom";
import { I } from "./Icons";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { api, keys, queryClient } from "../lib/api";
import { PersonAvatar } from "./PersonAvatar";
import { HistoryPreview } from "./HistoryPreview";
import { FilePreview } from "./editor/FilePreview";
import { attachmentClick, type Attachment } from "./editor/attachments";
import { toast } from "./Toast";
import "./history.css";

const HistoryChanges = lazy(() => import("./HistoryChanges"));
const timestamp = (v: Version) => new Date(v.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

type Person = { id: string; name: string; avatar: string | null; color: string };
type Version = { id: string; createdAt: number; author: string | null; by?: Person | null; preview: string };
type VersionContent = { id: string; createdAt: number; blocks: unknown[] };

// Versions are added while editing (at most every 10 minutes), by agent edits and by every restore (which
// refreshes the list itself): a list from a moment ago is current.
const historyQuery = (pageId: string) => ({
  queryKey: ["history", pageId],
  queryFn: () => api<Version[]>(`pages/${pageId}/history`),
  staleTime: 2_000,
});

// A version never changes once saved.
const versionQuery = (pageId: string, id: string) => ({
  queryKey: ["history", pageId, id],
  queryFn: () => api<VersionContent>(`pages/${pageId}/history/${id}`),
  staleTime: Infinity,
});

/** Start loading the versions before the dialog opens (the menu item is pointed at). */
export function prefetchHistory(pageId: string) {
  void queryClient
    .fetchQuery(historyQuery(pageId))
    // The newest version is the one the dialog shows first.
    .then((list) => (list[0] ? queryClient.prefetchQuery(versionQuery(pageId, list[0].id)) : undefined))
    .catch(() => {});
}

/** Gray bars of a text's line widths, in the layout's own line heights. */
const PREVIEW_LINES = [46, 92, 84, 96, 71, 0, 88, 64];
const ITEM_BARS = [138, 104, 126];

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** "Today", "Yesterday", or the date ("December 12, 2026"). */
export function dayLabel(t: number, now = Date.now()) {
  const days = Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return new Date(t).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
}

/** Versions (newest first) under the day they were saved. */
function byDay(list: Version[]) {
  const groups: { label: string; versions: Version[] }[] = [];
  for (const v of list) {
    const label = dayLabel(v.createdAt);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.versions.push(v);
    else groups.push({ label, versions: [v] });
  }
  return groups;
}

function Bones() {
  return (
    <div className="lit-history-text lit-history-bones" role="status" aria-label="Loading versions">
      {PREVIEW_LINES.map((w, i) => (
        <div key={i}>{w > 0 ? <span className="lit-history-bone" style={{ width: `${w}%` }} /> : " "}</div>
      ))}
    </div>
  );
}

type HistoryPage = { pageId: string; locked?: boolean };

export function HistoryButton({ pageId, locked, className = "lit-icon-btn" }: HistoryPage & { className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={className} title="Version history" aria-label="Version history" aria-haspopup="dialog"
        onClick={() => setOpen(true)} onPointerEnter={() => prefetchHistory(pageId)} onFocus={() => prefetchHistory(pageId)}>
        <I.Clock />
      </button>
      {open && <HistoryDialog pageId={pageId} locked={locked} onClose={() => setOpen(false)} />}
    </>
  );
}

export function HistoryDialog({ pageId, locked, onClose }: HistoryPage & { onClose: () => void }) {
  const { data, isLoading, isError } = useQuery(historyQuery(pageId));
  const [sel, setSel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = data?.find((v) => v.id === sel) ?? data?.[0];
  const content = useQuery({ ...versionQuery(pageId, current?.id ?? ""), enabled: !!current });

  const [file, setFile] = useState<Attachment | null>(null);
  const [changes, setChanges] = useState(false);
  const [from, setFrom] = useState("");
  const earlier = data && current ? data.slice(data.indexOf(current) + 1) : [];
  const base = earlier.find(v => v.id === from) ?? earlier[0];
  const previous = useQuery({ ...versionQuery(pageId, base?.id ?? ""), enabled: changes && !!base });

  const backdrop = useEscapeToClose(onClose);

  const restore = async () => {
    if (!current || locked) return;
    setBusy(true);
    try {
      await api(`pages/${pageId}/history/${current.id}/restore`, { method: "POST" });
      queryClient.invalidateQueries({ queryKey: keys.page(pageId) });
      queryClient.invalidateQueries({ queryKey: ["history", pageId], exact: true });
      toast("Version restored. The previous version is kept in history.");
      onClose();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div ref={backdrop} className="lit-modal-backdrop" onMouseDown={onClose}>
      <div className="lit-modal lit-history" role="dialog" aria-label="Version history" onMouseDown={(e) => e.stopPropagation()}>
        {file && <FilePreview file={file} close={() => setFile(null)} />}
        <div className="lit-history-main">
          {current && (
            <div className="lit-history-toolbar">
              <div className="lit-history-modes" role="group" aria-label="Version display">
                <button aria-pressed={!changes} onClick={() => setChanges(false)}>Preview</button>
                <button aria-pressed={changes} onClick={() => setChanges(true)}>Changes</button>
              </div>
            </div>
          )}
          <div key={`${current?.id}-${changes}`} className="lit-history-preview"
            aria-busy={isLoading || content.isLoading || (changes && previous.isLoading) || undefined}>
            {(isLoading || (current && content.isLoading)) && <Bones />}
            {!isLoading && !current && (
              <div className="lit-empty-note">
                {isError ? "Version history could not be loaded." : "No saved versions yet. Versions are saved every 10 minutes while a page is being edited, and after each agent edit."}
              </div>
            )}
            {current && content.isError && <div className="lit-empty-note">This version could not be loaded.</div>}
            {changes && current && !base && <div className="lit-empty-note">No earlier version to compare.</div>}
            {changes && current && base && (
              <div className="lit-history-comparison">
                <div className="lit-history-range">
                  <select aria-label="Compare from" value={base.id} onChange={e => setFrom(e.target.value)}>
                    {earlier.map(v => <option key={v.id} value={v.id}>{timestamp(v)}</option>)}
                  </select>
                  <span><span aria-hidden>→ </span>{timestamp(current)}</span>
                </div>
                {previous.isError && <div className="lit-empty-note">The earlier version could not be loaded.</div>}
                {content.data && previous.isLoading && <Bones />}
                {content.data && previous.data && (
                  <Suspense fallback={<Bones />}>
                    <HistoryChanges before={previous.data.blocks} after={content.data.blocks} />
                  </Suspense>
                )}
              </div>
            )}
            {!changes && current && content.data && content.data.id === current.id && (
              // The page's own typography (.lit-editor), without being the page's editor.
              <div className="lit-editor lit-history-text" data-version={current.id} onClickCapture={e => attachmentClick(e, setFile)}>
                <HistoryPreview key={current.id} blocks={content.data.blocks} />
              </div>
            )}
          </div>
        </div>
        <div className="lit-history-side">
          <div className="lit-panel-title">Version history</div>
          <div className="lit-history-list">
            {isLoading &&
              ITEM_BARS.map((w, i) => (
                <div key={i} className="lit-history-item lit-history-item-bones" aria-hidden>
                  <div>
                    <span className="lit-history-bone" style={{ width: w }} />
                  </div>
                  <div className="lit-muted lit-small">
                    <span className="lit-history-bone" style={{ width: 72 }} />
                  </div>
                </div>
              ))}
            {data &&
              byDay(data).map((g) => (
                <div key={g.label} className="lit-history-group" role="group" aria-label={g.label}>
                  <div className="lit-history-day">{g.label}</div>
                  {g.versions.map((v) => {
                    const who = v.by ?? (v.author ? { id: "", name: v.author, avatar: null, color: "#999" } : null);
                    return (
                      <button
                        key={v.id}
                        className={`lit-history-item ${current?.id === v.id ? "lit-active" : ""}`}
                        aria-current={current?.id === v.id || undefined}
                        title={timestamp(v)}
                        onClick={() => { setSel(v.id); setFrom(""); }}
                        // Pointing at a version starts loading it.
                        onPointerEnter={() => void queryClient.prefetchQuery(versionQuery(pageId, v.id))}
                      >
                        <div className="lit-history-time">
                          {new Date(v.createdAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
                        </div>
                        {who && (
                          <div className="lit-history-who">
                            <PersonAvatar person={who} size="xs" />
                            <span>{who.name}</span>
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
          </div>
          <div className="lit-history-actions">
            <button className="lit-btn" onClick={onClose} autoFocus>
              Cancel
            </button>
            <button className="lit-btn lit-btn-primary" disabled={!current || busy || locked} title={locked ? "Unlock the page to restore a version" : undefined} onClick={restore}>
              Restore
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
