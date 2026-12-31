// Fractions of the original image in thousandths. Integer coordinates are stable
// across resizes, collaboration, copy/paste and PDF rasterization.
export type Crop = { left: number; top: number; right: number; bottom: number };
export const fullImage: Crop = { left: 0, top: 0, right: 1000, bottom: 1000 };
export const minCrop = 20;

export function imageCrop(raw: unknown): Crop | undefined {
  if (typeof raw !== "string" || !/^\d{1,4}(,\d{1,4}){3}$/.test(raw)) return;
  const [left, top, right, bottom] = raw.split(",").map(Number);
  if (right > 1000 || bottom > 1000 || right - left < minCrop || bottom - top < minCrop) return;
  return { left, top, right, bottom };
}

export function cropValue({ left, top, right, bottom }: Crop) {
  return left || top || right !== 1000 || bottom !== 1000 ? [left, top, right, bottom].join(",") : "";
}

// The same upload can appear several times with different crops in one PDF.
export function croppedImageKey(url: string, value: unknown) {
  return imageCrop(value) ? url + "\0" + value : url;
}

// Leave BlockNote's native resize handles, alignment and caption outside the
// clipping window. Only the displayed pixels change. The source stays intact.
export function displayCrop(image: HTMLImageElement, crop: Crop) {
  const width = crop.right - crop.left, height = crop.bottom - crop.top;
  const show = () => {
    if (!image.naturalWidth || !image.naturalHeight) return;
    const frame = document.createElement("div");
    frame.className = "lit-cropped-image";
    frame.style.width = image.naturalWidth + "px";
    frame.style.aspectRatio = (image.naturalWidth * width) + " / " + (image.naturalHeight * height);
    image.style.width = 100000 / width + "%";
    image.style.left = -100 * crop.left / width + "%";
    image.style.top = -100 * crop.top / height + "%";
    image.replaceWith(frame);
    frame.append(image);
  };
  if (image.complete && image.naturalWidth) show();
  else image.addEventListener("load", show, { once: true });
}
