import { test, expect, modKey, signIn, uniq } from "./fixtures";
import { api, makeDb, openDb, row, rowsOf } from "./dbHelpers";

test.describe("row page workflows", () => {
  test("preview and full page share discussions and notify followers", async ({ user: page, browser }) => {
    const db = await makeDb(page);
    const id = db.rows[0].id;
    const follower = await signIn(browser, uniq("Follower"));
    await api(follower, "PUT", `inbox/follow/${id}`, { level: "all" });
    await openDb(page, db);
    await row(page, "Alpha task").hover();
    await row(page, "Alpha task").locator(".lit-db-title-text").click();
    const peek = page.getByRole("dialog", { name: "Page preview" });
    await expect(peek.getByRole("button", { name: "Share" })).toBeVisible();
    await expect(peek.getByTitle("Style, export, and more…")).toBeVisible();
    const discussion = page.locator(".lit-page-discussion");
    await expect(discussion.getByRole("heading", { name: "Discussions" })).toBeVisible();
    await expect(peek.locator(".lit-db-rowprops-sep")).toBeHidden();
    await discussion.getByRole("button", { name: "Add comment" }).click();
    await page.keyboard.type("Comment");
    const composer = discussion.locator(".lit-page-discussion-new .bn-editor");
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText("Comment");
    for (const mode of ["preview", "full page"]) {
      const message = `Comment from ${mode}`;
      if (mode === "full page") {
        await peek.getByTitle("Open as full page").click();
        await expect(peek).toHaveCount(0);
        await expect(discussion).toContainText("Comment from preview");
        await composer.click();
      }
      await expect(discussion).toHaveCSS("border-bottom-width", "1px");
      await expect(page.locator(".lit-db-rowprops-sep")).toBeHidden();
      await page.keyboard.type(mode === "preview" ? message.slice("Comment".length) : message);
      await page.keyboard.press("Enter");
      await expect(discussion.locator(".bn-thread").filter({ hasText: message })).toBeVisible();
      await expect.poll(async () => (await api(follower, "GET", "inbox")).items).toContainEqual(
        expect.objectContaining({ snippet: message, page: expect.objectContaining({ id }) }),
      );
      if (mode === "preview") {
        await peek.getByTitle("View all comments").click();
        await expect(peek.locator(".lit-threads")).toContainText(message);
        await peek.getByRole("button", { name: "Close comments" }).click();
        await expect(peek.locator(".lit-threads")).toHaveCount(0);
      }
    }
    await follower.context().close();
  });

  test("apply a template body to a blank row without replacing its identity or properties", async ({ user: page }) => {
    const db = await makeDb(page);
    const template = await api(page, "POST", "pages", { parentId: db.id, title: "Meeting agenda", isTemplate: true, props: { estimate: 100 } });
    await api(page, "PUT", `agent/pages/${template.id}/content`, { markdown: "## Agenda\n\n- First item" });
    await openDb(page, db);
    await row(page, "Alpha task").hover();
    await row(page, "Alpha task").locator(".lit-db-title-text").click();
    const button = page.getByRole("button", { name: "Use template" });
    await button.click();
    await page.locator(".lit-popover").getByText("Meeting agenda").click();
    await expect(page.locator(".lit-db-peek .lit-editor")).toContainText("First item");
    await expect(button).toHaveCount(0);
    await page.locator(".lit-db-peek").getByTitle("Open as full page").click();
    await expect(page.locator(".lit-page .lit-editor")).toContainText("Agenda");
    await expect(button).toHaveCount(0);
    expect((await rowsOf(page, db.id)).rows.find(r => r.id === db.rows[0].id)).toMatchObject({ title: "Alpha task", props: { estimate: 3 } });
    await page.goto(`/p/${db.rows[1].id}`);
    await expect(button).toBeVisible();
  });

  test("a row lists its sub-pages below its text, linked or not", async ({ user: page }) => {
    const db = await makeDb(page);
    const rowId = db.rows[0].id;
    const linked = uniq("Linked notes");
    const unlinked = uniq("Loose notes");
    const a = await api(page, "POST", "pages", { parentId: rowId, title: linked });
    const b = await api(page, "POST", "pages", { parentId: rowId, title: unlinked });
    await api(page, "PUT", `agent/pages/${rowId}/content`, { markdown: `See [${linked}](/p/${a.id})` });
    // Agents see a row's sub-pages too.
    expect((await api(page, "GET", `agent/pages/${rowId}?format=none`)).children.map((c: { id: string }) => c.id)).toEqual([a.id, b.id]);
    for (const open of ["full page", "preview"]) {
      if (open === "full page") await page.goto(`/p/${rowId}`);
      else {
        await openDb(page, db);
        await row(page, "Alpha task").hover();
        await row(page, "Alpha task").locator(".lit-db-title-text").click();
      }
      const surface = page.locator(open === "full page" ? ".lit-page" : ".lit-db-peek");
      const footer = surface.getByRole("navigation", { name: "Sub-pages" });
      await expect(footer.getByRole("link")).toHaveText([linked, unlinked]);
      // Outside the document: not editable, not in its text.
      await expect(surface.locator(".bn-editor .lit-subpages-footer")).toHaveCount(0);
      await expect(footer).toHaveAttribute("contenteditable", "false");
    }
    await page.goto(`/p/${rowId}`);
    await page.locator(".lit-page").getByRole("navigation", { name: "Sub-pages" }).getByRole("link", { name: unlinked }).click();
    await expect(page).toHaveURL(new RegExp(b.id));
    await expect(page.locator(".lit-page").getByRole("navigation", { name: "Sub-pages" })).toHaveCount(0);
    // The breadcrumbs go through the row and its database, which the sidebar does not show.
    await expect(page.locator(".lit-topbar .lit-crumb")).toHaveText([db.title, "Alpha task", unlinked]);
  });
});

