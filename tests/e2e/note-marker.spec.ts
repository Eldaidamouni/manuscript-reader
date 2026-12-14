import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("note markers stand in the outer margin and never cover a word or each other", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-marker-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    const api = `${url}/api/papers/${paper.id}`;
    // Passages inside a line: one in the left column, and two on one line of the right column. Fractions of page 4.
    for (const [index, rects] of [
      [{ left: 0.084, right: 0.3, top: 0.2, bottom: 0.212 }], [{ left: 0.52, right: 0.7, top: 0.13, bottom: 0.142 }], [{ left: 0.75, right: 0.85, top: 0.13, bottom: 0.142 }],
    ].entries()) {
      const saved = libraryHighlightSchema.parse(await (await page.request.post(`${api}/highlights`, { headers, data: { kind: "text", color: "green", quote: `Passage ${index}`, pageNumber: 4, rects } })).json());
      await page.request.post(`${api}/notes`, { headers, data: { noteType: "highlight", highlightId: saved.id, bodyMd: `Note ${index}` } });
    }
    await page.goto(`${url}/paper/${paper.id}?page=4`);
    const markers = page.getByRole("button", { name: "Open the note on this highlight" });
    await expect(markers).toHaveCount(3);
    const covered = () => page.evaluate(() => {
      const words: string[] = [];
      for (const marker of document.querySelectorAll(".note-marker")) {
        const box = marker.getBoundingClientRect();
        const layer = marker.closest(".textLayer, .page")!.closest(".page")!.querySelector(".textLayer")!;
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent?.trim() || node.parentElement?.closest(".note-marker")) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const word of range.getClientRects()) {
            if (Math.min(box.right, word.right) - Math.max(box.left, word.left) > 1 && Math.min(box.bottom, word.bottom) - Math.max(box.top, word.top) > 1) words.push(node.textContent);
          }
        }
      }
      return words;
    });
    await expect.poll(covered).toEqual([]);
    for (const zoom of ["0.75", "2", "page-width"]) {
      await page.getByRole("combobox", { name: "Zoom" }).selectOption(zoom);
      await page.waitForTimeout(600);
      await expect(markers).toHaveCount(3);
      await expect.poll(covered, `Zoom ${zoom}`).toEqual([]);
    }
    const boxOf = async (index: number) => {
      const box = await markers.nth(index).boundingBox();
      if (!box) throw new Error("The marker has no position.");
      return box;
    };
    const sheet = await page.locator('.page[data-page-number="4"]').boundingBox();
    const [first, second, third] = [await boxOf(0), await boxOf(1), await boxOf(2)];
    const share = (box: { x: number }) => (box.x - (sheet?.x ?? 0)) / (sheet?.width ?? 1);
    expect(share(first)).toBeLessThan(0.085);
    expect(share(second)).toBeGreaterThan(0.915);
    // Two notes at one height stand side by side.
    expect(third.x).toBeGreaterThanOrEqual(second.x + second.width);
    const mark = await page.getByTestId("paper-highlight").first().locator(".TextHighlight__part").boundingBox();
    expect(Math.abs(first.y - (mark?.y ?? 99))).toBeLessThan(12);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
