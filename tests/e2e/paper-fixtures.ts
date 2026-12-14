import { readFile } from "node:fs/promises";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import type { AiPolicy } from "../../src/shared/library";

export async function importPaperFixture(
  request: APIRequestContext,
  origin: string,
  name = "cardiology.pdf",
  aiPolicy: AiPolicy = "local_only",
) {
  const buffer = await readFile(new URL("../fixtures/" + name, import.meta.url));
  const response = await request.post(origin + "/api/papers/import", {
    multipart: { file: { name, mimeType: "application/pdf", buffer }, aiPolicy },
  });
  if (response.status() !== 201) throw new Error(`Could not import fixture: HTTP ${response.status()}`);
  return paperSchema.parse(await response.json());
}

export async function selectFixtureTitle(page: Page) {
  const title = page.getByRole("region", { name: "Paper PDF" })
    .locator('.page[data-page-number="1"] .textLayer')
    .getByText("on long-term prognosis of elderly", { exact: true });
  await expect(title).toBeVisible();
  await title.scrollIntoViewIfNeeded();
  const area = await title.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().toJSON() as DOMRect;
  });
  const y = area.top + area.height / 2;
  await page.mouse.move(area.left + 0.5, y);
  await page.mouse.down();
  await page.mouse.move(area.right - 0.5, y, { steps: 16 });
  await page.mouse.up();
}

/** A tool in the toolbar's More menu. It opens the menu first. */
export async function moreTool(page: Page, name: string) {
  const menu = page.locator(".reader-toolbar details.menu");
  if (!await menu.evaluate((element: HTMLDetailsElement) => element.open)) await page.getByLabel("More tools").first().click();
  return menu.getByText(name);
}
