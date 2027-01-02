// Feeds page titles/icons to editor links (mentions and sub-page blocks).
import { setPageResolver, notifyPageInfoChanged } from "../../../shared/schema";
import { api, keys, queryClient, treeNode, type Bootstrap } from "./api";
import type { EventMessage } from "../../../shared/types";

type Info = { title: string; icon: string | null; exists: boolean };
const extra = new Map<string, Info>();
const pending = new Set<string>();
let timer: number | undefined;

const same = (a: Info | undefined, b: Info) => !!a && a.title === b.title && a.icon === b.icon && a.exists === b.exists;

/** Stores new info and repaints links only when something they show changed. */
function apply(infos: Iterable<[string, Info]>) {
  let changed = false;
  for (const [id, info] of infos) {
    if (same(extra.get(id), info)) continue;
    extra.set(id, info);
    changed = true;
  }
  if (changed) notifyPageInfoChanged();
}

function fromTree(id: string): Info | undefined {
  const n = treeNode(id);
  return n ? { title: n.title, icon: n.icon, exists: true } : undefined;
}

export function knownPageTitle(id: string) {
  const info = fromTree(id) ?? extra.get(id);
  return info?.exists ? info.title : undefined;
}

/** Looks pages up in one batch. Links keep what they show until the answer comes. */
function request(...ids: string[]) {
  const fresh = ids.filter((id) => !pending.has(id));
  if (!fresh.length) return;
  fresh.forEach((id) => pending.add(id));
  clearTimeout(timer);
  timer = window.setTimeout(async () => {
    const ids = [...pending];
    pending.clear();
    // The server answers for every id (exists: false when out of reach), so new pages repaint.
    const res = await api<Record<string, Info>>("pages/info", { body: { ids } }).catch(() => ({}));
    apply(Object.entries(res));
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
  // Live changes update these titles in place. Clearing them made every link to a row show
  // "Untitled" until it was looked up again, on each edit anywhere in the workspace.
  window.addEventListener("literacy:event", (e) => {
    const msg = (e as CustomEvent<EventMessage>).detail;
    switch (msg.type) {
      case "rows":
        apply(msg.rows.filter((r) => extra.has(r.id)).map((r) => [r.id, { title: r.title, icon: r.icon ?? null, exists: !r.deletedAt }]));
        break;
      case "page":
      case "database":
        if (extra.has(msg.id)) request(msg.id);
        break;
      case "tree":
      case "access":
        // Moved, restored, deleted or shared differently: pages can come into or out of reach.
        request(...extra.keys());
        break;
    }
  });
}