test("a page lists its sub-pages below its text, including new ones", async ({ user: page }) => {
  const parent = await api(page, "POST", "pages", { title: uniq("Parent") });
  const first = uniq("First child");
  await api(page, "POST", "pages", { parentId: parent.id, title: first });
  await page.goto(`/p/${parent.id}`);
  const footer = page.locator(".lit-page").getByRole("navigation", { name: "Sub-pages" });
  await expect(footer.getByRole("link")).toHaveText([first]);
  const second = uniq("Second child");
  await api(page, "POST", "pages", { parentId: parent.id, title: second });
  await expect(footer.getByRole("link")).toHaveText([first, second]);
  await expect(footer.locator(".lit-subpages-footer-count")).toHaveText("2");
});

test("a long page says it has sub-pages under its title until their list is in view", async ({ user: page }) => {
  const parent = await api(page, "POST", "pages", { title: uniq("Long parent") });
  const child = uniq("Child");
  await api(page, "POST", "pages", { parentId: parent.id, title: child });
  await page.goto(`/p/${parent.id}`);
  const footer = page.locator(".lit-page").getByRole("navigation", { name: "Sub-pages" });
  const jump = page.locator(".lit-backlinks").getByRole("button", { name: "1 sub-page" });
  // Short page: the list is already in view, so nothing up top.
  await expect(footer).toBeInViewport();
  await expect(jump).toHaveCount(0);
  // Long page: the button shows until it brings the list into view.
  await api(page, "POST", `agent/pages/${parent.id}/blocks`, { markdown: Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join("\n\n") });
  await page.reload();
  await expect(page.locator(".bn-editor")).toContainText("Line 60");
  await expect(jump).toBeVisible();
  await jump.click();
  await expect(footer).toBeInViewport();
  await expect(footer.getByRole("link", { name: child })).toBeFocused();
  await expect(jump).toHaveCount(0);
});

