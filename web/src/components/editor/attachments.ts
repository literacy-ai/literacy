import type { MouseEvent } from "react";
import { linkFilename, originalFilename } from "../../../../shared/filename";
import { isMobileApp } from "../../lib/mobileApp";
import { isDesktopWindow } from "../../lib/shortcuts";

export type Attachment = {
  href: string;
  name: string;
  kind: "PDF" | "Image" | "Video" | "Audio" | "Text" | "File";
  canOpen: boolean;
  blockId?: string;
  named?: boolean;
};

// These are served as attachments. Try the browser's image decoder, never
// navigate to them or put them in an active document (especially SVG).
const imageDownloads = /^(svg|heic|heif|tiff?|apng|jfif|jxl)$/;

// The stored extension determines the viewer. Labels and link text can be renamed.
// Only formats served inline by fileHeaders in server/storage.ts open in a new tab.
function fileKind(ext: string): Attachment["kind"] {
  if (ext === "pdf") return "PDF";
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico)$/.test(ext) || imageDownloads.test(ext)) return "Image";
  if (/^(mp4|webm|mov|m4v)$/.test(ext)) return "Video";
  if (/^(mp3|wav|ogg|m4a|flac)$/.test(ext)) return "Audio";
  if (/^(txt|md|markdown|csv|tsv|log|json|jsonl|ya?ml|toml|ini|xml|html?|css|js|jsx|ts|tsx|py|rb|go|rs|java|c|cpp|h|sh|sql|diff|patch)$/.test(ext)) return "Text";
  return "File";
}

export function uploadAttachment(src?: string, label?: string | null, blockId?: string): Attachment | null {
  if (!src || !URL.canParse(src, location.href)) return null;
  const url = new URL(src, location.href);
  if (url.origin !== location.origin || url.username || url.password) return null;
  const match = /^\/uploads\/[a-z0-9]{16}(?:\.([a-z0-9_-]{1,32}))?$/i.exec(url.pathname);
  if (!match) return null;
  const ext = match[1]?.toLowerCase() ?? "";
  const name = originalFilename(label ?? "");
  const kind = fileKind(ext);
  // The page only knows the block name or link label. Keep any suffix it
  // provides, even when the stored key has a different or generic extension.
  const addExtension = ext && (!name || (blockId && ext !== "bin" && !name.includes(".") && !/[\\/]/.test(label ?? "")));
  return {
    href: url.href, kind, blockId,
    // Descriptive link text and generated placeholders are not file names.
    named: !!(blockId ? name : linkFilename(label ?? "")),
    // Desktop turns new tabs for uploads into a second, unnamed download.
    canOpen: !isMobileApp() && !isDesktopWindow() && kind !== "Text" && kind !== "File" && !imageDownloads.test(ext),
    name: (name ?? "File") + (addExtension ? "." + ext : ""),
  };
}

export function imageUrl(src?: string) {
  const url = src && URL.canParse(src, location.href) ? new URL(src, location.href) : null;
  return url && ["http:", "https:"].includes(url.protocol) ? url : null;
}

// WebKit can prefer the visible label over an inline response's filename.
// Request attachment disposition for explicit saves, leaving previews inline.
export function downloadHref({ href, name, named }: Attachment) {
  const url = new URL(href, location.href);
  if (uploadAttachment(href)) {
    url.searchParams.set("download", "1");
    if (named) url.searchParams.set("filename", name);
    else url.searchParams.delete("filename");
  }
  return url.href;
}

export function downloadFile(file: Attachment) {
  const a = document.createElement("a");
  a.href = downloadHref(file);
  a.download = file.name;
  a.click();
}

// Embedded images can also come from external URLs. Never send them through the upload readers.
export function inlineImage(url: URL, name?: string): Attachment {
  const file = uploadAttachment(url.href, name);
  if (file?.kind === "Image") return file;
  // Linked SVGs also belong in an <img>, never a new document. External
  // sources don't necessarily have our uploads' sandbox and download headers.
  const svg = /\.svgz?$/i;
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { /* Keep the original path. */ }
  return {
    href: url.href, name: name || "Image", kind: "Image",
    canOpen: !file && !svg.test(path) && !svg.test(name ?? ""),
  };
}

export function blockAttachment(block?: { id: string; type: string; props: Record<string, unknown> }) {
  if (!block || typeof block.props.url !== "string") return null;
  const name = typeof block.props.name === "string" ? block.props.name : undefined;
  if (!["file", "audio", "video", "image"].includes(block.type)) return null;
  const url = imageUrl(block.props.url);
  if (!url || url.username || url.password) return null;
  const upload = uploadAttachment(url.href, name, block.id);
  // An existing player can have a generic upload extension. Keep it in the
  // media decoder when switched back, without enabling document navigation.
  const type = block.type === "file" ? block.props.mediaType : block.type;
  if (upload) {
    if (upload.kind === "File" && (type === "image" || type === "audio" || type === "video")) {
      upload.kind = type === "image" ? "Image" : type === "audio" ? "Audio" : "Video";
    }
    return upload;
  }
  if (type === "image") return { ...inlineImage(url, name), blockId: block.id };
  if (type !== "audio" && type !== "video") return upload;
  const kind = type === "audio" ? "Audio" : "Video";
  return { href: url.href, kind, name: name || kind, blockId: block.id, canOpen: false } satisfies Attachment;
}

export function attachmentClick(e: MouseEvent, open: (file: Attachment) => void, getBlock?: (id: string) => Parameters<typeof blockAttachment>[0]) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !(e.target instanceof Element)) return;
  const target = e.target.closest("a[href], .bn-file-name-with-icon");
  if (!target || target.hasAttribute("download")) return;
  const content = target.closest<HTMLElement>("[data-content-type]");
  const id = content?.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
  const file = target instanceof HTMLAnchorElement
    ? uploadAttachment(target.href, target.textContent)
    : id && getBlock ? blockAttachment(getBlock(id)) : uploadAttachment(content?.dataset.url, content?.dataset.name, id);
  if (!file) return;
  e.preventDefault();
  e.stopPropagation();
  // A normal navigation can lose the name, and always does in Desktop.
  if (file.kind === "File" && target instanceof HTMLAnchorElement) downloadFile(file);
  else open(file);
}
