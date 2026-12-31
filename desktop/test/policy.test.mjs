import test from "node:test";
import assert from "node:assert/strict";
import { serverOrigin, localNavigation, partition, webURL, allowedDownload } from "../app/policy.mjs";

test("accepts HTTPS and loopback server roots, with no credentials or path", () => {
  assert.equal(serverOrigin(" https://NOTES.example:443/ "), "https://notes.example");
  assert.equal(serverOrigin("notes.example"), "https://notes.example");
  assert.equal(serverOrigin("localhost:18370"), "http://localhost:18370");
  assert.equal(serverOrigin("[::1]:18370"), "http://[::1]:18370");
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const url = "http://" + host + ":18370";
    assert.equal(serverOrigin(url), url);
  }
  for (const input of ["", "http://example.com", "http://localhost.example.com", "https://a@b.com",
    "https://a.com/path", "https://a.com/#x", "https://a.com/?foo", "file:///tmp/foo", "javascript:alert(1)"]) {
    assert.equal(serverOrigin(input), null);
  }
});

test("restricts navigation and downloads to the chosen origin, including its port", () => {
  const origin = "https://notes.example";
  assert.ok(localNavigation(origin + "/p/n#section", origin));
  assert.ok(allowedDownload("blob:" + origin + "/id", origin));
  for (const url of ["https://notes.example.other", "https://notes.example@other.example",
    "https://notes.example:18371", "http://notes.example", "blob:https://notes.example.other/id",
    "file:///secret", "data:text/html,abc"]) {
    assert.equal(localNavigation(url, origin), false);
    assert.equal(allowedDownload(url, origin), false);
  }
  assert.notEqual(partition("http://localhost:18370"), partition("http://localhost:18371"));
});

test("only canonical web links can reach the system browser", () => {
  assert.equal(webURL("https://example.org/one?q=test")?.hostname, "example.org");
  for (const input of ["ssh://example.org/", "file:///tmp/file", "https://me:pass@example.org",
    "https://example.org/\n", "https://example.org\\@host", "javascript:alert(1)", "data:text/html,abc"]) {
    assert.equal(webURL(input), null);
  }
});
