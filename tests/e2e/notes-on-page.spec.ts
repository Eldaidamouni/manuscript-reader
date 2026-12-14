import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture, moreTool, selectFixtureTitle } from "./paper-fixtures";

test("a highlight shows its note, and one highlight can continue on the next page", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-onpage-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => { document.documentElement.dataset.copied = text; return Promise.resolve(); } } });
    });
    const paper = await importPaperFixture(page.request, url);
    const highlights = async () => libraryHighlightSchema.array().parse(await (await page.request.get(`${url}/api/papers/${paper.id}/highlights`)).json());
    await page.goto(`${url}/paper/${paper.id}`);
    const menu = page.getByRole("toolbar", { name: "Selection actions" });
    const marker = page.getByRole("button", { name: "Open the note on this highlight" });

    await selectFixtureTitle(page);
    await menu.getByRole("button", { name: "Highlight yellow" }).click();
    await expect(page.getByTestId("paper-highlight")).toHaveCount(1);
    await expect(marker).toHaveCount(0);
    await page.getByTestId("paper-highlight").locator(".TextHighlight__part").first().click({ force: true });
    await page.getByRole("toolbar", { name: "Highlight actions" }).getByRole("button", { name: "Note", exact: true }).click();
    await page.getByRole("textbox", { name: "Note text" }).fill("Compare with the **next** cohort.");
    await expect(marker).toHaveAttribute("title", "Compare with the next cohort.");
    await page.getByRole("tab", { name: "Summary", exact: true }).click();
    await marker.click();
    await expect(page.getByRole("textbox", { name: "Note text" })).toContainText("Compare with the");
    await expect(page.getByRole("toolbar", { name: "Highlight actions" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("textbox", { name: "Note text" })).toHaveCount(0);
    await page.getByRole("button", { name: "Highlights and bookmarks" }).click();
    await expect(page.locator(".highlight-note")).toContainText("Compare with the next cohort.");
    await page.getByRole("button", { name: "Highlights and bookmarks" }).click();

    // From the end of page 3 to the start of page 4. The footer and the running head come between them.
    const viewer = page.locator(".PdfHighlighter");
    const sheet = (number: number) => viewer.locator(`.page[data-page-number="${number}"]`);
    // Closing the list makes the page wider. A jump during that moment would be undone by the new fit.
    await expect.poll(() => viewer.evaluate((element) => element.clientWidth - (element.querySelector<HTMLElement>('.page[data-page-number="1"]')?.offsetWidth ?? 0))).toBeLessThan(3);
    await page.getByRole("textbox", { name: "Page number" }).fill("3");
    await page.keyboard.press("Enter");
    await expect(sheet(3).locator(".textLayer")).toContainText("survival");
    const spot = (number: number, words: string, side: "left" | "right") => sheet(number).locator(".textLayer").evaluate((layer, [wanted, edge]) => {
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        const at = node.data.indexOf(wanted);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + wanted.length);
        const box = range.getBoundingClientRect();
        return { x: edge === "left" ? box.left + 1 : box.right - 1, y: box.top + box.height / 2 };
      }
      throw new Error(`“${wanted}” was not found.`);
    }, [words, side] as const);
    let [from, to] = [{ x: 0, y: 0 }, { x: 0, y: 0 }];
    await expect(async () => {
      await viewer.evaluate((element) => {
        const next = element.querySelector<HTMLElement>('.page[data-page-number="4"]')!;
        element.scrollTop = next.offsetTop - element.clientHeight / 2;
      });
      await page.waitForTimeout(400);
      [from, to] = [await spot(3, "adopted to make", "left"), await spot(4, "Demographic", "right")];
      expect(from.y).toBeGreaterThan(150);
      expect(to.y).toBeGreaterThan(from.y);
    }).toPass();
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 25 });
    await page.mouse.up();
    await expect(menu).toBeVisible();
    await menu.getByRole("button", { name: "Copy with citation" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-copied", /\(Hu et al\. 2024, pp\. 3–4\)$/);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 25 });
    await page.mouse.up();
    await menu.getByRole("button", { name: "Highlight green" }).click();
    await expect.poll(async () => (await highlights()).length).toBe(2);
    const saved = (await highlights()).find(({ pageNumber }) => pageNumber === 3);
    if (saved?.kind !== "text") throw new Error("The highlight was not saved.");
    expect(new Set(saved.rects.map((rect) => rect.pageNumber ?? 3))).toEqual(new Set([3, 4]));
    expect(saved.quote).toMatch(/^adopted to make all analyses\. 3 Results 3\.1 Demographic$/);
    // One highlight is drawn on both pages and removed in one step.
    await expect(sheet(3).getByTestId("paper-highlight")).toHaveCount(1);
    await expect(sheet(4).getByTestId("paper-highlight")).toHaveCount(1);
    await page.getByRole("button", { name: "Highlights and bookmarks" }).click();
    await expect(page.getByRole("complementary", { name: "Paper highlights" })).toContainText("Pages 3–4");
    await (await moreTool(page, "Undo highlight change")).click();
    await expect(sheet(3).getByTestId("paper-highlight")).toHaveCount(0);
    await expect(sheet(4).getByTestId("paper-highlight")).toHaveCount(0);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
