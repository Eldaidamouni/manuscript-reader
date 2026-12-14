import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { literatureSearchSchema } from "../../src/shared/literature";
import { startReader } from "./local-server";

test("past searches with long titles show their dates and stay inside the menu", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-past-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { PUBMED_PROVIDER: "fake", LITERATURE_PROVIDER: "fake", LLM_PROVIDER: "fake" });
    const { url } = reader;
    const long = "An example of a question that is far too long for one line in a menu, so that the list has to shorten it and still show when it was asked and what it found";
    const saved = (id: string, question: string) => literatureSearchSchema.parse({
      id, source: "pubmed", query: question, question, context: null, summary: null, results: [], matched: 0, considered: 0, createdAt: "2026-12-13T12:00:00.000Z",
    });
    await page.route("**/api/literature/searches*", (route) => route.fulfill({ json: [
      saved("01J00000000000000000000001", "troponin"), saved("01J00000000000000000000002", long), saved("01J00000000000000000000003", long),
    ] }));
    for (const width of [1440, 700]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${url}/literature?search=01J00000000000000000000001`);
      await page.getByText("Past searches").click();
      const list = page.getByRole("list", { name: "Past searches" });
      await expect(list.getByRole("button")).toHaveCount(2);
      await expect(list.getByText(/2026, 0 articles/).first()).toBeInViewport({ ratio: 1 });
      const menu = page.locator(".literature .menu > nav");
      expect(await menu.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      const box = await menu.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
      await page.keyboard.press("Escape");
      await expect(list).toBeHidden();
    }
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
