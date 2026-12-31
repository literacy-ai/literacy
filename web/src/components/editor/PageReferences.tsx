import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { referenceSlots, type ReferenceSlot, type PageDisplay } from "../../../../shared/schema";
import { api, createPage, treeMap, useBootstrap, usePage } from "../../lib/api";
import { editorKeys } from "../../lib/editorKeys";
import { isPageLink, pageLinkParagraph } from "../../lib/linkFormatting";
import { openPageTab, usePageTabsEnabled } from "../../lib/pageTabs";
import { openPage, pageHref, pageLink } from "../../lib/router";
import { PageAccessProvider } from "../../features/sharing/access";
import { DatabaseView } from "../../features/database/lazy";
import { MenuDivider, MenuItem, Popover } from "../Popover";
import { I, PageIcon } from "../Icons";
import { toast } from "../Toast";
import { LinkDisplay, changeReference } from "./LinkDisplay";
import { pageHint, usePagePicks } from "../../features/search/pagePicker";
import "./pageReferences.css";

export type ReferenceRequest = { mode: PageDisplay; id: string; rect: DOMRect };
type Owner = { editor: any; pageId: string };

export function ReferencePicker({ editor, pageId, request, close }: Owner & { request: ReferenceRequest; close: () => void }) {
  const inAppTabs = usePageTabsEnabled();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const database = request.mode === "embedded";
  const kind = database ? "database" : "page";
  const name = query.trim();
  // Any page can be linked or previewed; only a database can be embedded.
  const { pages: matches, pending } = usePagePicks(name, { exclude: pageId, kind: database ? "database" : undefined, limit: 20 });
  // Enter before the server answered, with nothing matching yet: a row may still match, so
  // decide when the answer is in rather than create a page with that name.
  const enterWhenReady = useRef(false);
  useEffect(() => {
    if (!enterWhenReady.current || pending) return;
    enterWhenReady.current = false;
    void choose(matches[0]?.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);
  // The first row creates a child. Typing selects an existing match when possible.
  const index = Math.min(selected ?? (name && matches.length ? 1 : 0), matches.length);
  const choose = async (target?: string) => {
    if (busy || !editor.isEditable || !editor.getBlock(request.id)) return;
    setBusy(true);
    // Browsers can block a new tab after the async create. Reserve it during
    // the click or Enter press, and never leave a blank tab on failure.
    let tab: Window | null = null;
    try {
      if (!target && !inAppTabs) {
        tab = window.open("about:blank", "_blank");
        if (tab) {
          tab.opener = null;
          tab.document.title = database ? "Creating database…" : "Creating page…";
        }
      }
      const id = target ?? (await createPage({ parentId: pageId, title: name, kind })).id;
      const block = editor.getBlock(request.id);
      if (!block || !editor.isEditable || !editor.prosemirrorView?.dom.isConnected) {
        tab?.close();
        close();
        return;
      }
      const ref = request.mode === "link" ? pageLinkParagraph(id)
        : { type: "page", props: { pageId: id, display: request.mode } };
      // Leave a blank line ready for typing, reusing the slash command's line.
      if (block.type === "paragraph" && !block.content?.length && !block.children?.length) {
        editor.insertBlocks([ref], block, "before");
        editor.setTextCursorPosition(block, "start");
      } else {
        const [, next] = editor.insertBlocks([ref, { type: "paragraph" }], block, "after");
        editor.setTextCursorPosition(next, "start");
      }
      close();
      // Restore the insertion point after the picker unmounts, including when
      // the parent stays open behind a separate browser tab.
      if (target || tab) {
        requestAnimationFrame(() => { if (editor.prosemirrorView?.dom.isConnected) editor.focus(); });
      }
      if (target) return;
      if (inAppTabs) {
        openPageTab(id);
      } else if (tab) {
        if (!tab.closed) {
          tab.location.replace(pageHref(id));
          tab.focus();
        }
      } else {
        openPage(id); // Popup blocked. Back still returns to the parent.
      }
    } catch (error) {
      tab?.close();
      toast(error instanceof Error ? error.message : "Couldn't insert the reference");
      setBusy(false);
    }
  };
  return <Popover anchor={request.rect} width={328} onClose={() => { if (!busy) close(); }}>
    <input autoFocus className="lit-ref-input" aria-label={database ? "Choose a database" : "Choose a page"} placeholder={database ? "Find or create a database…" : "Find or create a page…"}
      value={query} disabled={busy} onChange={e => { setQuery(e.target.value); setSelected(null); }}
      onKeyDown={e => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          if (pending && !matches.length && name) enterWhenReady.current = true;
          else void choose(matches[index - 1]?.id);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          const next = Math.max(0, Math.min(matches.length, index + (e.key === "ArrowDown" ? 1 : -1)));
          setSelected(next);
          e.currentTarget.nextElementSibling?.children[next]?.scrollIntoView({ block: "nearest" });
        }
      }} />
    <div className="lit-ref-results">
      <MenuItem icon={<I.Plus />} active={index === 0} label={name ? `Create ${kind} “${name}”` : `New ${kind}`} onClick={() => void choose()} />
      {matches.map((p, i) => <MenuItem key={p.id} active={index === i + 1} icon={<PageIcon icon={p.icon} kind={p.kind} />}
        label={p.title || "Untitled"} hint={pageHint(p)} onClick={() => void choose(p.id)} />)}
    </div>
  </Popover>;
}