test("the keyboard reaches and opens sub-pages: Down from the text's last line, back up with Up or Escape", async ({ user: page }) => {
  const parent = await api(page, "POST", "pages", { title: uniq("Keys parent") });
  const long = "A last paragraph long enough to wrap onto several lines in the editor. ".repeat(4).trim();
  await api(page, "POST", `agent/pages/${parent.id}/blocks`, { markdown: `Line 1\n\n${long}` });
  const [one, two] = [uniq("One"), uniq("Two")];
  const first = await api(page, "POST", "pages", { parentId: parent.id, title: one });
  await api(page, "POST", "pages", { parentId: parent.id, title: two });
  await page.goto(`/p/${parent.id}`);
  const text = page.locator(".lit-page .bn-editor");
  const footer = page.locator(".lit-page").getByRole("navigation", { name: "Sub-pages" });
  const link = (name: string) => footer.getByRole("link", { name });
  await expect(link(two)).toBeVisible();
  const inText = () => page.evaluate(() => !!document.activeElement?.closest(".bn-editor"));

  // Down moves through the text as usual, also over the wrapped lines of the last paragraph.
  await text.getByText("Line 1").click();
  await page.keyboard.press("ArrowDown");
  expect(await inText()).toBe(true);
  await page.keyboard.press("ArrowDown");
  expect(await inText()).toBe(true);
  // From its last line, Down goes to the first sub-page.
  for (let i = 0; i < 6 && (await inText()); i++) await page.keyboard.press("ArrowDown");
  await expect(link(one)).toBeFocused();

  // In the list: Down, Up, Home and End; Down stops at the last.
  await page.keyboard.press("ArrowDown");
  await expect(link(two)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(link(two)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(link(one)).toBeFocused();
  await page.keyboard.press("End");
  await expect(link(two)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(link(one)).toBeFocused();

  // Up from the first sub-page, or Escape, puts the caret back at the end of the text.
  await page.keyboard.press("ArrowUp");
  expect(await inText()).toBe(true);
  await page.keyboard.type("!");
  await expect(text).toContainText(long + "!");
  await page.keyboard.press("ArrowDown");
  await expect(link(one)).toBeFocused();
  await page.keyboard.press("Escape");
  expect(await inText()).toBe(true);
  await page.keyboard.type("?");
  await expect(text).toContainText(long + "!?");

  // A menu open on the last line keeps its own Down.
  await page.keyboard.type(" /");
  await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  expect(await inText()).toBe(true);
  await page.keyboard.press("Escape");

  // Enter opens the focused sub-page.
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowDown");
  await expect(link(one)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(first.id));
  await expect(page.locator(".lit-title")).toHaveValue(one);
});

test("with the last section folded, Down from its heading goes to the sub-pages", async ({ user: page }) => {
  const parent = await api(page, "POST", "pages", { title: uniq("Folded parent") });
  await api(page, "POST", `agent/pages/${parent.id}/blocks`, { markdown: "Intro\n\n## Details\n\nHidden line" });
  const child = uniq("Child");
  await api(page, "POST", "pages", { parentId: parent.id, title: child });
  await page.goto(`/p/${parent.id}`);
  const text = page.locator(".lit-page .bn-editor");
  await text.getByText("Details").click();
  await page.keyboard.press(`${await modKey(page)}+.`);
  await expect(text.getByText("Hidden line")).toBeHidden();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".lit-page").getByRole("navigation", { name: "Sub-pages" }).getByRole("link", { name: child })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.type("!");
  await expect(text).toContainText("Details!");
  await expect(text.getByText("Hidden line")).toBeHidden();
});

test("without sub-pages, Down on the text's last line stays in the text", async ({ user: page }) => {
  const lone = await api(page, "POST", "pages", { title: uniq("No children") });
  await api(page, "POST", `agent/pages/${lone.id}/blocks`, { markdown: "Only line" });
  await page.goto(`/p/${lone.id}`);
  await page.locator(".lit-page .bn-editor").getByText("Only line").click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("!");
  await expect(page.locator(".lit-page .bn-editor")).toContainText("Only line!");
});

test("row preview title follows text direction and returns to the first block", { tag: "@browsers" }, async ({ user: page }) => {
  const db = await makeDb(page);
  const title = uniq("שלום");
  const target = await api(page, "POST", "pages", { title, parentId: db.id });
  await api(page, "PUT", `agent/pages/${target.id}/content`, { markdown: "First block\n\nLast block" });
  await openDb(page, db);
  await row(page, title).hover();
  await row(page, title).locator(".lit-db-title-text").click();
  const peek = page.locator(".lit-db-peek-body");
  const field = peek.locator(".lit-db-peek-title");
  const ed = peek.locator(".lit-editor:not(.lit-loading) .bn-editor");
  await expect(ed).toContainText("Last block");
  await expect.soft(field).toHaveCSS("direction", "rtl", { timeout: 1000 });
  for (const key of ["Enter", "ArrowDown"]) {
    await ed.getByText("Last block").click();
    await field.focus();
    await field.press("End");
    await field.press(key);
    await expect(ed).toBeFocused();
    await page.keyboard.type("X");
    await expect(ed.locator(".bn-block-content").first()).toHaveText("XFirst block", { timeout: 1000 });
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ArrowUp");
    await expect(field).toBeFocused();
  }
});
