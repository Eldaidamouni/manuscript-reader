import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture, selectFixtureTitle } from "./paper-fixtures";

/** A small PDF whose middle page is turned sideways, as journals do for wide tables. */
function mixedPdf() {
  const sizes = ["612 792", "792 612", "612 792"];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count 3 /Kids [${sizes.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...sizes.flatMap((size, index) => {
      const text = `BT /F1 18 Tf 72 500 Td (Sideways fixture page ${index + 1}) Tj ET`;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size}] /Contents ${5 + index * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
        `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
      ];
    }),
  ];
  let file = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const start = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${file}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}

test("the selection menu never acts on text that is not shown, and one wide page does not widen the paper", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-reading-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    await page.goto(`${url}/paper/${paper.id}`);
    const menu = page.getByRole("toolbar", { name: "Selection actions" });
    const mark = page.locator(".selection-mark i");
    await selectFixtureTitle(page);
    await expect(menu).toBeVisible();
    await expect(mark).toHaveCount(0);
    // The browser drops the selection without a click.
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await expect(mark).toHaveCount(1);
    const title = await page.locator('.page[data-page-number="1"] .textLayer').getByText("on long-term prognosis of elderly", { exact: true }).boundingBox();
    const shown = await mark.boundingBox();
    if (!title || !shown) throw new Error("The marked passage is not visible.");
    expect(Math.abs(shown.x - title.x)).toBeLessThan(6);
    expect(Math.abs(shown.y - title.y)).toBeLessThan(12);
    await menu.getByRole("button", { name: "Highlight green" }).click();
    await expect(page.getByTestId("paper-highlight").locator(".TextHighlight__part").first()).toBeVisible();
    await expect(menu).toHaveCount(0);

    // Highlighted text stays selectable, whether the drag starts or ends on it.
    const selected = () => page.evaluate(() => window.getSelection()?.toString().replace(/\s+/g, " ").trim() ?? "");
    await selectFixtureTitle(page);
    await expect(menu).toBeVisible();
    expect(await selected()).toBe("on long-term prognosis of elderly");
    const drag = async (from: [number, number], to: [number, number]) => {
      await page.mouse.move(title.x + from[0], title.y + title.height * from[1]);
      await page.mouse.down();
      await page.mouse.move(title.x + to[0], title.y + title.height * to[1], { steps: 12 });
      await page.mouse.up();
    };
    for (const [from, to] of [[[60, 0.5], [200, 1.6]], [[200, 1.6], [60, 0.5]]] as [[number, number], [number, number]][]) {
      await drag(from, to);
      await expect(menu).toBeVisible();
      const text = await selected();
      expect(text).toContain("prognosis of elderly patients");
      expect(text.length).toBeLessThan(80);
    }
    // A plain click still opens the highlight's own menu.
    await page.mouse.click(title.x + 100, title.y + title.height / 2);
    await expect(page.getByRole("toolbar", { name: "Highlight actions" })).toBeVisible();
    await expect(menu).toHaveCount(0);
    await page.keyboard.press("Escape");

    await selectFixtureTitle(page);
    await expect(menu).toBeVisible();
    await page.getByRole("button", { name: "Find in PDF" }).click();
    await expect(menu).toHaveCount(0);

    const response = await page.request.post(url + "/api/papers/import", {
      multipart: { file: { name: "mixed.pdf", mimeType: "application/pdf", buffer: mixedPdf() }, aiPolicy: "local_only" },
    });
    const mixed = paperSchema.parse(await response.json());
    await page.goto(`${url}/paper/${mixed.id}`);
    const viewer = page.locator(".PdfHighlighter");
    const measure = () => viewer.evaluate((element) => ({
      sideways: getComputedStyle(element).overflowX, width: element.clientWidth,
      pages: [...element.querySelectorAll<HTMLElement>(".page")].map((item) => item.offsetWidth),
    }));
    await expect(page.locator('.page[data-page-number="1"] .textLayer')).toContainText("Sideways fixture");
    await expect.poll(async () => { const { pages, width } = await measure(); return pages.length === 3 && Math.abs(pages[0] - width) <= 1 && pages[1] > width; }).toBe(true);
    expect((await measure()).sideways).toBe("hidden");
    const before = (await measure()).pages;
    const field = page.getByRole("textbox", { name: "Page number" });
    await field.fill("2");
    await field.press("Enter");
    await expect.poll(async () => (await measure()).sideways).toBe("auto");
    // Closing the panel there still fits the usual page.
    await page.getByRole("button", { name: "Hide notes panel" }).click();
    await expect.poll(async () => { const { pages, width } = await measure(); return pages[0] > before[0] && Math.abs(pages[0] - width) <= 1; }).toBe(true);
    await field.fill("1");
    await field.press("Enter");
    await expect.poll(async () => (await measure()).sideways).toBe("hidden");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