export function PageReferences({ editor, pageId, editable }: Owner & { editable: boolean }) {
  const store = referenceSlots(editor);
  const slots = useSyncExternalStore(store.subscribe, store.read);
  return slots.map(slot => createPortal(<Reference editor={editor} pageId={pageId} editable={editable} slot={slot} />, slot.host, slot.id));
}

function Excerpt({ id, updatedAt }: { id: string; updatedAt: number }) {
  const text = useQuery({
    queryKey: ["page-excerpt", id, updatedAt],
    queryFn: async () => (await api<string>(`pages/${encodeURIComponent(id)}/markdown`))
      .split("\n").slice(1).join(" ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[#*_>`]/g, "").replace(/\s+/g, " ").trim().slice(0, 240),
    retry: false,
  });
  return <>{text.isPending ? "Loading…" : text.isError ? "Preview unavailable" : text.data || "Empty page"}</>;
}

function Reference({ editor, pageId, editable, slot }: Owner & { editable: boolean; slot: ReferenceSlot }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const { pageId: target, display, viewId } = slot.props;
  const { data: boot } = useBootstrap();
  const source = boot && treeMap(boot.tree).get(target);
  const valid = target !== pageId && /^[a-z0-9_-]+$/i.test(target);
  const detail = usePage(valid && (display !== "link" || anchor) ? target : null);
  const data = detail.isSuccess && !detail.data.page.deletedAt && detail.data.page.id === target &&
    (!detail.data.page.workspaceId || detail.data.page.workspaceId === boot?.workspace?.id) ? detail.data : undefined;
  const db = data?.page.kind === "database" ? data.database : null;
  useEffect(() => {
    const root = slot.host.parentElement;
    if (!root || !editable || display !== "link") return;
    // The space after a page link is the end of the line. Avoid ProseMirror
    // selecting the whole block on press, then enter text mode on click.
    const gap = (e: MouseEvent) => e.target === root && e.button === 0 &&
      !e.defaultPrevented && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
    const down = (e: MouseEvent) => {
      if (gap(e)) e.preventDefault();
    };
    const edit = (e: MouseEvent) => {
      if (!gap(e) || !editor.isEditable || !root.isConnected) return;
      const block = editor.getBlock(slot.id);
      const ctl = editorKeys(editor);
      if (!ctl || !isPageLink(block) || block.props.pageId !== target) return;
      e.preventDefault();
      e.stopPropagation();
      ctl.clearSelection();
      ctl.setType([slot.id], "paragraph");
      editor.setTextCursorPosition(slot.id, "end");
      editor.focus();
    };
    root.addEventListener("mousedown", down);
    root.addEventListener("click", edit);
    return () => {
      root.removeEventListener("mousedown", down);
      root.removeEventListener("click", edit);
    };
  }, [display, editable, editor, slot, target]);
  useEffect(() => {
    const root = slot.host.parentElement;
    if (!root || !editable) return;
    // Capture before the title opens the source page menu. Rows, cells and
    // database controls keep their own context menus.
    const context = (event: MouseEvent) => {
      if (event.shiftKey || event.defaultPrevented || !editor.isEditable ||
          !(event.target instanceof Element) || event.target.closest(".lit-db")) return;
      const ctl = editorKeys(editor);
      if (!ctl) return;
      event.preventDefault();
      event.stopPropagation();
      const selected = ctl.selectedIds();
      ctl.openBlockMenu(selected.includes(slot.id) ? selected : [slot.id], new DOMRect(event.clientX, event.clientY, 0, 0));
    };
    root.addEventListener("contextmenu", context, true);
    return () => root.removeEventListener("contextmenu", context, true);
  }, [editable, editor, slot]);
  const change = (props: Partial<ReferenceSlot["props"]>) => {
    setAnchor(null);
    if (editable) changeReference(editor, slot.id, target, props);
  };
  return <>
    {display === "embedded" && db && <a className="lit-ref-source" {...pageLink(target)}
      title="Open source database" aria-label="Open source database">
      <span>Open source</span>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.75 12.25 12 4M4.5 4H12v7.5" />
      </svg>
    </a>}
    {editable && display !== "link" && <button type="button" className="lit-ref-options" aria-label="Change display" title="Change display"
      onClick={e => setAnchor(e.currentTarget)}><I.Dots size={17} /></button>}
    {anchor && <Popover anchor={anchor} placement="bottom-end" onClose={() => setAnchor(null)} width={218}>
      <div className="lit-menu-label-row">Display as</div>
      <LinkDisplay current={display} canEmbed={!!db || source?.kind === "database"} onChange={display => change({ display })} />
      {display === "embedded" && db && db.views.length > 1 && <>
        <MenuDivider />
        <div className="lit-menu-label-row">Default view</div>
        {db.views.map(v => <MenuItem key={v.id} label={v.name} active={(viewId || db.views[0].id) === v.id} onClick={() => change({ viewId: v.id })} />)}
      </>}
    </Popover>}
    {display !== "link" && (!data ? <div className="lit-ref-summary lit-preview-summary">{valid && detail.isPending ? "Loading…" : "Page unavailable"}</div>
      : display === "embedded" && db ?
        <PageAccessProvider value={data.access ?? null}>
          <DatabaseView pageId={target} schema={db} locked={data.page.locked} embed={{ hostId: pageId, blockId: slot.id, editable, viewId }} />
        </PageAccessProvider>
      : <a className="lit-ref-summary lit-preview-summary" {...pageLink(target)} dir="auto">
        {db ? <><span>Database</span>{db.views.map(v => <span key={v.id}>{v.name}</span>)}</>
          : <Excerpt id={target} updatedAt={data.page.updatedAt} />}
      </a>)}
  </>;
}
