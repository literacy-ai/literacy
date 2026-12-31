import test from "node:test";
import assert from "node:assert/strict";
import { allowPermission, badgeText, dotBitmap, throttle, totalUnread, unreadCount, unreadLabel } from "../app/notifications.mjs";

const origin = "https://notes.example";

test("only the workspace page itself may notify or write to the clipboard", () => {
  const page = { isMainFrame: true, requestingUrl: origin + "/p/n" };
  assert.ok(allowPermission("notifications", page, origin));
  assert.ok(allowPermission("clipboard-sanitized-write", page, origin));
  for (const permission of ["media", "geolocation", "clipboard-read", "openExternal", "fullscreen", "unknown"]) {
    assert.equal(allowPermission(permission, page, origin), false);
  }
  assert.equal(allowPermission("notifications", { ...page, isMainFrame: false }, origin), false);
  assert.equal(allowPermission("notifications", { requestingUrl: page.requestingUrl }, origin), false);
  assert.equal(allowPermission("notifications", undefined, origin), false);
  for (const requestingUrl of ["https://notes.example.other/", "https://notes.example:8443/", "http://notes.example/",
    "file:///tmp/x.html", "data:text/html,x", undefined]) {
    assert.equal(allowPermission("notifications", { isMainFrame: true, requestingUrl }, origin), false);
  }
});

test("unread counts are plain integers from 0 to 9999", () => {
  assert.equal(unreadCount(0), 0);
  assert.equal(unreadCount(7), 7);
  assert.equal(unreadCount(9999), 9999);
  for (const value of [-1, 10000, 1.5, NaN, Infinity, "3", null, undefined, {}, [2], 2n]) {
    assert.equal(unreadCount(value), 0);
  }
});

test("the badge shows the largest count across windows", () => {
  assert.equal(totalUnread([]), 0);
  assert.equal(totalUnread([3, 0, 12]), 12);
  assert.equal(totalUnread(new Map([["a", 2], ["b", "99"]]).values()), 2);
  assert.equal(badgeText(0), "");
  assert.equal(badgeText(1), "1");
  assert.equal(badgeText(99), "99");
  assert.equal(badgeText(100), "99+");
  assert.equal(unreadLabel(1), "1 unread notification");
  assert.equal(unreadLabel(5), "5 unread notifications");
});

test("focus requests are limited to one per interval", () => {
  let time = 1000;
  const allow = throttle(2000, () => time);
  assert.ok(allow());
  time += 1999;
  assert.equal(allow(), false);
  time += 1;
  assert.ok(allow());
});

test("the overlay dot is an opaque, premultiplied circle", () => {
  const size = 32;
  const pixels = dotBitmap(size);
  assert.equal(pixels.length, size * size * 4);
  const at = (x, y) => [...pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];
  assert.deepEqual(at(0, 0), [0, 0, 0, 0]);
  assert.equal(at(16, 16)[3], 255);
  assert.ok(at(16, 16)[2] > at(16, 16)[0]); // red, in BGRA order
  for (let i = 0; i < pixels.length; i += 4) {
    for (let c = 0; c < 3; c++) assert.ok(pixels[i + c] <= pixels[i + 3]);
  }
});
