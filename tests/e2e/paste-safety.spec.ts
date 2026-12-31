import type { Locator, Page } from "@playwright/test";
import { test, expect, apiPage, editor, uniq } from "./fixtures";

// Pasted HTML and Markdown come from anywhere. Nothing in them may run in the app's origin.

async function open(page: Page) {
  const p = await apiPage(page, { title: uniq("Paste") });
  const r = await page.request.put(`/api/agent/pages/${p.id}/content`, { data: { blocks: [{ type: "paragraph", content: "" }] } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await page.goto(`/p/${p.id}`);
  return editor(page);
}

async function paste(ed: Locator, data: Record<string, string>) {
  await ed.locator(".bn-inline-content").first().click();
  await ed.evaluate((root, data) => {
    const clipboardData = new DataTransfer();
    for (const [type, value] of Object.entries(data)) clipboardData.setData(type, value);
    root.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, data);
}

// Handlers on a broken image fire after the load fails. Wait until the same markup
// in a live element has run, so a pass means it was stopped, not that it was slow.
async function settle(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const div = document.createElement("div");
    (window as any).__control = () => { div.remove(); resolve(); };
    div.innerHTML = '<img src="/missing-control.png" onerror="window.__control()">';
    document.body.append(div);
  }));
}

const xss = (page: Page) => page.evaluate(() => (window as any).__xss);

const payloads: [string, Record<string, string>][] = [
  ["HTML", { "text/html": '<p>Hello</p><img src=x onerror="window.__xss=1">', "text/plain": "Hello" }],
  ["Word HTML", {
    "text/html": '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><body><p class=MsoNormal>Hello<o:p></o:p></p><img src=x onerror="window.__xss=2"></body></html>',
    "text/plain": "Hello",
  }],
  ["Google Docs HTML", { "text/html": '<b id="docs-internal-guid-1"><p>Hello</p><img src=x onerror="window.__xss=3"></b>', "text/plain": "Hello" }],
  ["Markdown in plain text", { "text/plain": '# Hello\n\nSome **bold** text\n\n<img src=x onerror="window.__xss=4">\n' }],
  ["text/markdown", { "text/markdown": 'Hello\n\n<img src=x onerror="window.__xss=5">\n' }],
  ["plain text as Markdown", { "text/plain": 'Hello <img src=x onerror="window.__xss=6">' }],
  ["Literacy blocks", {
    "text/html": '<template data-literacy-blocks><div data-node-type="blockContainer"><p>Hello</p></div><img src=x onerror="window.__xss=7"></template><img src=x onerror="window.__xss=7">',
    "text/plain": "Hello",
  }],
  ["BlockNote HTML", { "blocknote/html": '<p>Hello</p><img src=x onerror="window.__xss=8">', "text/plain": "Hello" }],
];

for (const [name, data] of payloads) test(`pasting ${name} with a script handler pastes the text and runs nothing`, async ({ user: page }) => {
  const ed = await open(page);
  await paste(ed, data);
  await expect(ed).toContainText("Hello");
  await settle(page);
  expect(await xss(page)).toBeUndefined();
});

test("pasted links and images keep safe URLs and drop script URLs", async ({ user: page }) => {
  // The pasted image is served here: the test must not depend on the network resolving example.com.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
  await page.route("https://example.com/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: png }));
  const ed = await open(page);
  await paste(ed, {
    "text/html": '<p dir="rtl">שלום <b>bold</b> <a href="https://example.com/a">safe</a> <a href="javascript:window.__xss=9">bad</a> <a href=" JaVa&#x09;script:window.__xss=9">bad2</a></p>'
      + '<ul><li>one</li><li>two</li></ul><table><tr><td>A</td><td>B</td></tr></table>'
      + '<img src="https://example.com/pic.png" alt="pic"><svg><a xlink:href="javascript:window.__xss=9"><text>svg</text></a></svg>',
    "text/plain": "x",
  });
  await expect(ed).toContainText("שלום");
  await expect(ed.locator("strong, b").filter({ hasText: "bold" })).toHaveCount(1);
  await expect(ed.locator('a[href="https://example.com/a"]')).toHaveText("safe");
  await expect(ed.locator("a", { hasText: "bad" })).toHaveCount(0);
  await expect(ed).toContainText("bad");
  await expect(ed.locator('[data-content-type="bulletListItem"]')).toHaveCount(2);
  await expect(ed.locator("td")).toHaveText(["A", "B"]);
  await expect(ed.locator('[data-content-type="image"]')).toHaveAttribute("data-url", "https://example.com/pic.png");
  expect(await ed.locator("a[href]").evaluateAll(as => as.map(a => a.getAttribute("href")).filter(h => /script:/i.test(h ?? "")))).toEqual([]);
  await settle(page);
  expect(await xss(page)).toBeUndefined();
});
