import { apiPage, apiTree, expect, test, uniq } from "./fixtures";

test.use({ freshUser: true });

test("moving between tied siblings after a restore keeps the requested order", async ({ user: page }) => {
  const { id: parentId } = await apiPage(page, { title: uniq("Restored siblings"), isPrivate: true });
  const child = (title: string) => apiPage(page, { parentId, title });
  const a = await child("A"), b = await child("B"), c = await child("C"), d = await child("D");
  const children = async () => (await apiTree(page)).filter(n => n.parentId === parentId);
  // D takes B's old position while B is in Trash.
  await page.request.delete(`/api/pages/${b.id}`, { failOnStatusCode: true });
  await page.request.post(`/api/pages/${d.id}/move`, { data: { parentId, afterId: a.id }, failOnStatusCode: true });
  await page.request.post(`/api/pages/${b.id}/restore`, { failOnStatusCode: true });
  const before = await children();
  expect(before.map(n => n.position)).toEqual([1, 2, 2, 3]);
  await page.request.post(`/api/pages/${a.id}/move`, { data: { parentId, afterId: before[1].id }, failOnStatusCode: true });
  const after = await children();
  expect(after.map(n => n.id)).toEqual([before[1].id, a.id, before[2].id, c.id]);
  expect(after[1].position).toBeGreaterThan(after[0].position);
  expect(after[1].position).toBeLessThan(after[2].position);
  expect(after[3]).toEqual(before[3]);
});

for (const [label, positions] of [
  ["adjacent floats", [1, 1 + Number.EPSILON, 2, 3]],
  ["four tied pages", [1, 1, 1, 1]],
] as const) {
  test(`group moves still undo and redo with ${label}`, async ({ user: page }) => {
    const { id: parentId } = await apiPage(page, { title: uniq("Tight positions"), isPrivate: true });
    for (const position of positions) await apiPage(page, { parentId, title: uniq("Child"), position });
    const order = async () => (await apiTree(page)).filter(n => n.parentId === parentId).map(n => n.id);
    const [a, b, c, d] = await order();
    const move = async (data: object) => (await page.request.post("/api/pages/bulk/move", { data, failOnStatusCode: true })).json();
    const moved = await move({ ids: [c, d], parentId, beforeId: b });
    expect(await order()).toEqual([a, c, d, b]);
    const undone = await move(moved.undo.body);
    expect(await order()).toEqual([a, b, c, d]);
    await move(undone.undo.body);
    expect(await order()).toEqual([a, c, d, b]);
  });
}
