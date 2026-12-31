import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import { YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { LiveDocGuard } from "../server/docLimits.ts";
import { BrokenUpdateError, touchesThreads } from "../server/commentGuard.ts";

const body = (text: string) => [{ id: `b${text.length}`, type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }], children: [] }];

/** A live page and one person's copy of it, editing comments with BlockNote's store as an editor. */
function setup() {
  const live = new Y.Doc();
  const guard = new LiveDocGuard(live);
  const people = new Map<string, { doc: Y.Doc; store: YjsThreadStore }>();
  const as = (userId: string) => {
    let p = people.get(userId);
    if (!p) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
      p = { doc, store: new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor")) };
      people.set(userId, p);
    }
    return p;
  };
  /** Send what `userId` changed through the guard, as the server does; true if it repaired something. */
  const send = (userId: string) => {
    const { doc } = as(userId);
    const update = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(live));
    const repair = guard.check(update, userId);
    Y.applyUpdate(live, update);
    repair?.();
    for (const [, p] of people) Y.applyUpdate(p.doc, Y.encodeStateAsUpdate(live));
    return !!repair;
  };
  /** The threads as plain values, keys sorted, without updatedAt (moved by any change). */
  const threadsNow = (doc: Y.Doc) =>
    JSON.stringify(doc.getMap("threads").toJSON(), (k, v) =>
      k === "updatedAt" ? undefined : v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v,
    );
  /** The comment change is undone, for everyone, also after a reload; the sender's page text still goes in. */
  const reverted = (userId: string) => {
    const before = threadsNow(live);
    const page = live.getXmlFragment("document-store").length;
    as(userId).doc.getXmlFragment("document-store").push([new Y.XmlText("kept")]);
    assert.equal(send(userId), true);
    assert.equal(threadsNow(live), before);
    assert.equal(threadsNow(as(userId).doc), before);
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(live));
    assert.equal(threadsNow(reloaded), before);
    assert.equal(live.getXmlFragment("document-store").length, page + 1);
  };
  return { live, guard, as, send, reverted };
}

async function mayaThread() {
  const s = setup();
  const thread = await s.as("maya").store.createThread({ initialComment: { body: body("Maya's point") } });
  s.send("maya");
  return { ...s, threadId: thread.id, commentId: thread.comments[0].id };
}

const commentMap = (doc: Y.Doc, threadId: string, i = 0) => (doc.getMap("threads").get(threadId) as Y.Map<any>).get("comments").get(i) as Y.Map<any>;

test("an editor can reply, react, resolve, edit their own comment and delete any comment", async () => {
  const { as, send, threadId, commentId } = await mayaThread();
  const sam = as("sam").store;
  const reply = await sam.addComment({ threadId, comment: { body: body("Sam's reply") } });
  assert.equal(send("sam"), false);
  await sam.addReaction({ threadId, commentId, emoji: "👍" });
  assert.equal(send("sam"), false);
  await sam.deleteReaction({ threadId, commentId, emoji: "👍" });
  assert.equal(send("sam"), false);
  await sam.updateComment({ threadId, commentId: reply.id, comment: { body: body("Sam's reply, edited") } });
  assert.equal(send("sam"), false);
  await sam.resolveThread({ threadId });
  assert.equal(send("sam"), false);
  await sam.unresolveThread({ threadId });
  assert.equal(send("sam"), false);
  await sam.deleteComment({ threadId, commentId, softDelete: true });
  assert.equal(send("sam"), false);
  await sam.deleteThread({ threadId });
  assert.equal(send("sam"), false);
  assert.equal(as("maya").doc.getMap("threads").size, 0);
});

test("an editor can't rewrite someone else's comment, take it over, or write in their name", async () => {
  const s = await mayaThread();
  const { as, reverted, threadId } = s;
  const sam = as("sam");
  commentMap(sam.doc, threadId).set("body", body("Rewritten by Sam"));
  reverted("sam");

  const s2 = await mayaThread();
  commentMap(s2.as("sam").doc, s2.threadId).set("userId", "sam");
  s2.reverted("sam");

  // A reply or a new thread in Maya's name, written straight into the map.
  const s3 = await mayaThread();
  const forged = new YjsThreadStore("maya", s3.as("sam").doc.getMap("threads"), new DefaultThreadStoreAuth("maya", "editor"));
  await forged.addComment({ threadId: s3.threadId, comment: { body: body("Forged in Maya's name") } });
  s3.reverted("sam");
  const s4 = await mayaThread();
  await new YjsThreadStore("maya", s4.as("sam").doc.getMap("threads"), new DefaultThreadStoreAuth("maya", "editor")).createThread({ initialComment: { body: body("Forged thread") } });
  s4.reverted("sam");
});

test("reactions come and go only in your own name", async () => {
  const s = await mayaThread();
  await s.as("maya").store.addReaction({ threadId: s.threadId, commentId: s.commentId, emoji: "🎉" });
  s.send("maya");
  (commentMap(s.as("sam").doc, s.threadId).get("reactionsByUser") as Y.Map<any>).delete("maya-🎉");
  s.reverted("sam");

  const s2 = await mayaThread();
  await new YjsThreadStore("maya", s2.as("sam").doc.getMap("threads"), new DefaultThreadStoreAuth("maya", "editor")).addReaction({ threadId: s2.threadId, commentId: s2.commentId, emoji: "👎" });
  s2.reverted("sam");
});

