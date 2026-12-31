import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { newWindowId, readWindows, saveWindows, tabDropTarget, tabWindowFrame } from "../app/windows.mjs";

test("a new window can reuse a free slot without inheriting its tabs", () => {
  const first = { id: newWindowId([]) };
  const second = { id: newWindowId([first]) };
  const next = newWindowId([second]);
  assert.match(next, /^0:/);
  assert.notEqual(next, first.id);
});

test("layouts belong to one server and tolerate a missing monitor or damaged file", t => {
  const dir = mkdtempSync(join(tmpdir(), "window-layout-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "windows.json");
  const origin = "https://example.org";
  const screen = { x: 0, y: 0, width: 1200, height: 900 };
  const frame = { id: newWindowId([]), bounds: screen, maximized: true };
  saveWindows(file, { origin, frames: [frame] });
  assert.deepEqual(readWindows(file, "https://other.example.org", [screen]), []);
  assert.deepEqual(readWindows(file, origin, [screen]), [frame]);
  assert.deepEqual(readWindows(file, origin, [{ ...screen, x: 1200 }]), [{ ...frame, bounds: undefined }]);
  writeFileSync(file, "{");
  assert.deepEqual(readWindows(file, origin, [screen]), []);
});

test("a moved tab's window keeps the size, sits below the old one and stays on a display", () => {
  const left = { x: 0, y: 25, width: 1440, height: 875 };
  const right = { x: 1440, y: 0, width: 1920, height: 1080 };
  const source = { x: 100, y: 100, width: 1000, height: 700 };
  assert.deepEqual(tabWindowFrame(source, [left, right]), { x: 132, y: 132, width: 1000, height: 700 });
  // Near the bottom right of its display: pulled back inside.
  assert.deepEqual(tabWindowFrame({ ...source, x: 600, y: 300 }, [left, right]), { x: 440, y: 200, width: 1000, height: 700 });
  // Off every display (an unplugged monitor's coordinates): the nearest one.
  assert.deepEqual(tabWindowFrame({ ...source, x: -1500 }, [left, right]), { x: 0, y: 132, width: 1000, height: 700 });
  // A window larger than the display shrinks to fit it.
  assert.deepEqual(tabWindowFrame({ x: 1500, y: 0, width: 2400, height: 1200 }, [left, right]),
    { x: 1440, y: 0, width: 1920, height: 1080 });
});

test("a dragged tab drops on the strip of the frontmost window under the cursor", () => {
  const bar = { left: 240, top: 0, right: 900, bottom: 40 };
  const front = { key: "front", content: { x: 100, y: 100, width: 900, height: 600 }, zoom: 1, bar };
  const back = { key: "back", content: { x: 0, y: 0, width: 1200, height: 800 }, zoom: 1, bar };
  // On the front window's strip, in its page's pixels.
  assert.deepEqual(tabDropTarget({ x: 500, y: 120 }, [front, back]), { key: "front", x: 400 });
  // Just below a strip still counts; further down is the page.
  assert.deepEqual(tabDropTarget({ x: 500, y: 150 }, [front, back]), { key: "front", x: 400 });
  assert.equal(tabDropTarget({ x: 500, y: 300 }, [front, back]), null);
  // The back window's strip, where the front window doesn't cover it.
  assert.deepEqual(tabDropTarget({ x: 300, y: 20 }, [front, back]), { key: "back", x: 300 });
  // Left of the strip (the sidebar), outside every window, or a strip not reported yet: nothing.
  assert.equal(tabDropTarget({ x: 120, y: 20 }, [back]), null);
  assert.equal(tabDropTarget({ x: 1500, y: 20 }, [front, back]), null);
  assert.equal(tabDropTarget({ x: 300, y: 20 }, [{ ...back, bar: undefined }]), null);
  // Zoomed pages measure in larger CSS pixels.
  assert.deepEqual(tabDropTarget({ x: 600, y: 140 }, [{ ...front, zoom: 2 }]), { key: "front", x: 250 });
});
