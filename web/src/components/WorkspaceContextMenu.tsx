import { useEffect, useState } from "react";
import { currentPageId, showPageContextMenu } from "../lib/router";
import { workspaceKeys } from "../lib/shortcuts";
import { downloadFile, uploadAttachment, type Attachment } from "./editor/attachments";
import { isPhone } from "../lib/phone";
import { copyLink, copyText, hintOf } from "./PageMenu";
import { ContextMenu } from "./ContextMenu";
import { MenuItem } from "./Popover";
import { createAndOpen } from "./Sidebar";
import { I } from "./Icons";
import { toast } from "./Toast";

type Target = { x: number; y: number; text?: string; workspace?: boolean; url?: string; image?: boolean; download?: Attachment };

// Run last, after the editor, rows, page links and other specific handlers.
export function WorkspaceContextMenu({ pageId, canCreate, search, sidebarOpen, toggleSidebar }: {
  pageId: string | null; canCreate: boolean; search: () => void; sidebarOpen: boolean; toggleSidebar: () => void;
}) {
  const [at, setAt] = useState<Target | null>(null);
  useEffect(() => {
    const onContext = (e: MouseEvent) => {
      const el = e.target;
      if (e.defaultPrevented || e.shiftKey || !(el instanceof Element) || isPhone()) return;
      if (el.closest("input, textarea, select, audio, video, iframe")) return;
      const point = { x: e.clientX, y: e.clientY };
      const link = el.closest<HTMLAnchorElement>("a[href]");
      const image = el.closest<HTMLImageElement>("img");
      const selection = window.getSelection();
      const text = selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(el)
        ? selection.toString() : undefined;
      if (link || (image && !el.closest("button, [role=button]"))) {
        const url = link?.href || image?.currentSrc;
        if (!url || !/^(https?:|mailto:|tel:|blob:)/i.test(url)) return;
        e.preventDefault();
        const id = link?.origin === location.origin && !link.search && !link.hash && currentPageId(link.pathname);
        if (id && !text) return showPageContextMenu(id, point.x, point.y);
        const block = !link && image?.closest<HTMLElement>('[data-content-type="image"]');
        const file = block
          ? uploadAttachment(url, block.dataset.name, block.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id)
          : uploadAttachment(url, link?.textContent || image?.alt);
        const download = file && !file.canOpen ? file : undefined;
        setAt({ ...point, url, text, image: !link, download });
        return;
      }
      if (el.closest('[contenteditable=true]')) return;
      if (text) {
        e.preventDefault();
        return setAt({ ...point, text, workspace: !!el.closest(".lit-empty-workspace") });
      }
      // Don't act on the page underneath an unrelated dialog or menu.
      if (!el.closest(".lit-main, .lit-db-peek, .lit-help-btn")) return;
      const preview = el.closest<HTMLElement>(".lit-db-peek");
      const id = preview ? preview.dataset.pageId : pageId;
      e.preventDefault();
      if (id && !el.closest(".lit-page")?.querySelector(".lit-deleted-banner") && !el.closest(".lit-help-btn, .lit-notfound")) {
        return showPageContextMenu(id, point.x, point.y);
      }
      setAt({ ...point, workspace: true });
    };
    window.addEventListener("contextmenu", onContext);
    return () => window.removeEventListener("contextmenu", onContext);
  }, [pageId]);
  if (!at) return null;
  const { text, url, image } = at;
  const copy = (value: string) => void copyText(value).then(() => toast("Copied to clipboard"), () => toast("Couldn't copy"));
  return (
    <ContextMenu at={at} close={() => setAt(null)}>
      {text && <MenuItem icon={<I.Copy />} label="Copy" hint={hintOf("Mod+C")} onClick={() => copy(text)} />}
      {url && <>
        <MenuItem icon={image ? <I.Image /> : <I.Link />} label={image ? "View original image" : "Open link"}
          onClick={() => at.download ? downloadFile(at.download) : window.open(url, "_blank", "noopener,noreferrer")} />
        <MenuItem icon={<I.Copy />} label={image ? "Copy image address" : "Copy link"} onClick={() => image ? copy(url) : copyLink(url)} />
      </>}
      {at.workspace && <>
        <MenuItem icon={<I.Search />} label="Search" hint={hintOf(workspaceKeys.search[0])} onClick={search} />
        {canCreate && <MenuItem icon={<I.Edit />} label="New private page"
          onClick={() => void createAndOpen({ parentId: null, isPrivate: true })} />}
        <MenuItem icon={<I.SidebarToggle />} label={sidebarOpen ? "Close sidebar" : "Open sidebar"} onClick={toggleSidebar} />
      </>}
    </ContextMenu>
  );
}
