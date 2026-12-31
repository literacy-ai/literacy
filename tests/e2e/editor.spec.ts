import { test, expect, createPageBlock, newPage, editor, uniq, signIn, pageErrors, docText, apiTree, pageRoute } from "./fixtures";

test.describe("editor", () => {
  test("direction follows the first strong character in each block while typing", { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("Direction") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.insertText("❤️ 123 שלום עולם!");
    const blocks = ed.locator(".bn-block-content");
    await expect(blocks.first()).toHaveCSS("direction", "rtl");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Hello שלום");
    await expect(blocks.nth(1)).toHaveCSS("direction", "ltr");
    await expect(blocks.first()).toHaveCSS("direction", "rtl");
  });

  test("Right moves into Hebrew at the document end, including selection and Mac line jumps", { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("RTL arrows") });
    const ed = await editor(page);
    await ed.click();
    const text = "שלום English עולם";
    await page.keyboard.insertText(text);
    const line = ed.locator(".bn-inline-content").first();
    await expect(line).toHaveCSS("direction", "rtl");
    await page.keyboard.press("Shift+ArrowRight");
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("ם");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.insertText("י");
    await expect(line).toHaveText("שלום English עולים");
    if (process.platform !== "darwin") return;
    await page.keyboard.press("Meta+ArrowLeft");
    await page.keyboard.press("Meta+ArrowRight");
    await page.keyboard.insertText("א");
    await expect(line).toHaveText("אשלום English עולים");
    await page.keyboard.press("Meta+ArrowLeft");
    await page.keyboard.press("Meta+Shift+ArrowRight");
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("אשלום English עולים");
  });

  test("an immediate jump to the start after focus survives the next key in Hebrew and English", { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("Focus and jump") });
    const ed = await editor(page);
    await ed.click();
    for (const [text, arrow] of [["שלום", "ArrowRight"], ["Hello", "ArrowLeft"]]) {
      await page.keyboard.insertText(text);
      await ed.evaluate(el => { el.blur(); el.focus(); });
      await page.keyboard.press(process.platform === "darwin" ? `Meta+${arrow}` : "Home");
      await page.keyboard.type("!");
      await expect(ed.locator(".bn-inline-content").first()).toHaveText("!" + text);
      await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
    }
  });

  test("Mac line jumps stay on the last visual line in a wrapped Hebrew list item", { tag: "@browsers" }, async ({ user: page }) => {
    test.skip(process.platform !== "darwin");
    await newPage(page, { title: uniq("Wrapped RTL") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("- ");
    const text = "מילה ".repeat(45) + "סוף";
    await page.keyboard.insertText(text);
    const line = ed.locator('[data-content-type="bulletListItem"] .bn-inline-content').first();
    await expect(line).toHaveCSS("direction", "rtl");
    await page.keyboard.press("Meta+ArrowRight");
    await page.keyboard.insertText("א");
    const result = await line.innerText();
    const index = result.indexOf("א");
    expect(index).toBeGreaterThan(0);
    expect(index).toBeLessThan(text.length);
    expect(result.replace("א", "")).toBe(text);
  });

  test("typing saves and survives a reload @smoke", { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("Persist") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("Hello from the editor.");
    await page.waitForTimeout(1500); // server debounce
    await page.reload();
    await expect(await editor(page)).toContainText("Hello from the editor.");
  });

  test("blank space below a subpage focuses the end without adding duplicate lines", { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("Music") });
    const ed = await editor(page);
    await ed.click();
    await createPageBlock(page);
    const bounds = (await ed.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const bottom = (await page.locator(".lit-scroller").boundingBox())!;
    await page.mouse.click(x, bottom.y + bottom.height - 40);
    await expect(ed).toBeFocused();
    const blocks = ed.locator(".bn-block-content");
    await expect(blocks).toHaveCount(2);
    // Just below the text, above the sub-pages box (whose rows open the sub-page).
    await page.mouse.click(x, bounds.y + bounds.height + 20);
    await page.keyboard.type("Practice");
    await expect(blocks).toHaveCount(2);
    await expect(blocks.last()).toHaveText("Practice");
    await page.mouse.click(x, bottom.y + bottom.height - 40);
    await page.keyboard.type(" today");
    await expect(blocks.last()).toHaveText("Practice today");
  });

  test("slash menu creates a linked child in place @smoke", async ({ user: page }) => {
    const parent = await newPage(page, { title: uniq("Slash") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("/callout");
    await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.type("Important note");
    await expect(ed.locator(".lit-callout")).toContainText("Important note");

    await page.keyboard.press("Enter");
    await page.keyboard.type("/page");
    await expect(page.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText(/^Page/);
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-title")).toBeFocused();
    await expect(page.locator(".lit-ref-input")).toHaveCount(0);
    const children = (await apiTree(page)).filter(p => p.parentId === parent.id);
    expect(children).toHaveLength(1);
    await expect(page).toHaveURL(pageRoute(children[0].id));
    await page.locator(".lit-title").fill("Notes from the trail");
    await page.goBack();
    await expect(page).toHaveURL(pageRoute(parent.id));
    await expect(ed.locator(".lit-mention")).toHaveText("Notes from the trail");
    await expect(ed).toContainText("Important note");
    await expect(ed).not.toContainText("/page");
  });

  test("Enter in the title of a page whose content is still on its way goes to the editor once it is there", async ({ user: page }) => {
    // The server's copy of the page arrives 1.5 s late: Enter is pressed before the editor exists.
    await page.routeWebSocket(/\/collab/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((m) => setTimeout(() => ws.send(m), 1500));
      ws.onMessage((m) => server.send(m));
    });
    await newPage(page, {});
    const title = page.locator(".lit-title");
    await expect(title).toBeFocused();
    await page.keyboard.type("Slow");
    await expect(page.locator(".lit-editor.lit-loading")).toBeAttached();
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-editor:not(.lit-loading) .bn-editor")).toBeFocused({ timeout: 10_000 });
  });

  test("arrow keys and Enter move the caret between the title and first block", { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("Title keys") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("First block");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Last block");
    const title = page.locator(".lit-title");
    // ArrowDown and Enter in the title go to the start of the first block, not to the old caret.
    for (const key of ["ArrowDown", "Enter"]) {
      await title.click();
      // From the end of the title (Enter mid-title splits it).
      await title.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
      await page.keyboard.press(key);
      await expect(ed).toBeFocused();
      await page.waitForTimeout(250); // ProseMirror ignores caret moves right after focus
      await page.keyboard.type("Q");
      await expect(ed.locator(".bn-block-content").first()).toHaveText("QFirst block");
      await page.keyboard.press("Backspace");
    }
    // ArrowUp on the first line of the first block goes back up to the title.
    await page.keyboard.press("ArrowUp");
    await expect(title).toBeFocused();
  });

  test("Arrow Up from the second block goes into an empty first block on the first press", { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("Empty first") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.press("Enter");
    await page.keyboard.type("Second block");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.type("X");
    await expect(ed.locator(".bn-block-content").first()).toHaveText("X");
    await expect(ed.locator(".bn-block-content").nth(1)).toHaveText("Second block");
    // And from the start of the second block's text.
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.type("Y");
    await expect(ed.locator(".bn-block-content").first()).toHaveText("Y");
    await expect(ed.locator(".bn-block-content").nth(1)).toHaveText("Second block");
  });
});

test.describe("collaboration", () => {
  test("two users see each other's edits live, and both edits survive @smoke", { tag: "@browsers" }, async ({ browser }) => {
    const a = await signIn(browser, "Alice Collab");
    const b = await signIn(browser, "Bob Collab");
    const p = await newPage(a, { title: uniq("Shared") });
    await b.goto(`/p/${p.id}`);
    const edA = await editor(a);
    const edB = await editor(b);

    await edA.click();
    await a.keyboard.type("Alice was here. ");
    await expect(edB).toContainText("Alice was here.", { timeout: 3000 });

    await edB.click();
    await b.keyboard.press("End");
    await b.keyboard.type("Bob too.");
    await expect(edA).toContainText("Bob too.", { timeout: 3000 });

    // Presence: each sees themself, then the other.
    await expect(a.locator(".lit-presence .lit-avatar")).toHaveCount(2);
    await expect(b.locator(".lit-presence .lit-avatar")).toHaveCount(2);

    // Simultaneous typing in different blocks converges to the same text.
    await b.keyboard.press("Enter");
    await b.keyboard.type("Second block.");
    await expect(edA).toContainText("Second block.");
    await edA.locator(".bn-inline-content").first().click();
    await a.keyboard.press("End");
    await Promise.all([a.keyboard.type(" AAA", { delay: 25 }), b.keyboard.type(" BBB", { delay: 25 })]);
    await a.waitForTimeout(1500);
    const [ta, tb] = [await docText(edA), await docText(edB)];
    expect(ta).toEqual(tb);
    expect(ta).toContain("AAA");
    expect(ta).toContain("BBB");

    // Title change reaches the other user's sidebar.
    const newTitle = uniq("Live title");
    await a.locator(".lit-title").fill(newTitle);
    await a.locator(".lit-title").blur();
    await expect(b.locator(".lit-sidebar")).toContainText(newTitle, { timeout: 4000 });

    expect(pageErrors(a)).toEqual([]);
    expect(pageErrors(b)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });

  // y-prosemirror restores the local cursor after every remote change; rarely the position it
  // works out lies past the end of the document and ProseMirror throws. That race needs a busy
  // machine, so here the binding is made to work out such a position once.
  test("a remote change still shows when the cursor cannot be put back where it was", async ({ browser }) => {
    const a = await signIn(browser, "Alice Cursor");
    const b = await signIn(browser, "Bob Cursor");
    const p = await newPage(a, { title: uniq("Cursor") });
    const edA = await editor(a);
    await edA.click();
    await a.keyboard.type("First");
    await a.keyboard.press("Enter");
    await a.keyboard.type("Second");
    await b.goto(`/p/${p.id}`);
    const edB = await editor(b);
    await expect(edB).toContainText("Second");
    const warnings: string[] = [];
    a.on("console", (m) => {
      if (m.type() === "warning") warnings.push(m.text());
    });

    // For the next remote change only, the first block counts as far larger than it is while
    // the cursor's position is worked out.
    await a.evaluate(() => {
      const view = (document.querySelector(".bn-editor") as any).editor.view;
      const binding = view.state.plugins.find((x: any) => x.key === "y-sync$").getState(view.state).binding;
      const firstBlock = binding.type.get(0).get(0);
      const tr = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(binding), "_tr")!.get!;
      // The two lookups right after the redraw is built are the cursor's anchor and head.
      let armed = true;
      let lies = 0;
      Object.defineProperty(binding, "_tr", {
        configurable: true,
        get() {
          if (armed) {
            armed = false;
            lies = 2;
          }
          return tr.call(this);
        },
      });
      const get = binding.mapping.get.bind(binding.mapping);
      binding.mapping.get = (k: unknown) => {
        const node = get(k);
        if (lies > 0 && k === firstBlock && node) {
          lies--;
          return Object.create(node, { nodeSize: { value: node.nodeSize + 1000 } });
        }
        return node;
      };
    });

    await edB.locator(".bn-inline-content").nth(1).click();
    await b.keyboard.type("!");
    // The change is drawn at once (not only with the next one), with no error.
    await expect(edA.locator(".bn-inline-content").nth(1)).toContainText("!", { timeout: 3000 });
    expect(warnings.filter((w) => w.includes("selection restore failed"))).toHaveLength(1);
    // Alice's cursor is still in the second block.
    await a.keyboard.type("?");
    await expect(edA.locator(".bn-inline-content").nth(1)).toContainText("?");
    await expect(edB).toContainText("?");
    expect(await docText(edA)).toEqual(await docText(edB));

    expect(pageErrors(a)).toEqual([]);
    expect(pageErrors(b)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });
});

test.describe("comments", () => {
  test("adding a comment keeps the page text and shows for others @smoke", async ({ browser }) => {
    const a = await signIn(browser, "Carol Comments");
    const p = await newPage(a, { title: uniq("Comments") });
    const ed = await editor(a);
    await ed.click();
    await a.keyboard.type("Please review this sentence.");
    await a.waitForTimeout(1200);
    await ed.getByText("review").dblclick();
    await a.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first().click();
    await a.keyboard.type("Looks good to me");
    await a.getByRole("button", { name: "Send" }).click();
    await a.waitForTimeout(2500); // server save + post-processing
    expect(await docText(ed)).toContain("Please review this sentence.");

    const b = await signIn(browser, "Dan Comments");
    await b.goto(`/p/${p.id}`);
    const edB = await editor(b);
    await expect.poll(() => docText(edB)).toContain("Please review this sentence.");
    await b.locator(".lit-topbar [title='View all comments']").click();
    await expect(b.locator(".lit-threads")).toContainText("Looks good to me");
    expect(pageErrors(a)).toEqual([]);
    expect(pageErrors(b)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });
});
