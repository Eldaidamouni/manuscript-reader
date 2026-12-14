import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, paperSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture, moreTool, selectFixtureTitle } from "./paper-fixtures";

test("mark text in every style, zoom, copy with citation, bookmark pages, and read in full screen", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-toolbar-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    // Browsers differ in how tests may read the clipboard, so record what Reader writes to it.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => { document.documentElement.dataset.copied = text; return Promise.resolve(); } } });
    });
    const paper = await importPaperFixture(page.request, url);
    const api = `${url}/api/papers/${paper.id}`;
    const marks = async () => libraryHighlightSchema.array().parse(await (await page.request.get(api + "/highlights")).json())
      .map((item) => [item.color, item.kind === "text" ? item.style : "area"]);
    await page.goto(`${url}/paper/${paper.id}`);
    const menu = page.getByRole("toolbar", { name: "Selection actions" });
    const undo = { click: async () => (await moreTool(page, "Undo highlight change")).click() };

    await selectFixtureTitle(page);
    await menu.getByRole("button", { name: "Underline" }).click();
    await expect.poll(marks).toEqual([["yellow", "underline"]]);
    const mark = page.getByTestId("paper-highlight").locator(".TextHighlight__part").first();
    await expect(mark).toHaveCSS("box-shadow", /inset/);
    await mark.click({ force: true });
    const actions = page.getByRole("toolbar", { name: "Highlight actions" });
    await expect(actions.getByRole("button", { name: "Change to underline" })).toHaveAttribute("aria-pressed", "true");
    await actions.getByRole("button", { name: "Change to strikethrough" }).click();
    await expect.poll(marks).toEqual([["yellow", "strikethrough"]]);
    await undo.click();
    await expect.poll(marks).toEqual([["yellow", "underline"]]);
    await undo.click();
    await expect.poll(marks).toEqual([]);

    // Highlighter mode marks at once, without the menu, until it is switched off.
    const mode = page.getByRole("button", { name: "Highlighter mode" });
    await expect(mode).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByLabel("Highlighter color and style")).toBeHidden();
    await mode.click();
    await page.getByLabel("Highlighter color and style").click();
    await page.getByRole("button", { name: "Use green" }).click();
    await page.keyboard.press("Escape");
    await expect(mode).toHaveAttribute("aria-pressed", "true");
    await selectFixtureTitle(page);
    await expect.poll(marks).toEqual([["green", "highlight"]]);
    await expect(menu).toHaveCount(0);
    await undo.click();
    await expect.poll(marks).toEqual([]);
    // A passage that could not be saved stays available in the menu.
    await page.route("**/highlights", (route) => route.request().method() === "POST" ? route.abort() : route.continue());
    await selectFixtureTitle(page);
    await expect(menu).toBeVisible();
    await page.unroute("**/highlights");
    await menu.getByRole("button", { name: "Cancel selection" }).click();
    await page.reload();
    await expect(mode).toHaveAttribute("aria-pressed", "false");

    await selectFixtureTitle(page);
    await menu.getByRole("button", { name: "Copy with citation" }).click();
    await expect(page.getByText("Copied with citation")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-copied", "“on long-term prognosis of elderly” (Hu et al. 2024, p. 1)");

    const first = page.locator('.page[data-page-number="1"]');
    const size = async () => { const box = await first.boundingBox(); return { width: box?.width ?? 0, height: box?.height ?? 0 }; };
    const zoom = page.getByRole("combobox", { name: "Zoom" });
    await zoom.selectOption("page-fit");
    const frame = await page.locator(".PdfHighlighter").evaluate((element) => element.clientHeight);
    await expect.poll(async () => Math.abs((await size()).height - frame)).toBeLessThan(3);
    await zoom.selectOption("1");
    await expect.poll(async () => Math.round((await size()).width)).toBeLessThan(900);
    const { width } = await size();
    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect(zoom).toHaveValue("1.25");
    await expect.poll(async () => (await size()).width / width).toBeCloseTo(1.25, 1);
    await page.getByRole("button", { name: "Zoom out" }).click();
    await page.getByRole("button", { name: "Zoom out" }).click();
    await expect(zoom).toHaveValue("0.75");
    await zoom.selectOption("page-width");

    const field = page.getByRole("textbox", { name: "Page number" });
    await field.fill("5");
    await field.press("Enter");
    await (await moreTool(page, "Bookmark this page")).click();
    await expect(await moreTool(page, "Remove bookmark from this page")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Highlights and bookmarks" }).click();
    const bookmarks = page.getByRole("region", { name: "Bookmarks" });
    const name = bookmarks.getByRole("textbox", { name: "Name of the bookmark on page 5" });
    await name.fill("Table 2");
    await name.press("Enter");
    await expect.poll(async () => paperSchema.parse(await (await page.request.get(api)).json()).bookmarks).toEqual([{ pageNumber: 5, label: "Table 2" }]);
    await field.fill("1");
    await field.press("Enter");
    await expect(await moreTool(page, "Bookmark this page")).toBeVisible();
    await page.keyboard.press("Escape");
    await bookmarks.getByRole("button", { name: "Page 5", exact: true }).click();
    await expect(await moreTool(page, "Remove bookmark from this page")).toBeVisible();
    await page.keyboard.press("Escape");
    await bookmarks.getByRole("button", { name: "Remove bookmark from page 5" }).click();
    await expect(bookmarks).toHaveCount(0);
    await page.getByRole("button", { name: "Highlights and bookmarks" }).click();

    await (await moreTool(page, "Full screen")).click();
    await expect(page.getByRole("complementary", { name: "Reader" })).toBeHidden();
    await expect(page.getByRole("tab", { name: "Notes" })).toBeHidden();
    await expect(page.getByText("Press Esc to leave.")).toBeVisible();
    await page.mouse.move(700, 500);
    await expect(zoom).not.toBeInViewport();
    await page.mouse.move(700, 2);
    await expect(zoom).toBeInViewport();
    await page.getByRole("button", { name: "Leave full screen" }).click();
    await expect(page.getByRole("complementary", { name: "Reader" })).toBeVisible();
    await expect(page.getByText("Press Esc to leave.")).toHaveCount(0);
    // Every tool stays reachable in a narrow window.
    for (const width of [1100, 900, 760]) {
      await page.setViewportSize({ width, height: 800 });
      for (const tool of ["Page thumbnails", "Zoom in", "Find in PDF", "Highlighter mode"]) {
        await expect(page.getByRole("button", { name: tool })).toBeInViewport({ ratio: 0.99 });
      }
      for (const tool of ["Undo highlight change", "Bookmark this page", "Dim pages", "Full screen", "Open PDF to print"]) {
        await expect(await moreTool(page, tool)).toBeInViewport({ ratio: 0.99 });
      }
      await page.keyboard.press("Escape");
      if (await mode.getAttribute("aria-pressed") === "false") await mode.click();
      await page.getByLabel("Highlighter color and style").click();
      await expect(page.getByRole("button", { name: "Strikethrough" })).toBeInViewport({ ratio: 0.99 });
      await page.keyboard.press("Escape");
    }
    await mode.click();
    await page.setViewportSize({ width: 1440, height: 1000 });
    // Writing a note needs the side panel, so it leaves full screen.
    await (await moreTool(page, "Full screen")).click();
    await page.mouse.move(700, 500);
    await field.evaluate((element) => (element as HTMLInputElement).blur());
    await page.locator(".PdfHighlighter").evaluate((element) => { element.scrollTop = 0; });
    await selectFixtureTitle(page);
    await menu.getByRole("button", { name: "Note", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Note text" })).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Reader" })).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
