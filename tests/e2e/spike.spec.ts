import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as base } from "@playwright/test";
import type { Locator } from "@playwright/test";
import { highlightSchema } from "../../src/shared/spike.ts";
import { startReader } from "./local-server";

const titleLine = "on long-term prognosis of elderly";

// Each run gets its own library, because a saved highlight would cover the text that the next run selects.
const test = base.extend<{ readerUrl: string }>({
  readerUrl: async ({ context }, use) => {
    const directory = await mkdtemp(join(tmpdir(), "reader-geometry-"));
    const reader = await startReader(directory);
    await context.route("**/*", (route) => new URL(route.request().url()).origin === reader.url ? route.continue() : route.abort());
    try {
      await use(reader.url);
    } finally {
      await context.close();
      await reader.stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test("the empty library explains how to start, and the geometry check still opens", async ({ page, readerUrl }) => {
  await page.goto(readerUrl);
  await expect(page.getByRole("heading", { name: "Your library is empty" })).toBeVisible();
  await expect(page.getByRole("link", { name: /spike/i })).toHaveCount(0);
  await page.goto(readerUrl + "/spike");
  await expect(page.locator('.page[data-page-number="1"] canvas')).toBeVisible();
});

test("a real text highlight survives reload at 75%, 100%, and 150%", async ({ page, readerUrl }) => {
  await page.goto(readerUrl + "/spike");
  const firstPage = page.locator('.page[data-page-number="1"]');
  const title = firstPage.locator(".textLayer").getByText(titleLine, { exact: true });
  const zoom = page.getByRole("combobox", { name: "Zoom" });
  await expect(title).toBeVisible();
  await expect(zoom).toHaveValue("1");
  await title.scrollIntoViewIfNeeded();
  const originalPageWidth = await pageWidth(firstPage);
  const initial = await textRect(title, titleLine);
  const y = initial.top + initial.height / 2;
  await page.mouse.move(initial.left + 0.5, y);
  await page.mouse.down();
  await page.mouse.move(initial.right - 0.5, y, { steps: 16 });
  await page.mouse.up();

  const save = page.getByRole("button", { name: "Save highlight" });
  await expect(save).toBeEnabled();
  const savedResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/spike/highlights"
      && response.request().method() === "POST");
  await save.click();
  const response = await savedResponse;
  expect(response.status()).toBe(201);
  const saved = highlightSchema.parse(await response.json());
  expect(saved.quote).toBe(titleLine);
  expect(saved.pageNumber).toBe(1);
  expect(saved.rects).toHaveLength(1);

  const overlay = page.getByTestId("saved-highlight").locator(".TextHighlight__part");
  for (const scale of [0.75, 1, 1.5]) {
    await test.step(`verify the saved text and geometry at ${scale * 100}% after reload`, async () => {
      await zoom.selectOption(String(scale));
      await expectPageAtZoom(firstPage, originalPageWidth, scale);
      await page.reload();
      await expect(zoom).toHaveValue(String(scale));
      await expect(overlay).toBeVisible();
      await expectPageAtZoom(firstPage, originalPageWidth, scale);
      await expect.poll(async () => {
        const expected = await textRect(title, titleLine);
        const actual = await overlay.evaluate((element) => element.getBoundingClientRect().toJSON());
        return Math.max(
          Math.abs(expected.left - actual.left),
          Math.abs(expected.top - actual.top),
          Math.abs(expected.right - actual.right),
          Math.abs(expected.bottom - actual.bottom),
        );
      }).toBeLessThanOrEqual(3);
    });
  }
});

async function expectPageAtZoom(page: Locator, baselineWidth: number, scale: number) {
  await expect.poll(async () => {
    const actual = await pageWidth(page);
    return Math.abs(actual - baselineWidth * scale);
  }).toBeLessThanOrEqual(2);
}

function pageWidth(page: Locator): Promise<number> {
  return page.evaluate((element) => element.getBoundingClientRect().width);
}

function textRect(title: Locator, expected: string): Promise<DOMRect> {
  return title.evaluate((element, target) => {
    const text = element.firstChild;
    if (!text || text.nodeType !== Node.TEXT_NODE || text.textContent !== target) {
      throw new Error("The PDF text layer is missing the expected title line");
    }
    const range = document.createRange();
    range.selectNodeContents(text);
    return range.getBoundingClientRect().toJSON();
  }, expected);
}
