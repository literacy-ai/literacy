import { setTrashed } from "../lib/pageActions";
import { forgetPage } from "../lib/undo";
import { closeDeletedPages } from "../lib/pageTabs";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, currentWorkspaceId, keys, queryClient } from "../lib/api";
import { openPage, pageLink } from "../lib/router";
import { ConfirmDialog } from "./ConfirmDialog";
import { I, PageIcon } from "./Icons";
import { PersonAvatar } from "./PersonAvatar";
import { ContextMenu, useContextMenu } from "./ContextMenu";
import { MenuItem, Popover, useAnchor } from "./Popover";
import { toast } from "./Toast";
import { isPhone } from "../lib/phone";
import "./trash.css";

type Person = { id: string; name: string; avatar: string | null; color: string };
type Crumb = { id: string; title: string; icon: string | null; kind: string };
type TrashItem = {
  id: string;
  title: string;
  icon: string | null;
  kind: string;
  deletedAt: number;
  path: string;
  /** The pages it is in, outermost first. */
  ancestors?: Crumb[];
  updatedBy?: Person | null;
};

/** How long pages stay in Trash on this server (30 days unless it was changed; 0: forever). */
export function useTrashRetention() {
  return useQuery({
    queryKey: ["trash-retention"],
    queryFn: () => api<{ days: number }>("trash/retention"),
    staleTime: Infinity,
  }).data?.days;
}

/** Describe this server’s retention period. */
export function retentionNote(days: number | undefined) {
  if (days === 0) return "Pages in Trash stay until you delete them.";
  const d = days ?? 30;
  return `Pages in Trash for over ${d} day${d === 1 ? "" : "s"} will be automatically deleted`;
}

/** Restore a trashed page, with a toast that can undo it. */
export async function restoreFromTrash(id: string) {
  await setTrashed(id, false);
}

export const DELETE_CONFIRM = "Are you sure you want to delete this page from Trash?";

