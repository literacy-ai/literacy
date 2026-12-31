// The browser tab's title: "Page title | Literacy", with the unread inbox count in front, like
// "(2) Roadmap | Literacy". The title comes from the page tree first, so a rename shows in the tab
// as soon as it shows in the sidebar; pages outside the tree (database rows) use the page itself.
// The tab's icon is the page's icon (an emoji or an image); else the app's logo.
import { useEffect } from "react";
import { treeMap, usePage } from "./api";
import type { TreeNode } from "../../../shared/types";
import { useUnreadCount } from "../features/inbox/data";

const APP_ICON = "/favicon.svg";

/** The favicon for a page icon: an image as is, an emoji drawn into an SVG. */
export function faviconFor(icon: string | null | undefined): string {
  if (!icon) return APP_ICON;
  if (icon.startsWith("/") || icon.startsWith("http")) return icon;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" dominant-baseline="central" text-anchor="middle" font-size="88">${icon
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function setFavicon(href: string) {
  let link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") === href) return;
  link.type = href.startsWith("data:image/svg") || href.endsWith(".svg") ? "image/svg+xml" : "";
  link.href = href;
}

export function useTabTitle(pageId: string | null, tree: TreeNode[] | undefined) {
  const unread = useUnreadCount();
  const node = pageId && tree ? treeMap(tree).get(pageId) : undefined;
  const detail = usePage(node ? null : pageId);
  const own = detail.data?.page.id === pageId ? detail.data?.page : undefined;
  const pageTitle = node ? node.title : own?.title;
  const icon = node ? node.icon : own?.icon;
  useEffect(() => {
    const name = pageId && pageTitle !== undefined ? pageTitle.trim() || "Untitled" : null;
    document.title = `${unread > 0 ? `(${unread}) ` : ""}${name ? `${name} | ` : ""}Literacy`;
  }, [pageId, pageTitle, unread]);
  useEffect(() => {
    setFavicon(pageId ? faviconFor(icon) : APP_ICON);
  }, [pageId, icon]);
}
