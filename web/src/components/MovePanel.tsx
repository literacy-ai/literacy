import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { currentWorkspaceId, useBootstrap } from "../lib/api";
import { PageIcon, I } from "./Icons";
import { isComposing } from "../lib/shortcuts";
import { toast } from "./Toast";
import { QuickSwitcher } from "../features/search/QuickSwitcher";
import { actOnPages, movePage } from "../lib/pageActions";
import { ConfirmDialog } from "./ConfirmDialog";

// Shared and Private can both be stored as private roots. Only a deliberate
// move into Private should drop invitations, never a reorder in either list.
export function usePrivateMove() {
  const [pending, setPending] = useState<{ count: number; run: () => void } | null>(null);
  const confirm = (count: number, run: () => void) => setPending({ count, run });
  const dialog = pending && <ConfirmDialog
    message={`Move ${pending.count === 1 ? "this page" : `${pending.count} pages`} to Private? Only you’ll have access. This removes invitations, including pending ones. Separate access granted on subpages stays in place.`}
    confirmLabel="Move to Private"
    focusCancel
    onCancel={() => setPending(null)}
    onConfirm={() => { setPending(null); pending.run(); }}
  />;
  return { confirm, dialog };
}

function useMove(pageId: string | string[], onDone: () => void) {
  const { data } = useBootstrap();
  const allowed = useMemo(() => {
    const tree = data?.tree ?? [];
    // Moving an ancestor carries all its descendants, even unselected ones.
    const sources = Array.isArray(pageId) ? pageId : [pageId];
    const banned = new Set(sources);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of tree) if (n.parentId && banned.has(n.parentId) && !banned.has(n.id)) (banned.add(n.id), (grew = true));
    }
    const byId = new Map(tree.map((n) => [n.id, n]));
    // Only omit the current parent if the entire selection already lives there.
    const parents = new Set(sources.map(id => byId.get(id)?.parentId ?? null).filter(id => !id || !banned.has(id)));
    return tree
      // Only pages the user can add to (edit access).
      .filter((n) => !banned.has(n.id) && !n.isTemplate && n.kind === "page" && !(parents.size === 1 && parents.has(n.id)))
      .filter((n) => !n.level || n.level === "edit" || n.level === "full");
  }, [data, pageId]);

  const { confirm, dialog } = usePrivateMove();
  const perform = async (parentId: string | null, isPrivate: boolean) => {
    const workspace = currentWorkspaceId();
    try {
      if (Array.isArray(pageId)) await actOnPages("move", pageId, { parentId, isPrivate });
      else await movePage(pageId, { parentId, isPrivate });
      if (workspace !== currentWorkspaceId()) return;
      const dest = parentId ? data?.tree.find((n) => n.id === parentId)?.title || "Untitled" : isPrivate ? "Private" : "Workspace";
      toast(`Moved to ${dest}`);
    } catch (e) {
      if (workspace !== currentWorkspaceId()) return;
      toast((e as Error).message);
    }
    onDone();
  };

  const move = async (parentId: string | null, isPrivate = false) => {
    if (!parentId && isPrivate) confirm(Array.isArray(pageId) ? pageId.length : 1, () => void perform(null, true));
    else await perform(parentId, isPrivate);
  };
  return { data, allowed, move, dialog };
}

export function MovePageDialog({ pageId, onClose }: { pageId: string | string[]; onClose: () => void }) {
  const { data, allowed, move, dialog } = useMove(pageId, onClose);
  const ids = useMemo(() => new Set(allowed.map(n => n.id)), [allowed]);
  return dialog || <QuickSwitcher onClose={onClose} move={{ ids, roots: !!data && data.role !== "guest", run: move }} />;
}

/** "Move to" picker: choose a new parent page (or the top level). */
export function MovePanel({ pageId, onDone }: { pageId: string; onDone: () => void }) {
  const { data, allowed, move, dialog } = useMove(pageId, onDone);
  const [q, setQ] = useState("");
  const options = useMemo(() => {
    const byId = new Map(data?.tree.map(n => [n.id, n]));
    const pathOf = (id: string | null) => {
      const parts: string[] = [];
      for (let cur = id ? byId.get(id) : undefined; cur && parts.length < 8; cur = cur.parentId ? byId.get(cur.parentId) : undefined)
        parts.unshift(cur.title || "Untitled");
      return parts.join(" / ");
    };
    const needle = q.trim().toLowerCase();
    return allowed.filter(n => (n.title || "Untitled").toLowerCase().includes(needle))
      .slice(0, 50)
      .map(n => ({ ...n, path: pathOf(n.parentId) }));
  }, [allowed, data, q]);

  const destinations = [
    ...(!q && data?.role !== "guest" ? [
      { parentId: null, isPrivate: false, label: "Workspace (top level)", icon: <I.Home />, path: "" },
      { parentId: null, isPrivate: true, label: "Private (top level)", icon: <I.Lock />, path: "" },
    ] : []),
    ...options.map(n => ({
      parentId: n.id, isPrivate: false, label: n.title || "Untitled", icon: <PageIcon icon={n.icon} kind={n.kind} />, path: n.path,
    })),
  ];
  const listId = useId();
  const [index, setIndex] = useState(-1);
  const selected = destinations[index];
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [index, q]);

  return dialog || (
    <div className="lit-move">
      <input
        className="lit-input"
        autoFocus
        placeholder="Move page to…"
        aria-label="Move page to"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={selected ? listId + index : undefined}
        value={q}
        onChange={e => {
          setQ(e.target.value);
          // Avoid moving to the workspace root on an accidental Enter with an empty search.
          setIndex(e.target.value.trim() ? 0 : -1);
        }}
        onKeyDown={e => {
          if (isComposing(e.nativeEvent)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onDone();
          } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const count = destinations.length;
            if (!count) return;
            if (e.key === "ArrowDown") setIndex(selected ? (index + 1) % count : 0);
            else setIndex(selected ? (index + count - 1) % count : count - 1);
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (selected && !e.repeat) void move(selected.parentId, selected.isPrivate);
          }
        }}
      />
      <div className="lit-move-list" id={listId} role="listbox" aria-label="Destinations">
        {destinations.map((dest, i) => (
          <button
            key={dest.parentId ?? dest.label}
            ref={i === index ? active : undefined}
            id={listId + i}
            role="option"
            aria-selected={i === index}
            className={i === index ? "lit-menu-item lit-active" : "lit-menu-item"}
            onClick={() => move(dest.parentId, dest.isPrivate)}
          >
            <span className="lit-menu-icon">{dest.icon}</span>
            <span className="lit-menu-label">{dest.label}</span>
            {dest.path && <span className="lit-move-path">{dest.path}</span>}
          </button>
        ))}
        {q && options.length === 0 && <div className="lit-empty-note">No pages match</div>}
      </div>
    </div>
  );
}