export function TrashPanel({ onClose }: { onClose: () => void }) {
  const { data = [], isPending } = useQuery({ queryKey: keys.trash, queryFn: () => api<TrashItem[]>("trash") });
  const context = useContextMenu<TrashItem>();
  const target = context.at?.item;
  const days = useTrashRetention();
  const [q, setQ] = useState("");
  const [confirm, setConfirm] = useState<TrashItem | TrashItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [editors, setEditors] = useState<string[]>([]);
  const [within, setWithin] = useState<string | null>(null);

  // The people and pages the filters offer: those the trashed pages have.
  const people = useMemo(() => {
    const m = new Map<string, Person>();
    for (const i of data) if (i.updatedBy) m.set(i.updatedBy.id, i.updatedBy);
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [data]);
  const places = useMemo(() => {
    const m = new Map<string, Crumb>();
    for (const i of data) for (const a of i.ancestors ?? []) m.set(a.id, a);
    return [...m.values()].sort((a, b) => (a.title || "Untitled").localeCompare(b.title || "Untitled"));
  }, [data]);
  // A filter whose person or page left the list (restored, deleted) no longer applies.
  const activeEditors = editors.filter((id) => people.some((p) => p.id === id));
  const activeWithin = within && places.some((p) => p.id === within) ? within : null;

  const needle = q.trim().toLowerCase();
  const items = data.filter(
    (i) =>
      (i.title || "Untitled").toLowerCase().includes(needle) &&
      (!activeEditors.length || (!!i.updatedBy && activeEditors.includes(i.updatedBy.id))) &&
      (!activeWithin || (i.ancestors ?? []).some((a) => a.id === activeWithin)),
  );

  const filtering = !!(needle || activeEditors.length || activeWithin);
  const destroy = async (selection: TrashItem | TrashItem[]) => {
    if (busy) return;
    const workspace = currentWorkspaceId();
    setBusy(true);
    try {
      let deleted: string[];
      if (Array.isArray(selection)) {
        const items = selection.map(({ id, deletedAt }) => ({ id, deletedAt }));
        deleted = (await api<{ deleted: string[] }>("trash/empty", { body: { items } })).deleted;
      } else {
        await api(`pages/${selection.id}/permanent`, { method: "DELETE" });
        deleted = [selection.id];
      }
      if (workspace !== currentWorkspaceId()) return;
      deleted.forEach(forgetPage);
      closeDeletedPages(deleted);
      if (Array.isArray(selection)) toast(`Permanently deleted ${deleted.length} ${deleted.length === 1 ? "page" : "pages"}`);
    } catch (e) {
      if (workspace === currentWorkspaceId()) toast((e as Error).message);
    } finally {
      if (workspace === currentWorkspaceId()) queryClient.invalidateQueries({ queryKey: keys.trash });
      setBusy(false);
      setConfirm(null);
    }
  };

  return (
    <div className="lit-trash">
      {/* On a phone, focus would open the keyboard over the list. */}
      <input className="lit-input" autoFocus={!isPhone()} placeholder="Search pages in Trash" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="lit-trash-filters">
        <PeopleFilter people={people} value={activeEditors} onChange={setEditors} />
        <PlaceFilter places={places} value={activeWithin} onChange={setWithin} />
        {data.length > 0 && (
          <button
            className="lit-trash-empty"
            disabled={filtering || busy}
            title={filtering ? "Clear search and filters to empty Trash" : undefined}
            onClick={() => setConfirm(data)}
          >
            Empty Trash
          </button>
        )}
      </div>
      <div className="lit-trash-list">
        {/* While the list loads, its space is kept but "No pages in Trash" is not claimed yet. */}
        {items.length === 0 && (
          <div className="lit-empty-note" style={isPending ? { visibility: "hidden" } : undefined}>
            {data.length ? "No matches" : "No pages in Trash"}
          </div>
        )}
        {items.map((i) => (
          <a
            key={i.id}
            className="lit-trash-item lit-trash-open"
            onContextMenu={e => context.open(e, i)}
            {...pageLink(i.id, () => {
              openPage(i.id);
              onClose();
            })}
          >
            <span className="lit-menu-icon">
              <PageIcon icon={i.icon} kind={i.kind} />
            </span>
            <span className="lit-trash-text">
              <span className="lit-trash-title">{i.title || "Untitled"}</span>
              {i.path && <span className="lit-trash-path">{i.path}</span>}
            </span>
            <span
              className="lit-trash-actions"
              onClick={(e) => {
                // The row is a link: its buttons must not open the page.
                e.preventDefault();
                e.stopPropagation();
              }}
            >
              <button className="lit-icon-btn" title="Restore" aria-label="Restore" onClick={() => void restoreFromTrash(i.id)}>
                <I.Restore />
              </button>
              <button className="lit-icon-btn" title="Delete from Trash" aria-label="Delete from Trash" onClick={() => setConfirm(i)}>
                <I.Trash />
              </button>
            </span>
          </a>
        ))}
      </div>
      <div className="lit-trash-foot">{retentionNote(days)}</div>
      {context.at && target && (
        <ContextMenu at={context.at} close={context.close}>
          <MenuItem icon={<I.Page />} label="Open page" onClick={() => { openPage(target.id); onClose(); }} />
          <MenuItem icon={<I.Restore />} label="Restore" onClick={() => void restoreFromTrash(target.id).catch(e => toast(e.message))} />
          <MenuItem icon={<I.Trash />} danger label="Delete from Trash" onClick={() => setConfirm(target)} />
        </ContextMenu>
      )}
      {confirm && (
        <ConfirmDialog
          message={Array.isArray(confirm)
            ? `Permanently delete ${confirm.length === 1 ? "1 item and its" : `${confirm.length} items and their`} subpages for everyone? This can’t be undone.`
            : DELETE_CONFIRM}
          confirmLabel={Array.isArray(confirm) ? "Empty Trash" : "Yes. Delete this page"}
          focusCancel={Array.isArray(confirm)}
          busy={busy}
          onConfirm={() => void destroy(confirm)}
          onCancel={() => { if (!busy) setConfirm(null); }}
        />
      )}
    </div>
  );
}

function Chip({
  label,
  value,
  active,
  onOpen,
  onClear,
}: {
  label: string;
  value?: string;
  active: boolean;
  onOpen: (e: { currentTarget: EventTarget }) => void;
  onClear: () => void;
}) {
  return (
    <span className={`lit-trash-chip ${active ? "lit-active" : ""}`}>
      <button className="lit-trash-chip-main" aria-haspopup="listbox" onClick={onOpen}>
        <span>
          {label}
          {value ? `: ${value}` : ""}
        </span>
        {!active && <I.ChevronDown size={12} />}
      </button>
      {active && (
        <button className="lit-trash-chip-clear" title="Clear filter" aria-label={`Clear ${label} filter`} onClick={onClear}>
          <I.Close size={12} />
        </button>
      )}
    </span>
  );
}

const CheckMark = () => (
  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="m4.5 10.5 3.5 3.5 7.5-8" />
  </svg>
);

function PeopleFilter({ people, value, onChange }: { people: Person[]; value: string[]; onChange: (v: string[]) => void }) {
  const menu = useAnchor();
  const [q, setQ] = useState("");
  const picked = people.filter((p) => value.includes(p.id));
  const shown = people.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <Chip
        label="Last edited by"
        value={picked.length === 1 ? picked[0].name : picked.length ? `${picked.length} people` : undefined}
        active={picked.length > 0}
        onOpen={menu.open}
        onClear={() => onChange([])}
      />
      {menu.anchor && (
        <Popover anchor={menu.anchor} onClose={menu.close} width={260} className="lit-trash-filter-menu">
          <input className="lit-input" autoFocus={!isPhone()} placeholder="Search people…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="lit-trash-filter-list" role="listbox" aria-label="Last edited by" aria-multiselectable>
            {shown.length === 0 && <div className="lit-empty-note">No results</div>}
            {shown.map((p) => {
              const on = value.includes(p.id);
              return (
                <button
                  key={p.id}
                  role="option"
                  aria-selected={on}
                  className="lit-menu-item"
                  onClick={() => onChange(on ? value.filter((v) => v !== p.id) : [...value, p.id])}
                >
                  <PersonAvatar person={p} size="xs" />
                  <span className="lit-menu-label">{p.name}</span>
                  {on && <CheckMark />}
                </button>
              );
            })}
          </div>
        </Popover>
      )}
    </>
  );
}