test("a small text edit inside a thread gets the full check; typing in the page doesn't", async () => {
  const { live, as, reverted, threadId } = await mayaThread();
  // Text the store never writes, but a crafted update could: a Y.Text in Maya's comment.
  live.transact(() => commentMap(live, threadId).set("note", new Y.Text("abc")));
  const sam = as("sam");
  Y.applyUpdate(sam.doc, Y.encodeStateAsUpdate(live));
  (commentMap(sam.doc, threadId).get("note") as Y.Text).insert(3, "d");
  assert.equal(touchesThreads(live, Y.encodeStateAsUpdate(sam.doc, Y.encodeStateVector(live))), true);
  reverted("sam");

  // A one-character deletion there too (the repair put back plain text; make it a Y.Text again).
  live.transact(() => commentMap(live, threadId).set("note", new Y.Text("abc")));
  const fresh = new Y.Doc();
  Y.applyUpdate(fresh, Y.encodeStateAsUpdate(live));
  (commentMap(fresh, threadId).get("note") as Y.Text).delete(0, 1);
  const deletion = Y.encodeStateAsUpdate(fresh, Y.encodeStateVector(live));
  assert.equal(touchesThreads(live, deletion), true);

  // Page text: the fast path, and allowed.
  const page = new Y.Doc();
  Y.applyUpdate(page, Y.encodeStateAsUpdate(live));
  const text = new Y.XmlText();
  page.getXmlFragment("document-store").insert(0, [text]);
  const first = Y.encodeStateAsUpdate(page, Y.encodeStateVector(live));
  Y.applyUpdate(live, first);
  // What a browser sends for one keystroke: that transaction's update alone.
  let typing = new Uint8Array();
  page.on("update", (u: Uint8Array) => (typing = u));
  text.insert(0, "hello");
  assert.equal(touchesThreads(live, typing), false);
});

test("an editor's own comment must be one the comment editor can draw", async () => {
  const s = setup();
  await s.as("sam").store.createThread({ initialComment: { body: [{ type: "image", props: { url: "x" }, content: undefined, children: [] }] as any } });
  s.reverted("sam");
  const ok = await mayaThread();
  await ok.as("maya").store.updateComment({ threadId: ok.threadId, commentId: ok.commentId, comment: { body: [null] as any } });
  ok.reverted("maya");
});

test("a comment with a mention as the comment editor stores it is fine", async () => {
  const s = await mayaThread();
  const mention = [{ id: "m1", type: "paragraph", props: { backgroundColor: "default", textColor: "default", textAlignment: "left" }, content: [{ type: "text", text: "Who? ", styles: {} }, { type: "mention", props: { user: "alex" }, content: undefined }], children: [] }];
  await s.as("maya").store.updateComment({ threadId: s.threadId, commentId: s.commentId, comment: { body: mention as any } });
  s.send("maya");
});

test("a crafted text item re-anchored into a thread gets the full check and is put back", async () => {
  const { live, guard } = await mayaThread();
  const page = new Y.Doc();
  Y.applyUpdate(page, Y.encodeStateAsUpdate(live));
  page.getXmlFragment("document-store").insert(0, [new Y.XmlText("hello")]);
  Y.applyUpdate(live, Y.encodeStateAsUpdate(page, Y.encodeStateVector(live)));
  const before = JSON.stringify(live.getMap("threads").toJSON());
  // One text struct in Maya's client, starting one below its state: Yjs attaches it after her
  // last item, which is in her thread, although its encoded origin is in the page text.
  const victim = [...live.store.clients.keys()].find((c) => c !== page.clientID)!;
  const state = Y.getState(live.store, victim);
  const text = (live.getXmlFragment("document-store").get(0) as any)._start as Y.Item;
  const item = new Y.Item(Y.createID(victim, state - 1), null, text.lastId, null, null, null, null, new Y.ContentString("XY"));
  const encoder = new (Y as any).UpdateEncoderV1();
  const { writeVarUint } = await import("lib0/encoding");
  writeVarUint(encoder.restEncoder, 1);
  writeVarUint(encoder.restEncoder, 1);
  encoder.writeClient(victim);
  writeVarUint(encoder.restEncoder, state - 1);
  item.write(encoder, 0);
  writeVarUint(encoder.restEncoder, 0);
  const update = encoder.toUint8Array();
  assert.equal(touchesThreads(live, update), true);
  // In memory it would look harmless; saved and loaded again it changes her thread: refused.
  assert.throws(() => guard.check(update, "sam"), BrokenUpdateError);
  assert.equal(JSON.stringify(live.getMap("threads").toJSON()), before);
});

test("two editors deleting the same comment at once, or an edit racing a delete, are fine", async () => {
  for (let i = 0; i < 10; i++) {
    const s = await mayaThread();
    const sam = s.as("sam"), ada = s.as("ada");
    await sam.store.deleteComment({ threadId: s.threadId, commentId: s.commentId, softDelete: true });
    await ada.store.deleteComment({ threadId: s.threadId, commentId: s.commentId, softDelete: true });
    assert.equal(s.send("sam"), false);
    assert.equal(s.send("ada"), false);
    // Maya edits while Sam deletes: whichever wins, nothing is put back.
    const t = await mayaThread();
    await t.as("maya").store.updateComment({ threadId: t.threadId, commentId: t.commentId, comment: { body: body("Maya, edited") } });
    await t.as("sam").store.deleteComment({ threadId: t.threadId, commentId: t.commentId, softDelete: true });
    assert.equal(t.send("maya"), false);
    assert.equal(t.send("sam"), false);
  }
});
