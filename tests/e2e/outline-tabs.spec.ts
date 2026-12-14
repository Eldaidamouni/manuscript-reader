import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("the outline shows the paper's parts beside the page and leads to them", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-outline-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    await page.setViewportSize({ width: 1360, height: 800 });
    await page.goto(`${url}/paper/${paper.id}`);
    const outline = page.getByRole("navigation", { name: "Outline" });
    const marks = outline.getByRole("button", { name: "Outline of this paper" });
    await expect(marks).toBeVisible();
    const first = page.locator('.page[data-page-number="1"]');
    const [strip, sheet] = [await marks.boundingBox(), await first.boundingBox()];
    // The marks stand beside the page, never on it.
    expect((strip?.x ?? 0) + (strip?.width ?? 0)).toBeLessThanOrEqual(sheet?.x ?? 0);

    const center = { x: (strip?.x ?? 0) + 8, y: (strip?.y ?? 0) + (strip?.height ?? 0) / 2 };
    await page.mouse.move(center.x, center.y);
    await expect(marks).toHaveAttribute("aria-expanded", "true");
    const methods = outline.getByRole("button", { name: /^Methods/ });
    await expect(methods).toBeVisible();
    await expect(outline.getByRole("button", { name: /^(?:Funding|Ethics|Author contributions)/ })).toHaveCount(0);
    await expect(outline.getByRole("region", { name: "Tables" }).getByRole("button")).toHaveCount(4);
    // It covers the page without changing its size.
    expect((await first.boundingBox())?.width).toBe(sheet?.width);
    await page.mouse.move(900, 500);
    await expect(methods).toHaveCount(0);

    await marks.click();
    const table = outline.getByRole("button", { name: /^Table 2/ });
    await table.click();
    await expect(table).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Page number" })).toHaveValue("6");
    await page.mouse.move(900, 500);
    await page.getByRole("button", { name: "Back to where you were" }).click();
    await expect(page.getByRole("textbox", { name: "Page number" })).toHaveValue("1");

    await marks.click();
    await outline.getByRole("button", { name: /^Discussion/ }).click();
    await page.mouse.move(900, 500);
    await marks.focus();
    await page.keyboard.press("Enter");
    await expect(outline.getByRole("button", { name: /^Discussion/ })).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("Escape");
    await expect(outline.getByRole("button")).toHaveCount(1);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("several papers stay open in tabs that keep their place and return later", async ({ page, context }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-tabs-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    const long = await importPaperFixture(page.request, url, "300-pages.pdf");
    const third = paperSchema.parse(await (await page.request.post(`${url}/api/references`, { headers, data: {
      title: "A cohort without its PDF", authors: ["Wu, Lin"], journal: null, year: 2026, doi: null, pmid: null, pmcid: null, abstract: null,
    } })).json());
    const tabs = page.getByRole("navigation", { name: "Open papers" });
    const field = page.getByRole("textbox", { name: "Page number" });
    const library = page.getByRole("link", { name: "Back to Library" });

    await page.goto(url + "/library");
    await page.getByRole("link", { name: paper.title }).click();
    await expect(page.locator('.page[data-page-number="1"] .textLayer')).toContainText("orthostatic");
    await expect(tabs.getByRole("link")).toHaveCount(1);
    await field.fill("5");
    await field.press("Enter");
    await expect(field).toHaveValue("5");
    await page.getByRole("tab", { name: "Summary", exact: true }).click();
    await library.click();
    await page.getByRole("link", { name: long.title }).click();
    await expect(tabs.getByRole("link")).toHaveCount(2);
    await library.click();
    await page.getByRole("link", { name: third.title }).click();
    await expect(tabs.getByRole("link")).toHaveCount(3);
    await expect(tabs.getByRole("link", { name: "Wu 2026" })).toHaveAttribute("aria-current", "page");

    // A tab returns to the same page and side panel.
    await tabs.getByRole("link", { name: "Hu et al. 2024" }).click();
    await expect(field).toHaveValue("5");
    await expect(page.getByRole("tab", { name: "Summary", exact: true })).toHaveAttribute("aria-selected", "true");
    // Opening a paper that has a tab goes to it, and stepping through the list stays in one tab.
    await library.click();
    await page.getByRole("link", { name: third.title }).click();
    await expect(tabs.getByRole("link")).toHaveCount(3);

    // A new window starts with the same tabs.
    const other = await context.newPage();
    await other.goto(`${url}/paper/${paper.id}`);
    await expect(other.getByRole("navigation", { name: "Open papers" }).getByRole("link")).toHaveCount(3);
    await other.close();

    await tabs.getByRole("button", { name: "Close Wu 2026" }).click();
    await expect(tabs.getByRole("link")).toHaveCount(2);
    await expect(page).toHaveURL(`${url}/paper/${long.id}`);
    await tabs.getByRole("button", { name: "Close Hu et al. 2024" }).click();
    await expect(tabs.getByRole("link")).toHaveCount(1);
    await expect(page).toHaveURL(`${url}/paper/${long.id}`);

    // The + button finds a paper and opens it beside the others. The one on screen is not offered.
    await tabs.getByRole("button", { name: "Open another paper" }).click();
    const picker = page.getByRole("dialog", { name: "Open another paper" });
    await expect(picker.getByRole("button", { name: paper.title })).toBeVisible();
    await expect(picker.getByRole("button", { name: long.title })).toHaveCount(0);
    await picker.getByRole("searchbox", { name: "Search papers" }).fill("orthostatic");
    await expect(picker.getByRole("button", { name: third.title })).toHaveCount(0);
    await expect(picker.getByRole("button", { name: paper.title })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${url}/paper/${paper.id}`);
    await expect(tabs.getByRole("link")).toHaveCount(2);
    await tabs.getByRole("button", { name: "Open another paper" }).click();
    await expect(picker.getByRole("button", { name: long.title })).toContainText("Already open");
    await picker.getByRole("button", { name: "Add a new paper" }).click();
    await expect(page.getByRole("dialog", { name: "Add paper" })).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
