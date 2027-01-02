import { useEscapeToClose } from "../lib/useEscapeToClose";
import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Command } from "./CommandPalette";
import type { Page, TreeNode } from "../../../shared/types";
import { type Bootstrap, keys, onDevice, pageUrl, patchPage, queryClient, useBootstrap, usePage, workspaceHeaders } from "../lib/api";
import { currentPageId } from "../lib/router";
import { isPhone } from "../lib/phone";
import { actOnPages, canDuplicatePages, toggleFavorite, trashPage } from "../lib/pageActions";
import { undoAction } from "../lib/undo";
import { openPageTab } from "../lib/pageTabs";
import { editorPageTarget } from "../lib/openEditorLink";
import { hintOf, historyKeys, isComposing, isMac, matches, workspaceKeys } from "../lib/shortcuts";
import { Avatar } from "./Avatar";
import { I, PageIcon } from "./Icons";
import { MenuDivider, MenuItem, Popover, type Anchor } from "./Popover";
import { useMenuKeys, useSubmenu } from "./menuKeys";
import { pageAbilities } from "../features/sharing/access";
import { MovePageDialog } from "./MovePanel";
import { toast } from "./Toast";
import { HistoryDialog, prefetchHistory } from "./HistoryDialog";
import { useFollowing } from "../features/inbox/data";
import { FollowMenuItem, NotifyOptions } from "../features/inbox/Inbox";

/** The workspace roster is already scoped to the people the viewer may see. */
function PageDetails({ page }: { page: Page }) {
  const users = useBootstrap().data?.users;
  const counts = usePageCounts(page.id, page.kind);
  const attribution = (label: string, id: string | null, at: number) => {
    if (!at) return null;
    const person = users?.find(u => u.id === id);
    return (
      <div className="lit-page-attribution">
        {person && <Avatar user={person} size={16} />}
        <div>
          {label} <bdi>{person?.name || "someone"}</bdi>
          <time dateTime={new Date(at).toISOString()}>{editedAt(at)}</time>
        </div>
      </div>
    );
  };
  return (
    <div className="lit-menu-footer lit-page-details">
      {attribution("Created by", page.createdBy, page.createdAt)}
      {attribution("Last edited by", page.updatedBy, page.updatedAt)}
      {counts && <PageCounts {...counts} />}
    </div>
  );
}

/** Copy text; falls back to a hidden textarea where the async clipboard API is missing (plain http). */
export async function copyText(text: string) {
  try {
    if (navigator.clipboard && window.isSecureContext) return await navigator.clipboard.writeText(text);
  } catch {
    /* fall through */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) throw new Error("Couldn't copy the link");
}

export async function copyLink(url: string) {
  try {
    await copyText(url);
    const target = editorPageTarget(url);
    toast(target?.hash.includes("#") ? "Copied block link to clipboard" : target ? "Copied page link to clipboard" : "Copied link to clipboard");
  } catch {
    toast("Couldn't copy the link");
  }
}

/** The open page's link. An open database's link names the view shown (?v=), like its address. */
export function copyPageLink(pageId: string, title?: string) {
  const view = currentPageId(location.pathname) === pageId ? new URLSearchParams(location.search).get("v") : null;
  return copyLink(pageUrl(pageId, title) + (view ? `?v=${encodeURIComponent(view)}` : ""));
}

export function copyBlockLink(pageId: string, blockId: string) {
  return copyLink(`${pageUrl(pageId)}#${encodeURIComponent(blockId)}`);
}

export { hintOf } from "../lib/shortcuts";

/** "Today at 3:41 PM", "Yesterday at 3:41 PM", else "Dec 12, 2026, 3:41 PM". */
export function editedAt(t: number, now = new Date()) {
  const d = new Date(t);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400_000);
  if (diff === 0) return `Today at ${time}`;
  if (diff === 1) return `Yesterday at ${time}`;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Plain text of a page's Markdown export (headings, list marks, links and emphasis removed). */
