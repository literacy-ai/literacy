import { pageRoute, test, expect, apiPage, apiTree, editor, modKey, newPage, signIn, treeItem, uniq } from "./fixtures";

test("dragging a nested page inserts one undoable reference at the caret without moving the source", { tag: "@browsers" }, async ({ user: page }) => {
  const parent = await apiPage(page, { title: uniq("Folder"), isPrivate: true });
  const source = await apiPage(page, { title: uniq("Source"), parentId: parent.id });
  const destination = await newPage(page, { title: uniq("Destination"), isPrivate: true });
  const ed = await editor(page);
  const line = ed.locator(".bn-inline-content").first();
  await line.click();
  await page.keyboard.type("LeftRight");
  const original = (await apiTree(page)).find(p => p.id === source.id);
  await treeItem(page, parent.title, "Private").locator(".lit-tree-toggle").click();
  const row = treeItem(page, source.title, "Private");
  await row.hover();
  const { x, y } = await line.evaluate(el => {
    const range = document.createRange();
    const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
    range.setStart(text, 4);
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    return { x: rect.left, y: rect.top + rect.height / 2 };
  });
  await page.mouse.down();
  await page.mouse.move(x - 8, y, { steps: 10 });
  await page.mouse.move(x, y);
  const indicator = page.locator(".lit-page-drop");
  await expect(indicator).toBeVisible();
  const caret = (await indicator.boundingBox())!;
  expect(Math.abs(caret.x - x)).toBeLessThan(3);
  await page.mouse.up();
  await expect(indicator).toHaveCount(0);
  const mention = line.locator(`.lit-mention[data-page-id="${source.id}"]`);
  await expect(mention).toHaveText(source.title);
  await expect(line).toHaveText(`Left${source.title}Right`);
  await expect(ed).toBeFocused();
  const mod = await modKey(page);
  await page.keyboard.press(`${mod}+z`);
  await expect(line).toHaveText("LeftRight");
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(mention).toHaveAttribute("href", "/p/" + source.id);
  expect((await apiTree(page)).find(p => p.id === source.id)).toEqual(original);
  await expect(page).toHaveURL(pageRoute(destination.id));
});

test("a forged page reference, a self-drop and a locked editor reject drops without pasting URLs", async ({ user: page }) => {
  const source = await apiPage(page, { title: uniq("Source"), isPrivate: true });
  const destination = await newPage(page, { title: uniq("Target"), isPrivate: true });
  const ed = await editor(page);
  const line = ed.locator(".bn-inline-content").first();
  await line.evaluate(el => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("application/x-literacy-page", "notshared");
    dataTransfer.setData("text/plain", location.origin + "/p/notshared");
    const { x, y } = el.getBoundingClientRect();
    el.dispatchEvent(new DragEvent("drop", { dataTransfer, clientX: x + 8, clientY: y + 8, bubbles: true, cancelable: true }));
  });
  await treeItem(page, destination.title, "Private").dragTo(line);
  await expect(ed).toHaveText("");
  await expect(ed.locator(".lit-mention")).toHaveCount(0);
  expect((await page.request.patch(`/api/pages/${destination.id}`, { data: { locked: true } })).ok()).toBeTruthy();
  await page.reload();
  await expect(ed).toHaveAttribute("contenteditable", "false");
  await treeItem(page, source.title, "Private").dragTo(line);
  await expect(ed.locator(".lit-mention")).toHaveCount(0);
  await expect(ed).toHaveText("");
  await expect(page.locator(".lit-page-drop")).toHaveCount(0);
});

test("a guest can preview an SVG but cannot change its display or drop a page into a read-only editor", async ({ user: owner, browser }) => {
  const email = `reader-${Date.now()}@example.com`;
  const parent = await apiPage(owner, { title: uniq("Reference"), isPrivate: true });
  const target = await apiPage(owner, { title: uniq("Read only"), parentId: parent.id });
  const upload = await owner.request.post(`/api/uploads?pageId=${target.id}`, {
    multipart: { file: { name: "Shape.svg", mimeType: "image/svg+xml", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="42" height="24"/>') } },
  });
  expect(upload.ok()).toBeTruthy();
  const { url } = await upload.json();
  const content = await owner.request.put(`/api/agent/pages/${target.id}/content`, {
    data: { blocks: [{ type: "paragraph", content: "Original" }, { type: "file", props: { name: "Shape.svg", url } }] },
  });
  expect(content.ok()).toBeTruthy();
  const grant = await owner.request.post(`/api/pages/${parent.id}/sharing/invite`, { data: { people: [{ email }], level: "view" } });
  expect(grant.ok()).toBeTruthy();
  const page = await signIn(browser, email);
  try {
    await page.goto(`/p/${target.id}`);
    const ed = await editor(page);
    await expect(ed).toHaveAttribute("contenteditable", "false");
    const line = ed.locator(".bn-inline-content").first();
    await treeItem(page, parent.title, "Shared").dragTo(line);
    await expect(line).toHaveText("Original");
    await expect(ed.locator(".lit-mention")).toHaveCount(0);
    const file = ed.getByText("Shape.svg", { exact: true });
    await file.click({ button: "right" });
    await expect(page.getByText("Show as image", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await file.click();
    await expect(page.getByRole("dialog", { name: "Image preview" }).locator("img")).toHaveJSProperty("naturalWidth", 42);
  } finally {
    await page.context().close();
  }
});
