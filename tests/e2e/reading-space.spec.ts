import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("Find, previews, the second view, and Save stay usable when space is short", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-space-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${url}/paper/${paper.id}`);
    const viewer = page.locator(".PdfHighlighter");
    await expect(viewer.locator('.page[data-page-number="1"] .textLayer')).toContainText("orthostatic");
    const find = page.getByRole("searchbox", { name: "Find in PDF" });
    const last = page.getByLabel("More tools").first();
    const toolbar = page.locator(".reader-toolbar");
    const box = async (target: typeof find) => {
      const found = await target.boundingBox();
      if (!found) throw new Error("The element has no position.");
      return found;
    };
    // The empty field closes when it loses focus, so keep a word in it. The result list must not squeeze the toolbar.
    await page.getByRole("button", { name: "Find in PDF" }).click();
    await find.fill("mortality");
    for (const width of [1440, 1340, 1280, 1220, 1100, 900]) {
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(async () => (await box(find)).width, `Find at ${width}`).toBeGreaterThanOrEqual(110);
      const [bar, end] = [await box(toolbar), await box(last)];
      expect(end.x + end.width, `Toolbar at ${width}`).toBeLessThanOrEqual(bar.x + bar.width);
      // One row where it fits. At 1100 px with Find open it fitted only by the zoom covering the Find field (M85); now it wraps.
      if (width >= 1220) expect(bar.height, `Rows at ${width}`).toBeLessThan(60);
    }

    await find.fill("");
    await find.press("Escape");
    await expect(page.getByRole("button", { name: "Find in PDF" })).toBeVisible();

    // Save is in view without scrolling.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Paper details" }).click();
    const dialog = await box(page.getByRole("dialog", { name: "Paper details" }) as typeof find);
    const save = await box(page.getByRole("button", { name: "Save details" }) as typeof find);
    expect(save.y + save.height).toBeLessThanOrEqual(dialog.y + dialog.height);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    await page.setViewportSize({ width: 1440, height: 900 });
    const field = page.getByRole("textbox", { name: "Page number" });
    const preview = page.getByRole("dialog", { name: "Link preview" });
    let pointer = { x: 0, y: 0 };
    const pointAt = async (pageNumber: number, text: string) => {
      await field.fill(String(pageNumber));
      await field.press("Enter");
      const sheet = viewer.locator(`.page[data-page-number="${pageNumber}"]`);
      await expect(sheet.locator(".textLayer span").first()).toBeVisible();
      await expect(async () => {
        const spot = await sheet.locator(".textLayer").evaluate((layer, wanted) => {
          const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
            const at = node.data.indexOf(wanted);
            if (at < 0) continue;
            node.parentElement?.scrollIntoView({ block: "center" });
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + wanted.length);
            const { x, y, width, height } = range.getBoundingClientRect();
            return { x: x + width / 2, y: y + height / 2 };
          }
          return null;
        }, text);
        if (!spot) throw new Error(`“${text}” is not on page ${pageNumber}.`);
        pointer = spot;
        await page.mouse.move(spot.x - 40, spot.y + 40);
        await page.mouse.move(spot.x, spot.y, { steps: 3 });
        await expect(preview).toBeVisible({ timeout: 1000 });
      }).toPass();
    };
    await pointAt(4, "Table 1");
    await expect(preview.locator("footer span")).toHaveText("Table 1");
    await expect.poll(async () => (await preview.boundingBox())?.width ?? 0).toBeGreaterThan(700);
    const picture = preview.locator(".link-picture");
    await expect.poll(() => picture.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(50);
    // The preview stands beside the link, not over it.
    await expect.poll(async () => {
      const shown = await preview.boundingBox();
      return !!shown && (shown.y >= pointer.y || shown.y + shown.height <= pointer.y);
    }).toBe(true);
    await preview.getByRole("button", { name: "Second view" }).click();

    // The whole table fits below, and still fits at the side.
    const second = page.getByRole("region", { name: "Second view" });
    const pages = second.locator(".second-pages");
    const share = () => pages.evaluate((element) => (element.querySelector<HTMLElement>('[data-page="4"]')?.offsetWidth ?? 0) / element.clientWidth);
    const past = () => pages.evaluate((element) => {
      const sheet = element.querySelector<HTMLElement>('[data-page="4"]');
      return sheet ? (element.scrollTop - sheet.offsetTop) / sheet.offsetHeight : -1;
    });
    await expect.poll(past).toBeGreaterThan(0.2);
    const [before, place] = [await share(), await past()];
    await second.getByRole("button", { name: "Move to the side" }).click();
    await expect.poll(async () => Math.abs(await share() - before)).toBeLessThan(0.05);
    await expect.poll(async () => Math.abs(await past() - place)).toBeLessThan(0.03);
    await second.getByRole("button", { name: "Close second view" }).click();

    await pointAt(2, "(3)");
    await expect(preview.locator("footer span")).toHaveText("Reference 3");
    // Three printed lines, not a strip with the references around them.
    await expect.poll(async () => (await preview.locator(".region-canvas").boundingBox())?.height ?? 999).toBeLessThan(110);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