export function markdownText(md: string) {
  return md
    .replace(/^# .*\n?/, "") // the title
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s*(#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__|~~|`)/g, "")
        .replace(/^\s*\|?\s*-{3,}.*$/, "")
        .replace(/\s*\|\s*/g, " ")
        .replace(/^-{3,}$/, ""),
    )
    .join("\n");
}

/** Words and characters (line breaks not counted) in some text. */
export function countText(text: string) {
  const words = text.split(/\s+/).filter(Boolean).length;
  const chars = text.replace(/\n/g, "").trim().length;
  return { words, chars };
}

function PageCounts({ words, chars }: ReturnType<typeof countText>) {
  return <div>{words.toLocaleString()} {words === 1 ? "word" : "words"}, {chars.toLocaleString()} {chars === 1 ? "character" : "characters"}</div>;
}

/** Read the matching editor, including when two pages are open side by side. */
function openPageText(pageId: string) {
  const ed = document.querySelector<HTMLElement>(`.lit-editor[data-editor-page="${CSS.escape(pageId)}"] .bn-editor`);
  if (!ed) return null;
  const c = ed.cloneNode(true) as HTMLElement;
  c.querySelectorAll("[class*='collaboration-cursor']").forEach((n) => n.remove());
  // innerText needs layout: measure in an off-screen copy.
  c.style.cssText = "position:fixed;left:-10000px;top:0;white-space:pre-wrap";
  document.body.appendChild(c);
  const text = c.innerText;
  c.remove();
  return text;
}

/** Word and character counts for a page: from the editor when it is open, else from its Markdown. */
function usePageCounts(pageId: string, kind: string | undefined) {
  const [counts, setCounts] = useState<{ words: number; chars: number } | null>(() => {
    const t = kind === "page" ? openPageText(pageId) : null;
    return t === null ? null : countText(t);
  });
  useEffect(() => {
    if (counts || kind !== "page") return;
    let live = true;
    fetch(`/api/pages/${pageId}/markdown`, { credentials: "include", headers: workspaceHeaders() })
      .then((r) => (r.ok ? r.text() : Promise.reject()))
      .then((md) => live && setCounts(countText(markdownText(md))))
      .catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, kind]);
  return counts;
}

export { toggleFavorite, trashPage };

export function openInNewTab(pageId: string) {
  openPageTab(pageId);
}

/** The page as the sidebar tree knows it, so the menu opens at once (details fill in after). */
function treePage(node: TreeNode): Page {
  return {
    id: node.id,
    parentId: node.parentId,
    kind: node.kind,
    databaseId: null,
    title: node.title,
    icon: node.icon,
    cover: node.cover ?? null,
    props: {},
    isTemplate: node.isTemplate,
    isPrivate: node.isPrivate,
    fullWidth: !!node.fullWidth,
    smallText: !!node.smallText,
    font: node.font ?? "default",
    locked: !!node.locked,
    position: node.position,
    createdBy: null,
    updatedBy: null,
    createdAt: 0,
    updatedAt: node.updatedAt ?? 0,
    deletedAt: null,
  };
}

const newTabKey = "Mod+Shift+Enter";

export function PageMenu({
  pageId,
  anchor,
  row: rowProp,
  onClose,
  placement = "bottom-end",
  extended,
}: {
  pageId: string;
  /** The ••• button, or the point that was right-clicked. */
  anchor: Anchor;
  /** The row the menu belongs to: Rename opens over it. */
  row?: HTMLElement | null;
  onClose: () => void;
  placement?: "bottom-start" | "bottom-end";
  /** Top-bar menu: also shows style, text size and width options. */
  extended?: boolean;
}) {
  const { data, isError } = usePage(pageId);
  const boot = useBootstrap();
  const [mode, setMode] = useState<"menu" | "move" | "rename" | "history" | "export">("menu");

  const node = boot.data?.tree.find((n) => n.id === pageId);
  const page = isError ? undefined : data?.page.id === pageId ? data.page : node ? treePage(node) : undefined;
  const isFavorite = data ? data.isFavorite : !!boot.data?.favorites.some((f) => f.id === pageId);
  // Only the actions the user's access allows (the server checks them too).
  const can = pageAbilities(page ?? {}, data?.access ?? node?.level);

  const run = (fn: () => Promise<unknown> | void) => async () => {
    onClose();
    try {
      await fn();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const newTab = run(() => openInNewTab(pageId));
  const actions = page && pageCommands(page, can, isFavorite, boot.data);

  // The shortcuts shown in the menu work while it is open.
  useEffect(() => {
    if (mode !== "menu" || !page) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || isComposing(e) || page.deletedAt) return;
      const act = (fn: () => void) => {
        e.preventDefault();
        e.stopPropagation();
        fn();
      };
      if (matches(e, workspaceKeys.copyLink)) act(run(() => copyPageLink(page.id, page.title)));
      else if (matches(e, workspaceKeys.move) && can.move) act(() => setMode("move"));
      else if (matches(e, workspaceKeys.rename) && can.edit && !page.locked && !extended) act(() => setMode("rename"));
      else if (matches(e, newTabKey) && !extended) act(newTab);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  if (!page || !actions) return null;
  if (mode === "history" && can.edit && !page.deletedAt) return <HistoryDialog pageId={pageId} locked={page.locked} onClose={onClose} />;
  if (mode === "export") return <ExportDialog key={page.id} page={page} onClose={onClose} />;

  if (mode === "move" && can.move && !page.deletedAt) return <MovePageDialog pageId={pageId} onClose={onClose} />;

  // Rename opens where the row is, not under the ••• button.
  const row = rowProp ?? (anchor instanceof HTMLElement ? ((anchor.closest(".lit-tree-item") as HTMLElement | null) ?? anchor) : null);

  if (mode === "rename" && can.edit && !page.locked && !page.deletedAt) {
    return (
      <Popover
        anchor={row ?? anchor}
        onClose={onClose}
        placement="bottom-start"
        width={row ? Math.max(260, Math.min(360, row.offsetWidth)) : 320}
        className="lit-rename-pop"
      >
        <RenameBox pageId={pageId} title={page.title} icon={page.icon} kind={page.kind} onDone={onClose} />
      </Popover>
    );
  }

  if (extended) {
    return (
      <TopMenu
        page={page}
        actions={actions}
        anchor={anchor}
        placement={placement}
        onClose={onClose}
        run={run}
        onMove={() => setMode("move")}
        onHistory={() => setMode("history")}
        onExport={() => setMode("export")}
        can={can}
      />
    );
  }

  return (
    <SideMenu
      page={page}
      anchor={anchor}
      placement={placement}
      actions={actions}
      can={can}
      run={run}
      newTab={newTab}
      onRename={() => setMode("rename")}
      onMove={() => setMode("move")}
      onClose={onClose}
    />
  );
}

/** The palette opens the same notification options as the page menu. */
export function PageNotifications({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const header = useMenuKeys();
  return (
    <Popover anchor={{ x: 0, y: 0 }} placement="center" onClose={onClose} width={260}>
      <div ref={header} tabIndex={-1} className="lit-menu-label-row">Notify me</div>
      <NotifyOptions pageId={pageId} onDone={onClose} />
    </Popover>
  );
}

/** The selection and single-page menus share keyboard navigation and focus restoration. */
export function SelectedPagesMenu({ anchor, row, count, allFavorites, onFavorite, onMove, onDuplicate, onTrash, onClose }: {
  anchor: Anchor;
  row: HTMLElement;
  count: number;
  allFavorites: boolean;
  onFavorite: () => void;
  onMove?: () => void;
  onDuplicate?: () => void;
  onTrash?: () => void;
  onClose: () => void;
}) {
  const header = useMenuKeys();
  return (
    <Popover anchor={anchor} returnFocusTo={row} width={235} className="lit-page-menu" onClose={onClose}>
      <div ref={header} tabIndex={-1} className="lit-menu-label-row lit-menu-header">{count} pages selected</div>
      <MenuItem icon={<I.Star filled={allFavorites} />} label={allFavorites ? "Remove from Favorites" : "Add to Favorites"}
        onClick={onFavorite} />
      {(onMove || onDuplicate || onTrash) && <MenuDivider />}
      {onMove && <MenuItem icon={<I.Move />} label="Move to…" onClick={onMove} />}
      {onDuplicate && <MenuItem icon={<I.Copy />} label="Duplicate" onClick={onDuplicate} />}
      {onTrash && <MenuItem icon={<I.Trash />} label="Move to Trash" danger onClick={onTrash} />}
    </Popover>
  );
}

/** Right-clicking a page link and the sidebar's ••• open the same menu. */
function SideMenu({
  page,
  anchor,
  placement,
  actions,
  can,
  run,
  newTab,
  onRename,
  onMove,
  onClose,
}: {
  page: Page;
  anchor: Anchor;
  placement: "bottom-start" | "bottom-end";
  actions: ReturnType<typeof pageCommands>;
  can: ReturnType<typeof pageAbilities>;
  run: (fn: () => Promise<unknown> | void) => () => Promise<void>;
  newTab: () => void;
  onRename: () => void;
  onMove: () => void;
  onClose: () => void;
}) {
  const header = useMenuKeys();
  const isPoint = !(anchor instanceof HTMLElement) && !(anchor instanceof DOMRect);
  return (
    <Popover anchor={anchor} onClose={onClose} placement={isPoint ? "bottom-start" : placement} width={265} className="lit-page-menu">
      <div ref={header} tabIndex={-1} className="lit-menu-label-row lit-menu-header">{page.kind === "database" ? "Database" : "Page"}</div>
      <PageAction action={actions.favorite} onClose={onClose} />
      <MenuDivider />
      <MenuItem icon={<I.Link />} label="Copy link" onClick={run(() => copyPageLink(page.id, page.title))} />
      <PageAction action={actions.duplicate} label="Duplicate" onClose={onClose} />
      {can.edit && !page.locked && <MenuItem icon={<I.Edit />} label="Rename" hint={hintOf(workspaceKeys.rename)} onClick={onRename} />}
      {can.move && <MenuItem icon={<I.Move />} label="Move to" hint={hintOf(workspaceKeys.move)} onClick={onMove} />}
      <PageAction action={actions.trash} label="Move to Trash" onClose={onClose} danger />
      {actions.template && (
        <>
          <MenuDivider />
          <PageAction action={actions.template} onClose={onClose} />
        </>
      )}
      {/* A phone shows one page at a time: no tabs, no side peek. */}
      {!isPhone() && (
        <>
          <MenuDivider />
          <MenuItem icon={<NewTabIcon />} label="Open in new tab" hint={hintOf(newTabKey)} onClick={newTab} />
          <MenuItem
            icon={<PeekIcon />}
            label="Open in side peek"
            hint={isMac ? "⌥Click" : "Alt+Click"}
            onClick={run(() => {
              window.dispatchEvent(new CustomEvent("literacy:peek", { detail: { pageId: page.id } }));
            })}
          />
        </>
      )}
      <MenuDivider />
      <PageDetails key={page.id} page={page} />
    </Popover>
  );
}

async function setTemplate(page: Page, on: boolean) {
  await patchPage(page.id, { isTemplate: on });
  if (page.databaseId) await queryClient.invalidateQueries({ queryKey: keys.database(page.databaseId) });
  toast(!on ? "Removed from templates" : page.databaseId ? "Saved as a database template" : "Saved as a template. Find it under Templates.");
}

export function NewTabIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 3.5h5.5V9M16.5 3.5 9.5 10.5M14 12v3a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 4 15V8a1.5 1.5 0 0 1 1.5-1.5h3" />
    </svg>
  );
}

export function PeekIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="M11 4v12" />
    </svg>
  );
}

export function ExportDialog({ page, onClose }: { page: Page; onClose: () => void }) {
  const backdrop = useEscapeToClose(onClose);
  const [format, setFormat] = useState<"markdown" | "pdf" | "csv">("markdown");
  const [includeSubpages, setIncludeSubpages] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);

  const go = async () => {
    if (job.current) return;
    if (format === "markdown" && !includeSubpages) {
      onClose();
      location.href = `/api/pages/${page.id}/markdown`;
      return;
    }
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    setError(false);
    try {
      if (format === "csv") {
        const { exportDatabaseCsv } = await import("../features/database/exportCsv");
        await exportDatabaseCsv(page.id, page.title);
      } else {
        const { exportPage } = await import("../features/pdf/exportPdf");
        await exportPage(page.id, format, includeSubpages, controller.signal);
      }
      if (!controller.signal.aborted) onClose();
    } catch {
      if (!controller.signal.aborted) {
        setBusy(false);
        setError(true);
        job.current = null;
      }
    }
  };
  return createPortal(
    <div ref={backdrop} className="lit-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="lit-modal lit-export" role="dialog" aria-label="Export">
        <h2 className="lit-export-title">Export</h2>
        <div className="lit-export-row">
          <span>Export format</span>
          <select className="lit-select" aria-label="Export format" disabled={busy} value={format} onChange={(e) => { setError(false); setFormat(e.target.value as typeof format); }}>
            <option value="markdown">Markdown</option>
            <option value="pdf">PDF</option>
            {page.kind === "database" && <option value="csv">CSV (current view)</option>}
          </select>
        </div>
        {format !== "csv" && page.kind !== "database" && (
          <label className="lit-export-row">
            Include subpages
            <input type="checkbox" checked={includeSubpages} disabled={busy} onChange={e => setIncludeSubpages(e.target.checked)} />
          </label>
        )}
        {error && <div role="alert">Couldn’t create the {format.toUpperCase()}. Check your connection and page access, then try again.</div>}
        <div className="lit-export-actions">
          <button className="lit-btn" onClick={onClose}>
            Cancel
          </button>
          <button className="lit-btn lit-btn-primary" onClick={go} autoFocus disabled={busy} aria-live="polite">
            {busy ? `Creating ${format.toUpperCase()}…` : "Export"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function RenameBox({
  pageId,
  title,
  icon,
  kind,
  onDone,
}: {
  pageId: string;
  title: string;
  icon: string | null;
  kind: string;
  onDone: () => void;
}) {
  const [value, setValue] = useState(title);
  const ref = useRef<HTMLInputElement>(null);
  const latest = useRef(value);
  latest.current = value;
  const done = useRef(false);
  const save = () => {
    if (done.current) return;
    done.current = true;
    const v = latest.current;
    if (v === title) return;
    patchPage(pageId, { title: v }).catch((e) => toast((e as Error).message));
    // The open page's title field and breadcrumbs follow the cache.
    queryClient.invalidateQueries({ queryKey: ["page"] });
  };
  useEffect(() => {
    done.current = false; // (StrictMode runs this effect twice in development)
    ref.current?.focus();
    ref.current?.select();
    // Escape cancels (seen before the popover closes itself on it).
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") done.current = true;
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      save(); // closing any other way (click outside) keeps the new name
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="lit-rename">
      <span className="lit-rename-icon">
        <PageIcon icon={icon} kind={kind} />
      </span>
      <input
        ref={ref}
        className="lit-input"
        dir="auto"
        value={value}
        placeholder={kind === "database" ? "Untitled database" : "Untitled"}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            save();
            onDone();
          }
        }}
      />
    </div>
  );
}

function Toggle({ label, value, onChange, icon }: { label: string; value: boolean; onChange: (v: boolean) => void; icon?: React.ReactNode }) {
  return (
    <button className="lit-menu-item" aria-pressed={value} onClick={() => onChange(!value)}>
      {icon && <span className="lit-menu-icon">{icon}</span>}
      <span className="lit-menu-label">{label}</span>
      <span className={`lit-switch ${value ? "lit-on" : ""}`}>
        <span />
      </span>
    </button>
  );
}

/** Menu actions also listed by the command palette. The UI owns only dismissal and placement. */
export function pageCommands(page: Page, can: ReturnType<typeof pageAbilities>, isFavorite: boolean, boot: Bootstrap | undefined) {
  const { id } = page;
  const active = !page.deletedAt;
  const edit = active && can.edit;
  const duplicate = active && can.full && !!boot && page.kind === "page" && !page.databaseId && !page.isTemplate &&
    canDuplicatePages(boot, [id]);
  const command = (icon: React.ReactNode, label: string, description: string, act: () => Promise<unknown> | void, keywords?: string): Command => ({
    icon, label, description, keywords, run: async () => {
      try { await act(); } catch (error) { toast((error as Error).message); }
    },
  });
  const fonts = (["default", "serif", "mono"] as const).map(font => ({
    font,
    name: font === "default" ? "Default" : font === "serif" ? "Serif" : "Mono",
    ...command(<span className={`lit-font-sample lit-font-${font}`}>Ag</span>, `Use ${font} font`,
      font === "default" ? "Restore the default typeface on this page."
        : font === "serif" ? "Give this page a book-style typeface." : "Use a fixed-width typeface on this page.",
      () => patchPage(id, { font }), "appearance layout style typeface"),
  }));
  return {
    canNotify: !onDevice && active && page.kind !== "database",
    favorite: active && command(<I.Star filled={isFavorite} />, isFavorite ? "Remove from Favorites" : "Add to Favorites",
      isFavorite ? "Remove the sidebar shortcut and keep the page in place." : "Keep a shortcut to this page in your sidebar.",
      () => toggleFavorite(id, isFavorite)),
    contents: active && command(<I.Copy />, "Copy page contents", "Copy this page to the clipboard as Markdown.", async () => {
      const r = await fetch(`/api/pages/${id}/markdown`, { credentials: "include", headers: workspaceHeaders() });
      if (!r.ok) throw new Error("Could not copy the page");
      await copyText(await r.text());
      toast("Copied page contents");
    }, "markdown"),
    duplicate: duplicate && command(<I.Copy />, "Duplicate page", "Create a copy you can edit independently.", async () => {
      await actOnPages("duplicate", [id]);
      toast("Page duplicated");
    }, "copy"),
    template: edit && command(<I.Template />, page.isTemplate ? "Remove from templates" : "Save as template",
      page.isTemplate ? "Keep this page and stop offering it as a template."
        : page.databaseId ? "Use this row as a starting point for new rows in this database." : "Use this page as a starting point for new pages.",
      () => setTemplate(page, !page.isTemplate)),
    csv: active && page.kind === "database" && command(<I.Download />, "Export as CSV",
      "Download the rows and visible properties in this view as a CSV file.", async () => {
      const { exportDatabaseCsv } = await import("../features/database/exportCsv");
      await exportDatabaseCsv(id, page.title);
    }, "download"),
    fonts: edit ? fonts : [],
    small: edit && command(<span className="lit-qs-aa">Aa</span>, page.smallText ? "Use normal text" : "Use small text",
      page.smallText ? "Restore the standard text size on this page." : "Fit more text on screen by reducing the font size on this page.",
      () => patchPage(id, { smallText: !page.smallText }), "appearance layout small text size"),
    width: edit && page.kind !== "database" && command(<WidthIcon />, page.fullWidth ? "Use standard width" : "Use full width",
      page.fullWidth ? "Narrow the page for shorter lines of text." : "Give tables and other wide content more room on this page.",
      () => patchPage(id, { fullWidth: !page.fullWidth }), "appearance layout full width"),
    undo: can.edit && { ...command(<UndoIcon />, "Undo", "Reverse your last change here.", () => { undoAction("undo", id); }), shownKeys: historyKeys.undo },
    redo: can.edit && { ...command(<UndoIcon redo />, "Redo", "Bring back the change you just undid.", () => { undoAction("redo", id); }), shownKeys: historyKeys.redo },
    lock: active && can.full && command(<I.Lock />, page.locked ? "Unlock page" : "Lock page",
      page.locked ? "Allow people with edit access to make changes again." : "Prevent accidental edits until the page is unlocked.",
      () => patchPage(id, { locked: !page.locked })),
    trash: active && can.trash && command(<I.Trash />, "Move page to Trash",
      "Move this page and its subpages to Trash, where you can restore them.",
      () => trashPage(page), "delete remove"),
  };
}

function PageAction({ action, label, hint, danger, onClose }: {
  action: Command | false;
  label?: string;
  hint?: string;
  danger?: boolean;
  onClose: () => void;
}) {
  if (!action) return null;
  return <MenuItem icon={action.icon} label={label ?? action.label} hint={hint} danger={danger}
    onClick={() => { onClose(); action.run(); }} />;
}

/** The top bar's ••• menu. */
function TopMenu({
  page,
  actions,
  anchor,
  placement,
  onClose,
  run,
  onMove,
  onHistory,
  onExport,
  can,
}: {
  can: ReturnType<typeof pageAbilities>;
  page: Page;
  actions: ReturnType<typeof pageCommands>;
  anchor: Anchor;
  placement: "bottom-start" | "bottom-end";
  onClose: () => void;
  run: (fn: () => Promise<unknown> | void) => () => Promise<void>;
  onMove: () => void;
  onHistory: () => void;
  onExport: () => void;
}) {
  const [search, setSearch] = useState("");
  const appearance = useSubmenu();
  const more = useSubmenu();
  const active = !page.deletedAt;
  const follow = useFollowing(page.id, actions.canNotify);
  const query = search.trim().toLowerCase();
  const groups: { id: string; rows: React.JSX.Element[] }[] = [];
  const show = (name: string) => name.toLowerCase().includes(query);
  const group = (id: string, ...rows: (React.JSX.Element | false | undefined)[]) => {
    const visible = rows.filter((row): row is React.JSX.Element => !!row);
    if (visible.length) groups.push({ id, rows: visible });
  };
  const action = (cmd: Command | false, label?: string, hint?: string, danger = false) =>
    cmd && show(`${label ?? ""} ${cmd.label} ${cmd.keywords ?? ""}`) &&
      <PageAction key={cmd.label} action={cmd} label={label} hint={hint} danger={danger} onClose={onClose} />;
  const submenu = (label: string, icon: React.ReactNode, sub: ReturnType<typeof useSubmenu>) =>
    <button key={label} className={`lit-menu-item ${sub.anchor ? "lit-active" : ""}`} {...sub.trigger}>
      <span className="lit-menu-icon">{icon}</span>
      <span className="lit-menu-label">{label}</span>
      <I.Chevron size={12} />
    </button>;

  if (active) {
    group("page",
      show("Copy link") && <MenuItem key="link" icon={<I.Link />} label="Copy link" hint={hintOf(workspaceKeys.copyLink)}
        onClick={run(() => copyPageLink(page.id, page.title))} />,
      action(actions.contents),
      action(actions.duplicate, "Duplicate"),
      can.move && show("Move to") && <MenuItem key="move" icon={<I.Move />} label="Move to" hint={hintOf(workspaceKeys.move)} onClick={onMove} />,
      can.edit && show("Version history") &&
        <button key="history" className="lit-menu-item" onClick={onHistory} onPointerEnter={() => prefetchHistory(page.id)} onFocus={() => prefetchHistory(page.id)}>
          <span className="lit-menu-icon"><I.Clock /></span>
          <span className="lit-menu-label">Version history</span>
        </button>,
    );
    if (can.edit && show("Appearance & layout")) {
      group("style", submenu("Appearance & layout", <I.Sun />, appearance));
    } else if (query) {
      group("style", ...actions.fonts.map(font => action(font)), action(actions.small), action(actions.width));
    }
    group("sharing",
      actions.canNotify && !!follow.data && show("Notify me notifications follow comments") &&
        <FollowMenuItem key="notify" pageId={page.id} onDone={onClose} />,
      action(actions.favorite),
      show("Export download markdown pdf") && <MenuItem key="export" icon={<I.Download />} label="Export" onClick={onExport} />,
      !!query && action(actions.csv),
    );
    group("access",
      actions.lock && show(actions.lock.label) && <Toggle key="lock" icon={actions.lock.icon} label="Lock page" value={page.locked} onChange={actions.lock.run} />,
      action(actions.trash, "Move to Trash", undefined, true),
    );
  }
  if (actions.template && actions.undo && show("More")) group("more", submenu("More", <I.Dots />, more));
  else group("more", action(actions.template), action(actions.undo, undefined, hintOf(historyKeys.undo)));
  return (
    <Popover anchor={anchor} onClose={onClose} placement={placement} width={265} className="lit-page-actions" focusMenu={!active}>
      {active && <input
        className="lit-block-menu-input" data-menu-search aria-label="Search actions" placeholder="Search actions…"
        autoFocus={!isPhone()} value={search} autoComplete="off" spellCheck={false}
        onChange={e => { setSearch(e.target.value); appearance.close(); more.close(); }}
      />}
      {groups.map(({ id, rows }, index) => (
        <Fragment key={id}>
          {index > 0 && <MenuDivider />}
          {rows}
        </Fragment>
      ))}
      {query && !groups.length && <div className="lit-menu-empty" role="status">No matching actions</div>}
      {!query && <PageDetails key={page.id} page={page} />}
      {more.anchor && active && can.edit && (
        <Popover anchor={more.anchor} onClose={more.close} placement="right-start" width={224}>
          <div {...more.panel}>
            <PageAction action={actions.template} onClose={onClose} />
            <PageAction action={actions.undo} hint={hintOf(historyKeys.undo)} onClose={onClose} />
          </div>
        </Popover>
      )}
      {appearance.anchor && can.edit && !page.deletedAt && (
        <Popover anchor={appearance.anchor} onClose={appearance.close} placement="right-start" width={250}>
          <div {...appearance.panel}>
            <div className="lit-menu-label-row">Style</div>
            <div className="lit-font-row">
              {actions.fonts.map(({ font, name, icon, run }) => (
                <button key={font} data-menu-action className={`lit-font-opt ${page.font === font ? "lit-active" : ""}`} onClick={run}>
                  {icon}
                  <span>{name}</span>
                </button>
              ))}
            </div>
            <MenuDivider />
            {actions.small && <Toggle label="Small text" value={page.smallText} onChange={actions.small.run} />}
            {actions.width && <Toggle label="Full width" value={page.fullWidth} onChange={actions.width.run} />}
          </div>
        </Popover>
      )}
    </Popover>
  );
}

function WidthIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25">
      <path d="M1 3v10M15 3v10M3 8h10M6 5 3 8l3 3M10 5l3 3-3 3" />
    </svg>
  );
}

function UndoIcon({ redo }: { redo?: boolean }) {
  return (
    <svg style={redo ? { transform: "scaleX(-1)" } : undefined} width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 5 3.5 8.5 7 12M3.5 8.5H12a4.5 4.5 0 0 1 0 9h-2" />
    </svg>
  );
}
