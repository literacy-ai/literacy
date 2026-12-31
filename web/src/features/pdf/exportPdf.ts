import { contentRefs } from "../../../../shared/contentRefs";
import { api, currentWorkspaceId, keys, queryClient, type Bootstrap } from "../../lib/api";
import { pdfImages } from "./images";
import { pdfPageNames, pdfSnapshot, type PdfSnapshot } from "./snapshot";

export type PdfSection = PdfSnapshot & { children: string[] };
export type PdfData = {
  sections: PdfSection[];
  origin: string;
  pages: Map<string, string>;
  people: Map<string, string>;
  images: Awaited<ReturnType<typeof pdfImages>>;
};

// A suggested name must be usable on Windows too. Leave room for browser-added suffixes.
function filename(title: string) {
  const clean = title.normalize().replace(/[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  const utf8 = new TextEncoder();
  let base = "";
  for (const char of clean) {
    if (utf8.encode(base + char).length > 200) break;
    base += char;
  }
  base = base.replace(/[. ]+$/, "") || "Untitled";
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(base)) base = "_" + base;
  return base;
}

// Each export owns a worker, so closing the dialog also stops layout and releases image/font data.
async function render(data: PdfData, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./render.worker.tsx", import.meta.url), { type: "module" });
  try {
    return await new Promise<Blob>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      worker.onerror = reject;
      worker.onmessage = ({ data }) => data instanceof Blob ? resolve(data) : reject(new Error("PDF rendering failed"));
      worker.postMessage(data);
    });
  } finally {
    worker.terminate();
  }
}

// Only walk visible, non-template descendants, in sidebar order. A database
// exports as its view. Do not turn filtered-out rows into additional pages.
function subtree(pageId: string, tree: Bootstrap["tree"]) {
  const children = new Map<string, string[]>();
  const databases = new Set(tree.filter(p => p.kind === "database").map(p => p.id));
  for (const p of tree) {
    if (!p.parentId || p.isTemplate || databases.has(p.parentId)) continue;
    if (!children.has(p.parentId)) children.set(p.parentId, []);
    children.get(p.parentId)!.push(p.id);
  }
  const ids = new Set<string>();
  const stack = [pageId];
  while (stack.length) {
    const id = stack.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    stack.push(...(children.get(id) ?? []).slice().reverse());
  }
  return [...ids];
}

async function pdfDocument(ids: string[], tree: Bootstrap["tree"], signal: AbortSignal) {
  const sections: PdfSection[] = [];
  for (const id of ids) {
    const snapshot = await pdfSnapshot(id, signal);
    const children = snapshot.blocks.some(b => b.type === "subpages")
      ? tree.filter(n => n.parentId === id && !n.isTemplate).sort((a, b) => a.position - b.position).map(n => n.id)
      : [];
    sections.push({ ...snapshot, children });
  }
  const blocks = sections.flatMap(s => s.blocks);
  const refs = contentRefs(blocks);
  const [images, pages] = await Promise.all([
    pdfImages(blocks, signal), pdfPageNames([...refs.pages, ...sections.flatMap(s => s.children)], signal),
  ]);
  const boot = queryClient.getQueryData<Bootstrap>(keys.bootstrap);
  const people = new Map(boot?.users.filter(u => refs.users.has(u.id)).map(u => [u.id, u.name]));
  const blob = await render({ sections, images, pages, people, origin: location.origin }, signal);
  return { blob, name: filename(sections[0].title) + ".pdf" };
}

async function markdownDocument(ids: string[], tree: Bootstrap["tree"], signal: AbortSignal) {
  const parts: string[] = [];
  for (const id of ids) {
    if (parts.length) parts.push("\n\n---\n\n");
    parts.push(await api<string>(`pages/${encodeURIComponent(id)}/markdown`, { signal }));
  }
  const title = tree.find(p => p.id === ids[0])?.title ?? "";
  return { blob: new Blob(parts, { type: "text/markdown;charset=utf-8" }), name: filename(title) + ".md" };
}

export async function exportPage(pageId: string, format: "pdf" | "markdown", includeSubpages: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  const workspace = currentWorkspaceId();
  const boot = queryClient.getQueryData<Bootstrap>(keys.bootstrap);
  const tree = includeSubpages ? await api<Bootstrap["tree"]>("tree", { signal }) : boot?.tree ?? [];
  const ids = includeSubpages ? subtree(pageId, tree) : [pageId];
  const { blob, name } = await (format === "pdf" ? pdfDocument : markdownDocument)(ids, tree, signal);
  // Each read above checks access. Recheck once more after long exports in case a
  // page was unshared while another was being read or rendered.
  const allowed = await pdfPageNames(ids, signal, true);
  signal.throwIfAborted();
  if (ids.some(id => !allowed.has(id)) || currentWorkspaceId() !== workspace ||
      queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.user.id !== boot?.user.id)
    throw new Error("Page or workspace changed");
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(blob);
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 60_000);
}
