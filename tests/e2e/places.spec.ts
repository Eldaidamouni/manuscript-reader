import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("preview and follow a link, go back, list figures and tables, and read beside a second view", async ({ page, context }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-places-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    await page.goto(`${url}/paper/${paper.id}`);
    const viewer = page.locator(".PdfHighlighter");
    const field = page.getByRole("textbox", { name: "Page number" });
    const back = page.getByRole("button", { name: "Back to where you were" });
    const top = () => viewer.evaluate((element) => element.scrollTop);
    const sheet = (number: number) => viewer.locator(`.page[data-page-number="${number}"]`);
    await expect(sheet(1).locator(".textLayer")).toContainText("orthostatic");
    await expect(back).toHaveCount(0);

    await field.fill("2");
    await field.press("Enter");
    await expect(back).toBeVisible();
    const mention = sheet(2).locator(".textLayer span").filter({ hasText: "Figure 1 illustrates" }).first();
    await expect(mention).toBeVisible();
    await mention.scrollIntoViewIfNeeded();
    // The link area stored in the PDF for "Figure 1", as fractions of the page.
    const spot = async () => {
      const box = await sheet(2).boundingBox();
      if (!box) throw new Error("Page 2 is not visible.");
      return { x: box.x + box.width * (365 / 595.276), y: box.y + box.height * (1 - 442 / 841.89) };
    };
    const point = async () => { const { x, y } = await spot(); await page.mouse.move(x - 60, y + 30); await page.mouse.move(x, y, { steps: 3 }); };
    const preview = page.getByRole("dialog", { name: "Link preview" });
    await expect(async () => { await point(); await expect(preview).toBeVisible({ timeout: 1000 }); }).toPass();
    await expect(preview).toContainText("Figure 1");
    await expect.poll(() => preview.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height) ?? { data: [] };
      let dark = 0;
      for (let index = 0; index < data.length; index += 4) if (data[index + 3] > 0 && data[index] < 120) dark += 1;
      return dark;
    })).toBeGreaterThan(200);
    // The pointer can travel into the preview without closing it.
    const box = await preview.boundingBox();
    if (!box) throw new Error("The preview has no position.");
    await page.mouse.move(box.x + box.width / 2, box.y + 40, { steps: 4 });
    await page.waitForTimeout(500);
    await expect(preview).toBeVisible();
    await page.mouse.move(5, 5);
    await expect(preview).toHaveCount(0);

    const before = await top();
    const target = await spot();
    await page.mouse.click(target.x, target.y);
    await expect(sheet(2).locator(".place-flash")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Go back" })).toBeVisible();
    await expect.poll(async () => Math.abs(await top() - before)).toBeGreaterThan(30);
    await back.click();
    await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(6);
    await back.click();
    await expect.poll(top).toBeLessThan(6);
    await expect(back).toHaveCount(0);

    // Text under a link can still be selected.
    await field.fill("2");
    await field.press("Enter");
    await mention.scrollIntoViewIfNeeded();
    const start = await spot();
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 120, start.y, { steps: 8 });
    await page.mouse.up();
    await expect(page.getByRole("toolbar", { name: "Selection actions" })).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString().length ?? 0)).toBeLessThan(60);
    await page.getByRole("button", { name: "Cancel selection" }).click();

    await page.getByRole("button", { name: "Figures and tables", exact: true }).click();
    const list = page.getByRole("complementary", { name: "Figures and tables" });
    await expect(list.getByRole("region", { name: "Figures" }).locator("strong")).toHaveText(["Figure 1", "Figure 2", "Figure 3", "Figure 4"]);
    await expect(list.getByRole("region", { name: "Tables" }).locator("strong")).toHaveText(["Table 1", "Table 2", "Table 3", "Table 4"]);
    // Panels are on the left, the place in the paper in the middle, and tools on the right.
    const edge = async (name: string) => (await page.getByRole("button", { name, exact: true }).boundingBox())?.x ?? 0;
    const order = ["Page thumbnails", "Contents", "Figures and tables", "Highlights and bookmarks", "Previous page", "Zoom in", "Find in PDF", "Highlighter mode", "Second view of this paper"];
    const edges = [];
    for (const name of order) edges.push(await edge(name));
    expect(edges).toEqual([...edges].sort((left, right) => left - right));
    await list.getByRole("button", { name: /^Table 2/ }).click();
    await expect(field).toHaveValue("6");
    await list.getByRole("button", { name: "Open Table 4 in second view" }).click();
    const second = page.getByRole("region", { name: "Second view" });
    const choice = second.getByRole("combobox", { name: "Show in second view" });
    await expect(choice.locator("option").first()).toHaveText("Page 7 of 11");
    await expect(field).toHaveValue("6");
    const drawn = (number: number) => second.locator(`[data-page="${number}"] canvas`).evaluate((canvas: HTMLCanvasElement) => canvas.width);
    await expect.poll(() => drawn(7)).toBeGreaterThan(300);
    expect(await drawn(1)).toBe(0);
    await choice.selectOption("Figure 1");
    await expect(choice.locator("option").first()).toHaveText("Page 2 of 11");
    // Pages that are out of sight give their memory back.
    await expect.poll(() => drawn(7)).toBe(0);
    await second.getByRole("button", { name: "Zoom in second view" }).click();
    const height = async () => (await second.boundingBox())?.height ?? 0;
    const tall = await height();
    const handle = page.getByRole("separator", { name: "Resize second view" });
    await handle.focus();
    await page.keyboard.press("ArrowDown");
    await expect.poll(height).toBeLessThan(tall - 10);
    await second.getByRole("button", { name: "Move to the side" }).click();
    const [left, right] = [await viewer.boundingBox(), await second.boundingBox()];
    expect(right?.x ?? 0).toBeGreaterThanOrEqual((left?.x ?? 0) + (left?.width ?? 0));
    await second.getByRole("button", { name: "Close second view" }).click();
    await expect(second).toHaveCount(0);

    // A web link opens outside Reader.
    await context.route("https://doi.org/**", (route) => route.fulfill({ body: "outside" }));
    await field.fill("1");
    await field.press("Enter");
    const opened = context.waitForEvent("page");
    await expect.poll(top).toBeLessThan(6);
    // The DOI in the page header, again as fractions of the page.
    const first = await sheet(1).boundingBox();
    if (!first) throw new Error("Page 1 is not visible.");
    const [x, y] = [first.x + first.width * 0.8, first.y + first.height * 0.0675];
    await page.mouse.move(x - 5, y);
    await page.mouse.move(x, y, { steps: 2 });
    await expect(preview).toContainText("https://doi.org/10.3389/fcvm.2024.1342379");
    await page.mouse.click(x, y);
    expect((await opened).url()).toContain("doi.org");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
