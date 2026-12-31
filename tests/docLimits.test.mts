import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import {
  assertDocLimits, assertDocSize, DocumentLimitError, LiveDocGuard,
  MAX_BLOCK_DEPTH, MAX_DOC_BYTES, MAX_DOCS_PER_SOCKET, reserveDocument,
} from "../server/docLimits.ts";

function nest(parent: Y.XmlFragment, levels: number) {
  for (let i = 0; i < levels; i++) {
    const group = new Y.XmlElement("blockGroup");
    const block = new Y.XmlElement("blockContainer");
    parent.push([group]);
    group.push([block]);
    parent = block;
  }
  return parent;
}

test("block depth applies to the merged page and rejection leaves the live page intact", () => {
  const live = new Y.Doc();
  const guard = new LiveDocGuard(live);
  const writer = new Y.Doc();
  const leaf = nest(writer.getXmlFragment("document-store"), MAX_BLOCK_DEPTH);
  const initial = Y.encodeStateAsUpdate(writer);
  guard.check(initial);
  Y.applyUpdate(live, initial);
  assertDocLimits(live);
  const before = Y.encodeStateAsUpdate(live);
  nest(leaf, 1);
  const deeper = Y.encodeStateAsUpdate(writer, Y.encodeStateVector(live));
  assert.throws(() => guard.check(deeper), DocumentLimitError);
  assert.deepEqual(Y.encodeStateAsUpdate(live), before);
  assert.throws(() => assertDocLimits(writer), { status: 413 });
  writer.destroy();
  live.destroy();
});

test("raw depth also applies outside block containers", () => {
  const doc = new Y.Doc();
  let parent = doc.getXmlFragment("document-store");
  for (let i = 0; i < 3 * MAX_BLOCK_DEPTH; i++) {
    const child = new Y.XmlElement("span");
    parent.push([child]);
    parent = child;
  }
  assert.throws(() => assertDocLimits(doc), DocumentLimitError);
  doc.destroy();
});

test("the byte limit includes edits to an existing document", () => {
  const bytes = new Uint8Array(MAX_DOC_BYTES + 1);
  assertDocSize(bytes.subarray(0, MAX_DOC_BYTES));
  assert.throws(() => assertDocSize(bytes), DocumentLimitError);
  const live = new Y.Doc();
  live.getMap("data").set("existing", bytes.subarray(0, MAX_DOC_BYTES - 512));
  const guard = new LiveDocGuard(live);
  const writer = new Y.Doc();
  writer.getText("title").insert(0, "a".repeat(512));
  assert.throws(() => guard.check(Y.encodeStateAsUpdate(writer)), DocumentLimitError);
  assert.equal(live.getText("title").length, 0);
  writer.destroy();
  live.destroy();
});

test("concurrent writers take turns and normal typing, deletions and reconnects work", async () => {
  const live = new Y.Doc();
  const guard = new LiveDocGuard(live);
  const release = await guard.reserve();
  let ready = false;
  const next = guard.reserve().then(done => { ready = true; done(); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  release();
  await next;
  assert.equal(ready, true);

  const writer = new Y.Doc();
  writer.on("update", update => {
    guard.check(update);
    Y.applyUpdate(live, update);
  });
  writer.getText("title").insert(0, "hello עולם");
  writer.getText("title").delete(0, 6);
  guard.check(Y.encodeStateAsUpdate(writer, Y.encodeStateVector(live)));
  assert.equal(live.getText("title").toString(), "עולם");
  writer.destroy();
  live.destroy();
});

test("a socket reserves slots before loading documents and releases each slot once", () => {
  const socket = new Request("http://localhost");
  const slots = Array.from({ length: MAX_DOCS_PER_SOCKET }, () => reserveDocument(socket));
  assert.throws(() => reserveDocument(socket), /Too many open documents/);
  reserveDocument(new Request("http://localhost"))();
  slots[0]();
  slots[0]();
  reserveDocument(socket);
  assert.throws(() => reserveDocument(socket), /Too many open documents/);
});
