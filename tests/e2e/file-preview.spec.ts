import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { Page } from "@playwright/test";
import { test, expect, apiPage, editor, grantClipboard, modKey, newPage } from "./fixtures";

const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");

async function sampleImage(page: Page, mime: string) {
  const data = await page.evaluate(type => {
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 160;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "teal";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL(type).split(",")[1];
  }, mime);
  return Buffer.from(data, "base64");
}

test("loose PNG and JPEG files open by name, icon or Space and zoom without leaving the page", { tag: "@browsers" }, async ({ user: page }) => {
  const zip = new JSZip();
  const png = await sampleImage(page, "image/png");
  zip.file("Diagram.PNG", png);
  zip.file("Photo.jpg", await sampleImage(page, "image/jpeg"));
  zip.file("Vector.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40"/></svg>');
  const imported = await page.request.post("/api/import", {
    multipart: { file: { name: "Images.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) } },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  await page.goto(`/p/${(await imported.json()).rootId}`);
  const ed = await editor(page);
  const preview = page.getByRole("dialog", { name: "Image preview" });
  await ed.getByText("Diagram.PNG").click();
  const image = preview.getByRole("img", { name: "Diagram.PNG" });
  await expect(image).toHaveJSProperty("naturalWidth", 240);
  await image.click();
  await expect(preview.getByRole("button", { name: "Fit image" })).toBeVisible();
  await expect.poll(() => image.evaluate(img => img.clientWidth)).toBeGreaterThan(240);
  const save = preview.getByRole("button", { name: "Download image" });
  await image.click({ button: "right" });
  await expect(save).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(save).toBeHidden();
  await expect(preview).toBeVisible();
  await image.click({ button: "right" });
  const originalImage = page.waitForEvent("download");
  await save.click();
  const file = await originalImage;
  expect(file.suggestedFilename()).toBe("Diagram.PNG");
  expect(await readFile(await file.path())).toEqual(png);
  await expect(save).toBeHidden();
  await image.click();
  await expect(image).toHaveJSProperty("clientWidth", 240);
  const download = page.waitForEvent("download");
  await preview.getByRole("link", { name: "Download" }).click();
  expect((await download).suggestedFilename()).toBe("Diagram.PNG");
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await expect(page.getByRole("button", { name: "Rename file" })).toBeVisible();
  await page.keyboard.press("Space");
  await expect(image).toBeVisible();
  await page.keyboard.press("Space");
  await expect(preview).toBeHidden();
  await ed.locator('[data-content-type="file"]', { hasText: "Photo.jpg" }).locator(".bn-file-icon").click();
  await expect(preview.getByRole("img", { name: "Photo.jpg" })).toHaveJSProperty("naturalWidth", 240);
  await preview.getByRole("button", { name: "Close image preview" }).click();
  await expect(preview).toBeHidden();
  await ed.getByText("Vector.svg").click();
  await expect(preview.locator("img")).toHaveJSProperty("naturalWidth", 80);
  await expect(preview.getByRole("link", { name: "Open in new tab" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const original = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download file" }).click();
  expect((await original).suggestedFilename()).toBe("Vector.svg");
  await expect(ed.getByText("Diagram.PNG")).toBeVisible();
});

test("an uploaded SVG previews safely and changes display in place", async ({ user: page }) => {
  const { id } = await newPage(page, { title: "SVG diagram" });
  const ed = await editor(page);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="90"><rect id="svg-marker" width="240" height="90" fill="teal"/></svg>');
  let uploads = 0;
  page.on("request", req => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/uploads") uploads++;
  });
  await ed.locator(".bn-inline-content").first().click();
  await page.keyboard.type("/image");
  await expect(page.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText("Image");
  await page.keyboard.press("Enter");
  await page.locator(".bn-panel input[type=file]").setInputFiles({ name: "Vector.svg", mimeType: "image/svg+xml", buffer: svg });
  const block = ed.locator('[data-node-type="blockContainer"]').first();
  const content = block.locator(".bn-block-content");
  await expect(content).toHaveAttribute("data-url", /^\/uploads\/[a-z0-9]{16}\.svg$/);
  const url = (await content.getAttribute("data-url"))!;
  const blockId = await block.getAttribute("data-id");
  const headers = (await page.request.get(url)).headers();
  expect(headers["content-type"]).toContain("image/svg+xml");
  expect(headers["content-disposition"]).toContain("attachment");
  expect(headers["content-security-policy"]).toContain("sandbox");
  expect(headers["x-content-type-options"]).toBe("nosniff");

  const image = block.locator("img");
  const file = block.locator(".bn-file-name-with-icon");
  const check = async (kind: string) => {
    await expect(block).toHaveAttribute("data-id", blockId!);
    await expect(content).toHaveAttribute("data-content-type", kind);
    await expect(content).toHaveAttribute("data-url", url);
    await expect(content).toHaveAttribute("data-name", "Vector.svg");
    if (kind === "image") await expect(image).toHaveJSProperty("naturalWidth", 240);
    else await expect(file).toContainText("Vector.svg");
  };
  await check("image");
  await image.dblclick();
  const preview = page.getByRole("dialog", { name: "Image preview" });
  await expect(preview.locator("img")).toHaveJSProperty("naturalWidth", 240);
  await expect(preview.locator("a[target=_blank], iframe, embed, object")).toHaveCount(0);
  await expect(page.locator("#svg-marker")).toHaveCount(0);
  const download = page.waitForEvent("download");
  await preview.getByRole("link", { name: "Download" }).click();
  const original = await download;
  expect(original.suggestedFilename()).toBe("Vector.svg");
  expect(await readFile(await original.path())).toEqual(svg);
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();

  await image.click({ button: "right" });
  const menu = page.locator(".lit-block-menu");
  await expect(menu.getByText("View original")).toHaveCount(0);
  await menu.getByText("Show as file").click();
  await check("file");
  const mod = await modKey(page);
  await page.keyboard.press(`${mod}+z`);
  await check("image");
  await page.keyboard.press(`${mod}+Shift+z`);
  await check("file");
  await expect.poll(async () => (await (await page.request.get(`/api/agent/pages/${id}/content?format=blocks`)).json()).blocks[0]?.type).toBe("file");
  await page.reload();
  await check("file");
  expect(uploads).toBe(1);
});

test("renaming a file changes downloads after reload without renaming another reference", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: "Shared attachment" });
  const bytes = Buffer.from("One upload, two labels");
  const uploaded = await page.request.post(`/api/uploads?pageId=${id}`, {
    multipart: { file: { name: "Notes.txt", mimeType: "text/plain", buffer: bytes } },
  });
  expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
  const { url } = await uploaded.json();
  const saved = await page.request.put(`/api/agent/pages/${id}/content`, {
    data: { blocks: ["Notes.txt", "Summary.txt"].map(name => ({ type: "file", props: { name, url } })) },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  const preview = page.locator("dialog[open]");
  const rename = async () => {
    await ed.getByText("Notes.txt", { exact: true }).click({ button: "right" });
    await page.locator('.lit-block-menu [data-id="rename"]').click();
    const input = page.getByRole("textbox", { name: "File name", exact: true });
    await expect(input).toHaveValue("Notes.txt");
    return input;
  };
  await (await rename()).fill("Cancelled.txt");
  await page.keyboard.press("Escape");
  await expect(ed.getByText("Notes.txt", { exact: true })).toBeVisible();
  const renamed = "דוח 2026.txt";
  await (await rename()).fill(renamed);
  await page.keyboard.press("Enter");
  await expect(ed.getByText(renamed, { exact: true })).toBeVisible();
  const mod = await modKey(page);
  await page.keyboard.press(`${mod}+z`);
  await expect(ed.getByText("Notes.txt", { exact: true })).toBeVisible();
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await (await page.request.get(`/api/agent/pages/${id}/content?format=blocks`)).json()).blocks[0]?.props.name).toBe(renamed);
  await page.reload();
  for (const name of [renamed, "Summary.txt"]) {
    await ed.getByText(name, { exact: true }).click();
    const pending = page.waitForEvent("download");
    await preview.getByRole("link", { name: "Download" }).click();
    const file = await pending;
    expect(file.suggestedFilename()).toBe(name);
    expect(await readFile(await file.path())).toEqual(bytes);
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
  }
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download file" }).click();
  expect((await pending).suggestedFilename()).toBe("Summary.txt");
});

test("locked pages preview local links, cap plain text and offer downloads for invalid or unsupported files", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: "Files" });
  const upload = async (name: string, buffer: Buffer) => {
    const res = await page.request.post(`/api/uploads?pageId=${id}`, {
      multipart: { file: { name, mimeType: "application/octet-stream", buffer } },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()).url as string;
  };
  const photo = await upload("Photo.jpg", await sampleImage(page, "image/jpeg"));
  const log = await upload("Details.txt", Buffer.from("<b>Example</b>\n" + "x".repeat(70000) + "hidden suffix"));
  const saved = await page.request.put(`/api/agent/pages/${id}/content`, {
    data: { blocks: [
      { type: "paragraph", content: [{ type: "link", href: photo, content: [{ type: "text", text: "See image", styles: {} }] }] },
      { type: "file", props: { name: "Details.txt", url: log } },
      { type: "file", props: { name: "Broken.png", url: await upload("Broken.png", Buffer.from("not an image")) } },
      { type: "file", props: { name: "Archive", url: await upload("Archive.zip", Buffer.from("data")) } },
      { type: "image", props: { name: "Photo.jpg", url: photo, crop: "0,250,1000,750" } },
    ] },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
  expect((await page.request.patch(`/api/pages/${id}`, { data: { locked: true } })).ok()).toBeTruthy();
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  const cropped = ed.locator(".lit-cropped-image");
  await expect(cropped).toHaveCSS("height", "80px");
  await cropped.click({ button: "right" });
  await expect(page.getByText("Crop image", { exact: true })).toHaveCount(0);
  await ed.getByRole("link", { name: "See image" }).click();
  const preview = page.locator("dialog[open]");
  await expect(preview.locator("img")).toHaveJSProperty("naturalWidth", 240);
  await page.keyboard.press("Escape");
  const response = page.waitForResponse(new URL(log, page.url()).href);
  await ed.getByText("Details.txt").click();
  expect((await response).request().headers().range).toBe("bytes=0-65536");
  await expect(preview.locator("pre")).toContainText("<b>Example</b>");
  await expect(preview.locator("pre b")).toHaveCount(0);
  await expect(preview).toContainText("Showing the first 64 KB");
  await expect(preview).not.toContainText("hidden suffix");
  await page.keyboard.press("Escape");
  for (const name of ["Broken.png", "Archive"]) {
    await ed.getByText(name, { exact: true }).click();
    await expect(preview).toContainText("Preview unavailable");
    if (name === "Archive") expect((await preview.boundingBox())!.height).toBeLessThan(250);
    await expect(preview.getByRole("link", { name: "Download" })).toHaveAttribute("download", name === "Archive" ? "Archive.zip" : name);
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
  }
});

test("image crops are reversible, keep the same upload and survive reload", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: "Photo" });
  const png = await sampleImage(page, "image/png");
  const upload = await page.request.post(`/api/uploads?pageId=${id}`, {
    multipart: { file: { name: "Tree.png", mimeType: "image/png", buffer: png } },
  });
  const { url } = await upload.json();
  const save = await page.request.put(`/api/agent/pages/${id}/content`, { data: { blocks: [
    { type: "image", props: { url, name: "Tree.png", caption: "A caption", previewWidth: 240 } },
    { type: "paragraph", content: "After the image" },
  ] } });
  expect(save.ok(), await save.text()).toBe(true);
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  const content = ed.locator('[data-content-type="image"]');
  const photo = content.locator("img");
  await expect(photo).toHaveJSProperty("naturalWidth", 240);
  const dialog = page.getByRole("dialog", { name: "Crop image" });
  const open = async () => {
    await content.locator(".bn-visual-media-wrapper").click({ button: "right" });
    await page.locator(".lit-block-menu").getByText("Crop image").click();
    await expect(dialog.getByRole("button", { name: "Done" })).toBeEnabled();
  };
  await open();
  const canvas = (await dialog.locator("img").boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height - 2);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2 - 2);
  await page.mouse.up();
  const top = dialog.getByRole("button", { name: "Adjust top", exact: true });
  await top.press("Shift+ArrowDown");
  await dialog.getByRole("button", { name: "Done" }).click();
  const cropped = content.locator(".lit-cropped-image");
  await expect(cropped).toHaveCSS("height", "72px");
  await expect(cropped).toHaveCSS("width", "240px");
  await expect(content).toContainText("A caption");
  const mod = await modKey(page);
  await page.keyboard.press(`${mod}+z`);
  await expect(cropped).toHaveCount(0);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(cropped).toBeVisible();
  await expect.poll(async () =>
    (await (await page.request.get(`/api/agent/pages/${id}/content?format=blocks`)).json()).blocks[0]?.props.crop
  ).toBe("0,50,1000,500");
  await page.reload();
  await expect(cropped).toHaveCSS("height", "72px");
  await expect(content).toHaveAttribute("data-url", url);
  await cropped.hover();
  const handle = content.locator(".bn-resize-handle").last();
  await handle.hover();
  const box = (await handle.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(box.x - 35, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => cropped.evaluate(node => node.clientWidth)).toBeLessThan(240);
  await page.keyboard.press(`${mod}+z`);
  await expect(cropped).toHaveCSS("width", "240px");
  await grantClipboard(page);
  await cropped.click();
  await page.getByRole("button", { name: "Crop image" }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await cropped.click();
  await page.keyboard.press("Escape");
  await expect(ed.locator(".lit-block-selected")).toHaveCount(1);
  await page.keyboard.press(`${mod}+c`);
  await page.keyboard.press(`${mod}+v`);
  await expect(cropped).toHaveCount(2);
  await expect(cropped.last()).toHaveCSS("height", "72px");
  await page.keyboard.press(`${mod}+z`);
  await expect(cropped).toHaveCount(1);
  await open();
  await dialog.getByText("Reset").click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(cropped).toBeVisible();
  await open();
  await dialog.getByText("Reset").click();
  await dialog.getByText("Done").click();
  await expect(cropped).toHaveCount(0);
  await expect(photo).toHaveCSS("height", "160px");
  expect(await (await page.request.get(url)).body()).toEqual(png);
});

test("new images and videos start centered, saved ones keep their alignment, and videos can be aligned", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: "Media" });
  const upload = async (name: string, mimeType: string, buffer: Buffer) => {
    const res = await page.request.post(`/api/uploads?pageId=${id}`, { multipart: { file: { name, mimeType, buffer } } });
    expect(res.ok(), await res.text()).toBe(true);
    return (await res.json()).url as string;
  };
  const photo = await upload("Tree.png", "image/png", await sampleImage(page, "image/png"));
  const clip = await upload("Clip.mp4", "video/mp4", Buffer.from("not really a video"));
  const save = await page.request.put(`/api/agent/pages/${id}/content`, { data: { blocks: [
    { type: "image", props: { url: photo, name: "New.png", previewWidth: 240 } },
    { type: "image", props: { url: photo, name: "Old.png", previewWidth: 240, textAlignment: "left" } },
    { type: "video", props: { url: clip, name: "Clip.mp4", previewWidth: 240 } },
  ] } });
  expect(save.ok(), await save.text()).toBe(true);
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  type L = import("@playwright/test").Locator;
  const images = ed.locator('[data-content-type="image"]');
  const video = ed.locator('[data-content-type="video"]');
  // Where the media sits in its block: "center", "left" or "right" of the text column.
  const placed = async (block: L) => {
    await expect(block.locator(".bn-visual-media-wrapper, .bn-add-file-button").first()).toBeVisible();
    const b = (await block.boundingBox())!;
    const m = (await block.locator(".bn-visual-media-wrapper, .bn-file-block-content-wrapper").first().boundingBox())!;
    if (m.width > b.width - 8) return "full";
    const middle = m.x + m.width / 2 - (b.x + b.width / 2);
    return Math.abs(middle) < 2 ? "center" : middle < 0 ? "left" : "right";
  };
  await expect.poll(() => placed(images.nth(0))).toBe("center");
  await expect.poll(() => placed(images.nth(1))).toBe("left");
  await expect.poll(() => placed(video)).toBe("center");

  // A video's menu offers Align (but not Crop), and the choice is saved.
  await video.locator(".bn-visual-media-wrapper").click({ button: "right" });
  const menu = page.locator(".lit-block-menu");
  await expect(menu.getByText("Crop image", { exact: true })).toHaveCount(0);
  await menu.getByText("Align", { exact: true }).click();
  await page.locator(".lit-block-menu").getByText("Left", { exact: true }).click();
  await expect.poll(() => placed(video)).toBe("left");
  await page.reload();
  const again = await editor(page);
  await expect.poll(() => placed(again.locator('[data-content-type="video"]'))).toBe("left");
  await expect.poll(() => placed(again.locator('[data-content-type="image"]').nth(1))).toBe("left");
  await expect.poll(() => placed(again.locator('[data-content-type="image"]').nth(0))).toBe("center");

  // The agent tools show only what differs from the default: the old image's "left".
  const blocks = (await (await page.request.get(`/api/agent/pages/${id}?format=blocks`)).json());
  const json = JSON.stringify(blocks);
  expect(json).toContain('"textAlignment":"left"');
  expect(json).not.toContain('"textAlignment":"center"');
});
