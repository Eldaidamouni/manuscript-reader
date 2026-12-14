import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

// Selected text and highlights follow PDF.js's invisible text. Pages that shared one canvas changed each other's font.
test("the invisible text of each page is measured apart and has the same width every time", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-width-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    await page.addInitScript(() => {
      const measured = new Set<string>();
      (window as Window & { measured?: Set<string> }).measured = measured;
      const measure = Reflect.get(CanvasRenderingContext2D.prototype, "measureText") as (text: string) => TextMetrics;
      CanvasRenderingContext2D.prototype.measureText = function measureText(text) {
        // The letters measured for a font's height are empty, and belong to no page.
        if (text && this.canvas.className === "hiddenCanvasElement") measured.add(this.canvas.lang);
        return measure.call(this, text);
      };
    });
    const widths = new Set<string>();
    for (let visit = 0; visit < 5; visit += 1) {
      await page.goto(`${url}/paper/${paper.id}?page=4`);
      for (const number of [1, 4, 5]) await page.locator(`.page[data-page-number="${number}"] .endOfContent`).waitFor({ state: "attached" });
      widths.add(await page.evaluate(() => [1, 4, 5].flatMap((number) =>
        [...document.querySelectorAll<HTMLElement>(`.page[data-page-number="${number}"] .textLayer span[role="presentation"]`)]
          .map((span) => Number(/scaleX\(([\d.]+)/.exec(span.style.transform)?.[1] ?? 0).toFixed(3))).join()));
      const languages = await page.evaluate(() => [...(window as Window & { measured?: Set<string> }).measured ?? []]);
      expect(languages.length).toBeGreaterThanOrEqual(3);
      for (const language of languages) expect(language).toMatch(/x-p\d+$/);
    }
    expect(widths.size).toBe(1);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
