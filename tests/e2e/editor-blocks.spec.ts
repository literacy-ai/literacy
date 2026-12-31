import type { Locator, Page } from "@playwright/test";
import { pageRoute, test, expect, newPage, editor, uniq, docText, grantClipboard, apiPage, modKey, signIn } from "./fixtures";

// Editor controls and blocks: block menu, slash menu,
// selection toolbar, code, equations, links, dates and the smaller block types.
const mac = process.platform === "darwin";
const MOD = mac ? "Meta" : "Control";

async function fresh(page: Page, title = "Editor blocks") {
  const p = await newPage(page, { title: uniq(title) });
  const ed = await editor(page);
  await ed.click();
  return { ed, pageId: p.id };
}

async function typeLines(page: Page, lines: string[]) {
  for (let i = 0; i < lines.length; i++) {
    if (i) await page.keyboard.press("Enter");
    await page.keyboard.type(lines[i]);
  }
}

/** Run a slash command: type "/query", wait for the item, press Enter. */
async function slash(page: Page, query: string, title: string) {
  await page.keyboard.type(`/${query}`);
  await expect(page.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText(title);
  await page.keyboard.press("Enter");
}

async function selectWord(page: Page, n: number) {
  for (let i = 0; i < n; i++) await page.keyboard.press("Shift+ArrowLeft");
}

const blockMenu = (page: Page) => page.locator(".lit-block-menu").first();
test.describe("block handle menu", () => {
  test("Copy link to block copies a link that scrolls to and flashes the block", async ({ user: page }) => {
    await grantClipboard(page);
    const { ed, pageId } = await fresh(page);
    await typeLines(page, ["top", "target"]);
    await page.keyboard.press(`${MOD}+Slash`);
    await blockMenu(page).locator("[data-id=copy-link]").click();
    await expect(page.locator(".lit-toast", { hasText: "Copied block link to clipboard" })).toBeVisible();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    const id = await ed.locator(".bn-block-outer", { hasText: "target" }).getAttribute("data-id");
    expect(link).toMatch(pageRoute(pageId, `#${id}`));
    await page.goto(new URL(link).pathname + new URL(link).hash);
    await expect(page.locator(`.bn-block[data-id="${id}"]`)).toHaveClass(/lit-block-flash/);
  });

});

test.describe("code block", () => {
  test("language picker, highlighting, Copy, Wrap code and Caption", async ({ user: page }) => {
    await grantClipboard(page);
    const { ed } = await fresh(page);
    await slash(page, "code", "Code");
    const code = ed.locator(".lit-code");
    await expect(code).toBeVisible();
    await code.locator(".lit-code-lang").click();
    await expect(page.locator(".lit-lang-popup input")).toHaveAttribute("placeholder", "Search for a language…");
    await page.keyboard.type("python");
    await page.keyboard.press("Enter");
    await expect(code.locator(".lit-code-lang")).toContainText("Python");
    await code.locator("pre").click();
    await page.keyboard.type("def f(): return 1");
    await expect(code.locator("pre span[style*='--shiki']").first()).toBeVisible({ timeout: 10000 });
    // Code is not prose: no spell check or grammar extensions over it.
    await expect(code.locator("pre")).toHaveAttribute("spellcheck", "false");
    await expect(code.locator("pre")).toHaveAttribute("data-gramm", "false");

    await code.hover();
    await code.locator(".lit-code-copy").click();
    await expect(code.locator(".lit-code-copy")).toHaveText("Copied!");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("def f(): return 1");

    await code.locator(".lit-code-more").click();
    await page.locator(".lit-menu-item", { hasText: "Wrap code" }).click();
    await expect(code).toHaveClass(/lit-code-wrap/);
    await code.locator(".lit-code-more").click();
    await page.locator(".lit-menu-item", { hasText: "Caption" }).click();
    const cap = code.locator(".lit-code-caption-input");
    await expect(cap).toBeFocused();
    await page.keyboard.type("A caption");
    await page.keyboard.press("Enter");
    await expect(cap).toHaveValue("A caption");
    // Survives a reload.
    await page.reload();
    const ed2 = await editor(page);
    await expect(ed2.locator(".lit-code-caption-input")).toHaveValue("A caption");
    await expect(ed2.locator(".lit-code")).toHaveClass(/lit-code-wrap/);
    await expect(ed2.locator(".lit-code-lang")).toContainText("Python");
  });
});

test.describe("equations", () => {
  test("$$x$$, the formatting toolbar and the slash menu make equations", async ({ user: page }) => {
    const { ed } = await fresh(page);
    await page.keyboard.type("area $$r^2$$ end");
    await expect(ed.locator(".lit-inline-equation .katex")).toHaveCount(1);
    await expect(ed.locator(".lit-inline-equation annotation")).toHaveText("r^2");
    await page.keyboard.press("Enter");
    await page.keyboard.type("x+1");
    await selectWord(page, 3);
    await page.locator(".lit-tb-equation").click();
    await expect(ed.locator(".lit-inline-equation")).toHaveCount(2);
    await expect(ed.locator(".lit-inline-equation annotation").nth(1)).toHaveText("x+1");
    // Its edit box opens a frame later; keys pressed before it opens would land in the page.
    await expect(page.locator(".lit-equation-input")).toBeFocused();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await slash(page, "block equation", "Block equation");
    await expect(page.locator(".lit-equation-input")).toBeFocused();
    await page.keyboard.type("E=mc^2");
    await page.keyboard.press("Enter");
    await expect(ed.locator(".lit-equation annotation")).toHaveText("E=mc^2");
  });
});

/**
 * Paste plain text into the editor. A made-up paste event carries the text in Chromium and
 * WebKit; Firefox hands such an event no data, so there the text goes through the real
 * clipboard: copied from a scratch box and pasted with the keyboard.
 */
async function pasteText(page: Page, ed: Locator, text: string) {
  if (page.context().browser()?.browserType().name() !== "firefox") {
    await ed.evaluate((el, t) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", t);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, text);
    return;
  }
  const mod = await modKey(page);
  await page.evaluate((t) => {
    const ta = document.createElement("textarea");
    ta.id = "paste-source";
    ta.value = t;
    document.body.append(ta);
    ta.focus();
    ta.select();
  }, text);
  await page.keyboard.press(`${mod}+KeyC`);
  await page.evaluate(() => document.getElementById("paste-source")!.remove());
  await ed.evaluate((el) => (el as HTMLElement).focus());
  await page.keyboard.press(`${mod}+KeyV`);
}

test.describe("pasted links", () => {
  test("YouTube title is optional, preserves the exact URL and can be undone", { tag: "@browsers" }, async ({ user: page }) => {
    const url = "https://youtu.be/aBc_123-XyZ?t=92#chapter";
    const title = "A documentary about the history of the city";
    let requests = 0;
    await page.route("**/api/link-preview**", route => {
      requests++;
      expect(new URL(route.request().url()).searchParams.get("url")).toBe(url.split("#")[0]);
      return route.fulfill({ json: { title, icon: "/youtube.svg" } });
    });
    const { ed } = await fresh(page);
    await page.keyboard.type("- ");
    await pasteText(page, ed, url);
    const suggestion = page.getByRole("menuitem", { name: /Use title/ });
    await expect(suggestion).toContainText(title);
    await expect.poll(() => suggestion.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await expect(ed).toContainText(url);
    await expect(suggestion).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    const link = ed.locator('a[data-inline-content-type="link"]');
    await expect(link).toHaveText(title);
    await expect(link).toHaveAttribute("href", url);
    await expect(ed.locator(".lit-link-mention-icon")).toHaveAttribute("src", "/youtube.svg");
    expect(requests).toBe(1);
    const mod = await modKey(page);
    await page.keyboard.press(`${mod}+z`);
    await expect(ed).toContainText(url);
    await page.keyboard.press(`${mod}+Shift+z`);
    await expect(link).toHaveText(title);
    await page.reload();
    await expect((await editor(page)).locator('a[data-inline-content-type="link"]')).toHaveAttribute("href", url);
    await expect(ed.locator(".lit-link-mention-icon")).toHaveAttribute("src", "/youtube.svg");
    await page.context().route("https://youtu.be/**", route => route.fulfill({ body: "Synthetic video" }));
    for (const middle of [true, false]) {
      const opened = page.context().waitForEvent("page");
      await ed.locator(".lit-link-mention-icon").click(middle ? { button: "middle" } : { modifiers: [mod] });
      const tab = await opened;
      await expect(tab).toHaveURL(url);
      await tab.close();
    }
  });

  test("typing past a URL dismisses its suggestion even if the title arrives later", async ({ user: page }) => {
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    await page.route("**/api/link-preview**", async route => {
      await wait;
      await route.fulfill({ json: { title: "Late reply" } });
    });
    const { ed } = await fresh(page);
    const url = "https://example.com/slow";
    const reply = page.waitForResponse(r => r.url().includes("/api/link-preview"));
    await pasteText(page, ed, url);
    await page.keyboard.type(" next");
    finish();
    await reply;
    await expect(page.locator(".lit-paste-menu")).toHaveCount(0);
    await expect(ed).toContainText(url + " next");
  });

  test("Preview makes a card and YouTube offers Embed", async ({ user: page }) => {
    await page.route("**/api/link-preview**", (r) =>
      r.fulfill({ json: { url: "https://example.com/b", title: "Bee", description: "Buzz", icon: "", image: "" } }),
    );
    const { ed } = await fresh(page);
    const paste = (url: string) => pasteText(page, ed, url);
    await paste("https://example.com/b");
    await page.locator(".lit-paste-menu .lit-menu-item", { hasText: "Preview" }).click();
    await expect(ed.locator(".lit-bookmark")).toContainText("Bee");
    await ed.locator(".bn-block-outer").last().click();
    await paste("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    await page.locator(".lit-paste-menu .lit-menu-item", { hasText: "Embed" }).click();
    await expect(ed.locator(".lit-embed iframe")).toHaveAttribute("src", /youtube\.com\/embed\/dQw4w9WgXcQ/);
  });

  test("a pasted page link uses the same live title on a blank line and in text", async ({ user: page }) => {
    const other = await apiPage(page, { title: uniq("Mentioned") });
    const { ed } = await fresh(page);
    const url = new URL(page.url()).origin + "/p/" + other.id + "/old-title";
    await pasteText(page, ed, url);
    const menu = page.locator(".lit-paste-menu");
    await expect(menu.getByRole("menuitem")).toHaveText([/Mentioned.*Use title.*Page/, "Keep URL", "Preview"]);
    await expect(ed).toContainText(url);
    await page.keyboard.press("Enter");
    await expect(ed.locator(".bn-inline-content .lit-mention")).toContainText(other.title);
    await expect(ed).toBeFocused();
    await page.keyboard.type("Read ");
    await expect(ed).toContainText("Read");
    await pasteText(page, ed, url);
    await page.keyboard.press("Enter");
    await expect(ed.locator(".lit-mention")).toHaveText([other.title, other.title]);
    await expect(page.locator(".lit-paste-menu")).toHaveCount(0);
  });

  test("pasting a database waits for Embed and removing the reference keeps the source", async ({ user: page }) => {
    const db = await apiPage(page, { title: uniq("Travel"), kind: "database" });
    const { ed } = await fresh(page);
    const url = new URL(page.url()).origin + "/p/" + db.id;
    await pasteText(page, ed, url);
    const menu = page.locator(".lit-paste-menu");
    await expect(menu.getByRole("menuitem")).toHaveText([/Travel.*Use title.*Database/, "Keep URL", "Preview", "Embed"]);
    await expect(ed).toContainText(url);
    await expect(ed.locator(".lit-reference")).toHaveCount(0);
    await menu.getByRole("menuitem", { name: "Embed", exact: true }).click();
    await expect(ed.locator(".lit-reference .lit-db")).toBeVisible();
    await ed.locator(".lit-page-block-title").click({ button: "right" });
    await page.getByText("Remove from page", { exact: true }).click();
    await expect(ed.locator(".lit-reference")).toHaveCount(0);
    expect((await page.request.get("/api/databases/" + db.id)).ok()).toBeTruthy();
  });
});

test.describe("dates", () => {
  test("@today makes a live date; clicking it opens a picker", async ({ user: page }) => {
    const { ed } = await fresh(page);
    await page.keyboard.type("due @tomorrow");
    await expect(page.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText("Tomorrow");
    await page.keyboard.press("Enter");
    const mention = ed.locator(".lit-date-mention");
    await expect(mention).toHaveText("@Tomorrow");
    await mention.click();
    const pop = page.locator(".lit-date-popup");
    await expect(pop).toBeVisible();
    await pop.locator(".lit-date-day.lit-today").click();
    await expect(mention).toHaveText("@Today");
    await mention.click();
    await page.locator(".lit-date-popup .lit-menu-item", { hasText: "Remove" }).click();
    await expect(ed.locator(".lit-date-mention")).toHaveCount(0);
  });
});

test.describe("blocks", () => {
  test("a private callout in a shared page preview keeps its uploaded icon private after reload", async ({ user: page, browser }) => {
    const host = await apiPage(page, { title: uniq("Shared host") });
    const note = await apiPage(page, { title: uniq("Private note"), isPrivate: true });
    const body = await page.request.put(`/api/agent/pages/${note.id}/content`, {
      data: { blocks: [{ type: "callout", content: "Reminder" }] },
    });
    expect(body.ok()).toBe(true);
    await page.goto(`/p/${host.id}?peek=${note.id}`);
    const icon = page.getByRole("dialog", { name: "Page preview" }).locator(".lit-callout-icon");
    await icon.click();
    const picker = page.locator(".lit-callout-picker");
    await picker.getByRole("tab", { name: "Upload" }).click();
    await picker.locator("input[type=file]").setInputFiles({
      name: "Badge.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
    });
    const image = icon.locator("img");
    await expect(image).toHaveJSProperty("naturalWidth", 1);
    const src = (await image.getAttribute("src"))!;
    expect(src).toMatch(/^\/uploads\/[a-z0-9]{16}\.png$/);
    await expect.poll(async () => (await (await page.request.get(`/api/agent/pages/${note.id}/content?format=blocks`)).json()).blocks[0].props.emoji).toBe(src);
    await page.reload();
    await expect(image).toHaveAttribute("src", src);
    await expect(image).toHaveJSProperty("naturalWidth", 1);
    await expect(icon).toHaveText("");
    const reader = await signIn(browser, uniq("Reader"));
    try {
      expect((await reader.request.get(`/api/pages/${host.id}`)).status()).toBe(200);
      expect((await reader.request.get(src)).status()).toBe(404);
    } finally {
      await reader.context().close();
    }
    await image.click();
    await picker.getByRole("button", { name: "Remove" }).click();
    await expect(icon).toBeHidden();
    await expect(image).toHaveCount(0);
  });

  test("Enter in the middle of the title moves the rest into the page", async ({ user: page }) => {
    await newPage(page, { title: "Hello world" });
    const ed = await editor(page);
    const title = page.locator(".lit-title");
    await title.click();
    await page.keyboard.press(mac ? "Meta+ArrowRight" : "End");
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");
    await expect(title).toHaveValue("Hello");
    await expect.poll(() => docText(ed)).toBe(" world");
    await expect(ed).toBeFocused();
  });

});
