import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test, expect, editor } from "./fixtures";

const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");
// Use Chromium's full browser. Its headless shell has no PDF viewer.
if ((process.env.E2E_BROWSER ?? "chromium") === "chromium") test.use({ channel: "chromium" });

function documentPdf() {
  const text = "BT /F1 24 Tf 48 714 Td (Preview sample) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((obj, i) => {
    xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  return Buffer.from(`${pdf}${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

test("imported PDF files and inline links open in Literacy, with download and editing still available", { tag: "@browsers" }, async ({ user: page }) => {
  const pdf = documentPdf();
  const zip = new JSZip();
  zip.file("Guide.md", "[Report.PDF](Report.PDF)\n\nAlso [read the report](Report.PDF).\n\n[Other.pdf](Other.bin)");
  zip.file("Report.PDF", pdf);
  zip.file("Other.bin", "Unrelated attachment");
  const imported = await page.request.post("/api/import", {
    multipart: { file: { name: "Guide.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) } },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  await page.goto(`/p/${(await imported.json()).rootId}`);
  const ed = await editor(page);
  const file = ed.locator('[data-content-type="file"]', { hasText: "Report.PDF" });
  const link = ed.getByRole("link", { name: "read the report" });
  const preview = page.getByRole("dialog", { name: "PDF preview" });
  const url = await link.evaluate(a => (a as HTMLAnchorElement).href);
  const viewer = await page.evaluate(() => navigator.pdfViewerEnabled !== false);
  // WebKit's PDF plug-in can fetch the document outside Playwright's page events.
  const response = viewer && page.context().browser()?.browserType().name() !== "webkit" ? page.waitForResponse(url) : null;
  await file.getByText("Report.PDF").click();
  await expect(preview).toBeVisible();
  if (viewer) {
    expect((await (response ?? page.request.get(url))).headers()["content-type"]).toContain("application/pdf");
    await expect(preview.locator("object")).toHaveAttribute("data", url);
    await expect(preview.locator("object")).toBeVisible();
  } else await expect(preview).toContainText("Preview unavailable");
  const open = preview.getByRole("link", { name: "Open in new tab" });
  await expect(open).toHaveAttribute("href", url);
  await expect(open).toHaveAttribute("target", "_blank");
  const checkDownload = async (filename: string) => {
    const download = page.waitForEvent("download");
    await preview.getByRole("link", { name: "Download" }).click();
    const saved = await download;
    expect(saved.suggestedFilename()).toBe(filename);
    expect(await readFile(await saved.path())).toEqual(pdf);
  };
  await checkDownload("Report.PDF");
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await page.getByRole("button", { name: "Rename file" }).click();
  await page.locator("input[name=file-name]").fill("Annual report");
  await page.keyboard.press("Enter");
  await expect(page.locator("input[name=file-name]")).toBeHidden();
  await expect(ed.getByText("Annual report")).toBeVisible();
  await page.keyboard.press("Space");
  await expect(preview).toContainText("Annual report.pdf");
  await checkDownload("Annual report.pdf");
  await preview.getByRole("button", { name: "Close PDF preview" }).click();
  await link.click();
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await ed.getByText("Other.pdf").click();
  await expect(preview).toBeHidden();
});
