import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("search shows the sentence and page, opens there, and Find crosses line ends", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-search-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    await page.goto(url + "/library");
    await page.getByRole("searchbox", { name: "Search library" }).fill("competing risk");
    const matches = page.getByRole("list", { name: "Matches" });
    const first = matches.getByRole("link").first();
    await expect(first.locator("mark").first()).toHaveText(/competing/i);
    await expect(first.locator("small")).toHaveText(/^p\. \d+$/);
    const number = /\d+/.exec(await first.locator("small").innerText())?.[0] ?? "";
    await first.click();
    await expect(page).toHaveURL(new RegExp(`/paper/${paper.id}\\?page=${number}&words=competing\\+risk$`));
    const field = page.getByRole("textbox", { name: "Page number" });
    await expect(field).toHaveValue(number);
    const marked = () => page.evaluate(() => {
      const ranges = [...(CSS.highlights.get("reader-passage") ?? [])] as Range[];
      const view = document.querySelector(".PdfHighlighter")?.getBoundingClientRect();
      const box = ranges[0]?.getBoundingClientRect();
      return { text: ranges.map(String).join(" ").toLowerCase(), visible: !!view && !!box?.height && box.top >= view.top && box.bottom <= view.bottom };
    });
    await expect.poll(async () => (await marked()).visible).toBe(true);
    expect((await marked()).text).toContain("competing");

    // Quick search leads to a match too, also inside the paper that is open.
    await page.keyboard.press("ControlOrMeta+k");
    const dialog = page.getByRole("dialog", { name: "Search" });
    await dialog.getByRole("searchbox").fill("statistician");
    await expect(dialog.getByText("Nothing matches")).toBeVisible();
    await dialog.getByRole("searchbox").fill("proportional hazards");
    const row = dialog.getByRole("button", { name: paper.title });
    await expect(row.locator("mark").first()).toBeVisible();
    await row.click();
    await expect.poll(async () => (await marked()).text).toContain("proportional");
    await expect.poll(async () => (await marked()).visible).toBe(true);

    // "anti-hypertensive" is broken after its hyphen in some places.
    await page.getByRole("button", { name: "Find in PDF" }).click();
    await page.getByRole("searchbox", { name: "Find in PDF" }).fill("anti-hypertensive");
    await expect(page.locator(".reader-matches")).toContainText("7 matches");
    await expect.poll(() => page.evaluate(() => CSS.highlights.get("reader-find")?.size ?? 0)).toBeGreaterThan(0);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("each paper keeps its zoom and place", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-zoom-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    const long = await importPaperFixture(page.request, url, "300-pages.pdf");
    const zoom = page.getByRole("combobox", { name: "Zoom" });
    const field = page.getByRole("textbox", { name: "Page number" });
    await page.goto(`${url}/paper/${paper.id}`);
    await expect(page.locator('.page[data-page-number="1"] .textLayer')).toContainText("orthostatic");
    await zoom.selectOption("1.5");
    await field.fill("5");
    await field.press("Enter");
    await expect(field).toHaveValue("5");
    const width = () => page.locator('.page[data-page-number="5"]').evaluate((element) => element.clientWidth);
    await expect.poll(width).toBeGreaterThan(1100);
    const before = await width();
    await expect.poll(async () => (await (await page.request.get(`${url}/api/papers/${paper.id}`)).json() as { readingPosition: number }).readingPosition).toBeGreaterThanOrEqual(5);
    await page.goto(`${url}/paper/${long.id}`);
    await expect(zoom).toHaveValue("page-width");
    await page.goto(`${url}/paper/${paper.id}`);
    await expect(zoom).toHaveValue("1.5");
    await expect(field).toHaveValue("5");
    await expect.poll(width).toBe(before);
    await zoom.selectOption("page-width");
    await page.reload();
    await expect(zoom).toHaveValue("page-width");
    await expect(field).toHaveValue("5");
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
