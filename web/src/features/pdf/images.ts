import { croppedImageKey, fullImage, imageCrop, type Crop } from "../../../../shared/imageCrop";
import { uploadAttachment } from "../../components/editor/attachments";
import { calloutIcon } from "../../../../shared/pageIcon";

type PdfImage = { src: string; width: number; height: number };
const maxBytes = 12 * 1024 * 1024;

async function readUpload(href: string, signal: AbortSignal) {
  const res = await fetch(href, {
    mode: "same-origin", redirect: "error", signal, headers: { Range: `bytes=0-${maxBytes}` },
  });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    return;
  }
  const reader = res.body.getReader();
  const parts: BlobPart[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBytes) return;
      parts.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(parts, { type: res.headers.get("content-type") ?? "" });
}

// Keep SVG in the browser's image decoder. Only raster data goes to the PDF worker.
async function rasterize(blob: Blob, signal: AbortSignal, crop = fullImage) {
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const image = new Image();
  const cancel = () => image.removeAttribute("src");
  signal.addEventListener("abort", cancel);
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    const { naturalWidth: w, naturalHeight: h } = image;
    if (!w || !h || w * h > 24_000_000) return;
    const width = w * (crop.right - crop.left) / 1000;
    const height = h * (crop.bottom - crop.top) / 1000;
    const scale = Math.min(blob.type.startsWith("image/svg+xml") ? 3 : 1, 1440 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(image, w * crop.left / 1000, h * crop.top / 1000, width, height, 0, 0, canvas.width, canvas.height);
    const src = canvas.toDataURL(blob.type === "image/jpeg" ? "image/jpeg" : "image/png", 0.9);
    const pixels = canvas.width * canvas.height;
    canvas.width = canvas.height = 0;
    if (src.startsWith("data:image/")) return { image: { src, width, height }, pixels };
  } finally {
    signal.removeEventListener("abort", cancel);
    URL.revokeObjectURL(url);
  }
}

export async function pdfImages(blocks: any[], signal: AbortSignal): Promise<Map<string, PdfImage>> {
  const uploads = new Map<string, { href: string; crop?: Crop }>();
  function collect(items: any[]) {
    for (const block of items) {
      if (uploads.size >= 32) break;
      const url = block?.type === "image" ? block.props?.url
        : block?.type === "callout" ? calloutIcon(block.props?.emoji).upload : undefined;
      if (typeof url === "string") {
        const file = uploadAttachment(url);
        const raw = block.type === "image" ? block.props.crop : undefined;
        if (file?.kind === "Image") uploads.set(croppedImageKey(url, raw), { href: file.href, crop: imageCrop(raw) });
      }
      if (Array.isArray(block?.children)) collect(block.children);
    }
  }
  signal.throwIfAborted();
  collect(blocks);
  const images = new Map<string, PdfImage>();
  let remaining = 16 * 1024 * 1024;
  let remainingPixels = 16_000_000;
  // Bound both encoded data and decoded pixels, even for highly compressible images.
  const deadline = AbortSignal.any?.([signal, AbortSignal.timeout(15_000)]) ?? signal;
  for (const [key, { href, crop }] of uploads) {
    if (deadline.aborted) break;
    try {
      const blob = await readUpload(href, deadline);
      if (!blob) continue;
      const result = await rasterize(blob, deadline, crop);
      if (!result || result.image.src.length > remaining || result.pixels > remainingPixels) continue;
      const { image, pixels } = result;
      remaining -= image.src.length;
      remainingPixels -= pixels;
      images.set(key, image);
    } catch {
      // Missing, inaccessible or undecodable images use the document fallback.
    }
  }
  signal.throwIfAborted();
  return images;
}
