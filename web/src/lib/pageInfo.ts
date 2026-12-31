// Feeds page titles/icons to editor links (mentions and sub-page blocks).
import { setPageResolver, notifyPageInfoChanged } from "../../../shared/schema";
import { api, keys, queryClient, treeNode, type Bootstrap } from "./api";

type Info = { title: string; icon: string | null; exists: boolean };
const extra = new Map<string, Info>();
const pending = new Set<string>();
let timer: number | undefined;

function fromTree(id: string): Info | undefined {
  const n = treeNode(id);
  return n ? { title: n.title, icon: n.icon, exists: true } : undefined;
}

export function knownPageTitle(id: string) {
  const info = fromTree(id) ?? extra.get(id);
  return info?.exists ? info.title : undefined;
}

function request(id: string) {
  if (pending.has(id)) return;
  pending.add(id);
  clearTimeout(timer);
  timer = window.setTimeout(async () => {
    const ids = [...pending];
    pending.clear();
    const res = await api<Record<string, Info>>("pages/info", { body: { ids } }).catch(() => ({}));
    for (const [k, v] of Object.entries(res)) extra.set(k, v);
    notifyPageInfoChanged();
  }, 30);
}

export function installPageResolver() {
  setPageResolver((id) => {
    const t = fromTree(id);
    if (t) return t;
    const e = extra.get(id);
    if (!e) request(id);
    return e;
  }, (id) => {
    const tree = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.tree ?? [];
    return tree.filter((n) => n.parentId === id && !n.isTemplate).sort((a, b) => a.position - b.position);
  });
  queryClient.getQueryCache().subscribe((ev) => {
    if (ev.query.queryKey[0] === "bootstrap" && ev.type === "updated") notifyPageInfoChanged();
    if (ev.query.queryKey[0] === "page" && ev.type === "updated") {
      const p = (ev.query.state.data as any)?.page;
      // What links show now: the tree wins over details, so a page in it changes nothing here.
      const was = p && (fromTree(p.id) ?? extra.get(p.id));
      // Only a real change repaints links: a page loaded ahead of a click (prefetch on press) must
      // not replace the link under the pointer, or the browser drops the click.
      if (p && (!was || was.title !== p.title || was.icon !== p.icon || was.exists !== !p.deletedAt)) {
        extra.set(p.id, { title: p.title, icon: p.icon, exists: !p.deletedAt });
        notifyPageInfoChanged();
      }
    }
  });
  window.addEventListener("literacy:event", () => {
    extra.clear();
    notifyPageInfoChanged();
  });
}
