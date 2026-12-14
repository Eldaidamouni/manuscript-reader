import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

// Frame times depend on how busy the computer is, so this checks the two causes of stutter instead.
test("pages are drawn with acceleration, and only pages near view keep their invisible text", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-smooth-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    await page.goto(`${url}/paper/${paper.id}`);
    const viewer = page.locator(".PdfHighlighter");
    const text = (number: number) => viewer.locator(`.page[data-page-number="${number}"] .textLayer`);
    const field = page.getByRole("textbox", { name: "Page number" });
    await expect(text(1)).toContainText("orthostatic");
    expect(await viewer.locator(".canvasWrapper canvas").first().evaluate((canvas: HTMLCanvasElement) =>
      canvas.getContext("2d")?.getContextAttributes().willReadFrequently)).toBe(false);

    // The first page stays drawn in memory, without its text.
    await field.fill("5");
    await field.press("Enter");
    await expect(text(5)).toContainText("mortality");
    await expect(text(5)).not.toHaveCSS("display", "none");
    await expect(text(1)).toHaveCSS("display", "none");

    // Find still reaches a word on a page whose text was left out.
    await page.getByRole("button", { name: "Find in PDF" }).click();
    await page.getByRole("searchbox", { name: "Find in PDF" }).fill("rarely been");
    await page.getByRole("button", { name: "Next match" }).click();
    await expect(text(1)).not.toHaveCSS("display", "none");
    await expect.poll(() => page.evaluate(() => {
      const [range] = [...(CSS.highlights.get("reader-find-current") ?? [])] as Range[];
      const view = document.querySelector(".PdfHighlighter")?.getBoundingClientRect();
      const box = range?.getBoundingClientRect();
      return !!view && !!box?.height && box.top >= view.top && box.bottom <= view.bottom;
    })).toBe(true);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