function PlaceFilter({ places, value, onChange }: { places: Crumb[]; value: string | null; onChange: (v: string | null) => void }) {
  const menu = useAnchor();
  const [q, setQ] = useState("");
  const picked = places.find((p) => p.id === value);
  const shown = places.filter((p) => (p.title || "Untitled").toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <Chip label="In" value={picked ? picked.title || "Untitled" : undefined} active={!!picked} onOpen={menu.open} onClear={() => onChange(null)} />
      {menu.anchor && (
        <Popover anchor={menu.anchor} onClose={menu.close} width={260} className="lit-trash-filter-menu">
          <input className="lit-input" autoFocus={!isPhone()} placeholder="Search pages…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="lit-trash-filter-list" role="listbox" aria-label="In">
            {shown.length === 0 && <div className="lit-empty-note">No results</div>}
            {shown.map((p) => (
              <button
                key={p.id}
                role="option"
                aria-selected={p.id === value}
                className="lit-menu-item"
                onClick={() => {
                  onChange(p.id === value ? null : p.id);
                  menu.close();
                }}
              >
                <span className="lit-menu-icon">
                  <PageIcon icon={p.icon} kind={p.kind} />
                </span>
                <span className="lit-menu-label">{p.title || "Untitled"}</span>
                {p.id === value && <CheckMark />}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}
