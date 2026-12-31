import { localNavigation } from "./policy.mjs";

// Only the workspace page itself may write to the clipboard or show system
// notifications. Frames from other origins, including embeds, get nothing.
export function allowPermission(permission, details, origin) {
  return (permission === "clipboard-sanitized-write" || permission === "notifications") &&
    details?.isMainFrame === true && localNavigation(details.requestingUrl, origin);
}

// The page decides the count. Anything that isn't a plain count clears it.
export function unreadCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 9999 ? value : 0;
}

// Windows on the same server show the same Inbox, so take the largest count
// rather than adding them up.
export function totalUnread(counts) {
  let total = 0;
  for (const count of counts) total = Math.max(total, unreadCount(count));
  return total;
}

export function badgeText(count) {
  return !count ? "" : count > 99 ? "99+" : String(count);
}

export function unreadLabel(count) {
  return count === 1 ? "1 unread notification" : count + " unread notifications";
}

// A page can ask to come forward without a real click, so cap how often.
export function throttle(interval, now = Date.now) {
  let last = -Infinity;
  return () => {
    const time = now();
    if (time - last < interval) return false;
    last = time;
    return true;
  };
}

// A red dot with a white edge for the Windows taskbar overlay, as
// premultiplied BGRA. Sampling each pixel 4x4 times smooths the edges.
export function dotBitmap(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const center = size / 2;
  const outer = size / 2;
  const inner = outer - Math.max(1, size / 16);
  const red = [0x3d, 0x3d, 0xe0]; // BGR
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let edge = 0;
      let fill = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const distance = Math.hypot(x + (sx + 0.5) / 4 - center, y + (sy + 0.5) / 4 - center);
          if (distance <= inner) fill++;
          else if (distance <= outer) edge++;
        }
      }
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) pixels[i + c] = Math.round((red[c] * fill + 255 * edge) / 16);
      pixels[i + 3] = Math.round(255 * (fill + edge) / 16);
    }
  }
  return pixels;
}
