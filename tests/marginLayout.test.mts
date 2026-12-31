import { test } from "node:test";
import assert from "node:assert/strict";
import { placeCards, pushedOut } from "../web/src/features/comments/marginLayout.ts";

const H = (pairs: [string, number][]) => new Map(pairs);
const obj = (m: Map<string, number>) => Object.fromEntries(m);

test("cards sit level with their text, or just below the card above", () => {
  const cards = [{ id: "a", anchor: 0, order: 0 }, { id: "b", anchor: 10, order: 1 }, { id: "c", anchor: 500, order: 2 }];
  assert.deepEqual(obj(placeCards(cards, H([["a", 80], ["b", 80], ["c", 80]]), undefined)), { a: 0, b: 90, c: 500 });
});

test("the selected card stays level with its text; cards above make way upward, below downward", () => {
  const cards = [{ id: "a", anchor: 100, order: 0 }, { id: "b", anchor: 100, order: 1 }, { id: "c", anchor: 120, order: 2 }];
  const tops = placeCards(cards, H([["a", 80], ["b", 150], ["c", 80]]), "b", -500);
  assert.deepEqual(obj(tops), { a: 10, b: 100, c: 260 });
});

test("the selected card stays level with its text even when the cards above don't fit: they go past the top", () => {
  const cards = [{ id: "a", anchor: 0, order: 0 }, { id: "b", anchor: 0, order: 1 }];
  const tops = placeCards(cards, H([["a", 80], ["b", 80]]), "b", -40);
  assert.deepEqual(obj(tops), { a: -90, b: 0 });
  assert.deepEqual([pushedOut(tops.get("a")!, -40), pushedOut(tops.get("b")!, -40)], [true, false]);
  // Never above the top itself.
  assert.equal(placeCards([{ id: "x", anchor: -100, order: 0 }], H([]), "x", -40).get("x"), -40);
});

test("cards on the same line keep their order", () => {
  const cards = [{ id: "late", anchor: 50, order: 1 }, { id: "early", anchor: 50, order: 0 }];
  assert.deepEqual(obj(placeCards(cards, H([["late", 40], ["early", 40]]), undefined)), { early: 50, late: 100 });
});
