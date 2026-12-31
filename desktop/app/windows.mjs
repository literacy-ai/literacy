import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

// Reuse storage slots, but never give a new window a closed window's tabs.
export function newWindowId(windows) {
  const slots = new Set([...windows].map(w => w.id.split(":")[0]));
  let slot = 0;
  while (slots.has(String(slot))) slot++;
  return slot + ":" + randomUUID();
}

export function windowFrame(win) {
  const maximized = win.isMaximized() || win.isFullScreen();
  return { maximized, bounds: maximized ? win.getNormalBounds() : win.getBounds() };
}

// "Move tab to new window": the new window keeps the old one's size and sits just below and
// right of it, on one display's work area.
export function tabWindowFrame(source, areas) {
  const inside = (a, p) => p.x >= a.x && p.x < a.x + a.width && p.y >= a.y && p.y < a.y + a.height;
  const anchor = { x: source.x + source.width / 2, y: source.y + source.height / 2 };
  const distance = a => Math.hypot(
    Math.max(a.x - anchor.x, 0, anchor.x - (a.x + a.width)),
    Math.max(a.y - anchor.y, 0, anchor.y - (a.y + a.height)));
  const area = areas.find(a => inside(a, anchor)) ?? [...areas].sort((a, b) => distance(a) - distance(b))[0];
  const width = Math.min(source.width, area.width);
  const height = Math.min(source.height, area.height);
  return {
    x: Math.round(Math.min(Math.max(source.x + 32, area.x), area.x + area.width - width)),
    y: Math.round(Math.min(Math.max(source.y + 32, area.y), area.y + area.height - height)),
    width, height,
  };
}

// A tab dragged off its strip, at a screen point: the window whose tab strip is there, with
// the point's x in that page's CSS pixels. Windows go front to back as
// { key, content (screen bounds), zoom, bar (the strip's rect in the page, if known) };
// the frontmost one under the point decides, even when its strip is elsewhere.
export function tabDropTarget(point, windows) {
  for (const { key, content: c, zoom, bar } of windows) {
    if (point.x < c.x || point.x >= c.x + c.width || point.y < c.y || point.y >= c.y + c.height) continue;
    const x = (point.x - c.x) / zoom;
    const y = (point.y - c.y) / zoom;
    return bar && x >= bar.left && x <= bar.right && y >= bar.top - 16 && y <= bar.bottom + 16 ? { key, x } : null;
  }
  return null;
}

export function snapshot(windows, current) {
  const frames = [...windows].filter(w => !w.win.isDestroyed() && w.origin === current?.origin);
  // Create the foreground window last.
  frames.sort((a, b) => Number(a === current) - Number(b === current));
  return { origin: current?.origin, frames: frames.map(({ id, win }) => ({ id, ...windowFrame(win) })) };
}

export function saveWindows(file, state) {
  try {
    writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch {
    console.warn("Could not save the window layout.");
  }
}

export function readWindows(file, origin, displays) {
  if (!origin) return [];
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    if (state.origin !== origin || !Array.isArray(state.frames)) return [];
    const slots = new Set();
    const frames = [];
    for (const { id, bounds, maximized } of state.frames) {
      if (typeof id !== "string" || !/^\d+:[a-f0-9-]{36}$/.test(id)) continue;
      const slot = id.split(":")[0];
      if (slots.has(slot)) continue;
      slots.add(slot);
      const { x, y, width, height } = bounds;
      if (![x, y, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0) continue;
      // A monitor may have been unplugged since the last session.
      const display = displays.find(d => x < d.x + d.width - 60 && x + width > d.x + 60 &&
        y >= d.y - 32 && y < d.y + d.height - 32);
      frames.push({ id, maximized: maximized === true,
        bounds: display ? { x, y, width, height } : undefined });
    }
    return frames;
  } catch { return []; }
}
