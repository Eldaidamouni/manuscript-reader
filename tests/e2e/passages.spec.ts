import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { libraryHighlightSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

/** The words marked by a page reference, and whether the first of them is inside the viewer. */
const marked = (page: Page) => page.evaluate(() => {
  const ranges = [...(CSS.highlights.get("reader-passage") ?? [])] as Range[];
  const view = document.querySelector(".PdfHighlighter")?.getBoundingClientRect();
  const box = ranges[0]?.getBoundingClientRect();
  return { text: ranges.map(String).join("|"), visible: !!view && !!box && box.top >= view.top && box.bottom <= view.bottom };
});

test("a page reference shows the passage, and Back returns to the same place", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-passages-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    const asked = await page.request.post(`${url}/api/papers/${paper.id}/ask`, { data: { question: "What was the hazard ratio?", scope: "paper" } });
    expect(asked.ok()).toBe(true);
    // The stand-in for Claude only quotes the title, so its saved answer is reworded here.
    const answer = "Mortality was higher with the condition (HR 1.37, 95% CI 1.14–1.66) [p.5]. The design was sound [p.2].";
    await page.route(`**/api/papers/${paper.id}/ask`, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const answers = await response.json() as object[];
      return route.fulfill({ response, json: answers.map((item) => ({ ...item, state: "complete", text: answer, issues: [] })) });
    });
    const highlight = libraryHighlightSchema.parse(await (await page.request.post(`${url}/api/papers/${paper.id}` + "/highlights", {
      data: { kind: "text", pageNumber: 5, color: "yellow", quote: "all-cause mortality", rects: [{ left: 0.1, top: 0.6, right: 0.4, bottom: 0.62 }] },
    })).json());
    await page.request.post(`${url}/api/papers/${paper.id}/notes`, { data: { noteType: "highlight", highlightId: highlight.id, bodyMd: "Check this." } });
    await page.goto(`${url}/paper/${paper.id}`);
    const viewer = page.locator(".PdfHighlighter");
    const field = page.getByRole("textbox", { name: "Page number" });
    const back = page.getByRole("button", { name: "Back to where you were" });
    const top = () => viewer.evaluate((element) => element.scrollTop);
    await expect(viewer.locator('.page[data-page-number="1"] .textLayer')).toContainText("orthostatic");
    await viewer.evaluate((element) => { element.scrollTop = 300; });
    const start = await top();

    // A note's page link opens its highlight.
    await page.getByRole("button", { name: "Page 5", exact: true }).click();
    await expect(field).toHaveValue("5");
    await back.click();
    await expect.poll(async () => Math.abs(await top() - start)).toBeLessThan(5);

    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    const chat = page.getByRole("region", { name: "Ask AI", exact: true });
    await chat.getByRole("button", { name: "Page 5", exact: true }).click();
    await expect(field).toHaveValue("5");
    await expect.poll(() => marked(page)).toEqual({ text: "1.37|1.14|1.66", visible: true });
    await expect(page.getByText("Numbers from the answer, page 5")).toBeVisible();
    await expect(back).toBeVisible();
    await back.click();
    await expect.poll(async () => Math.abs(await top() - start)).toBeLessThan(5);
    expect((await marked(page)).text).toBe("");

    // Without a quotation or numbers, the page opens and Reader says so.
    await chat.getByRole("button", { name: "Page 2", exact: true }).click();
    await expect(page.getByText("Page 2. Reader could not point to an exact passage.")).toBeVisible();
    await back.click();
    await expect.poll(async () => Math.abs(await top() - start)).toBeLessThan(5);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an evidence quotation opens marked, with the reading place behind Back", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-passages-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    const saved = await page.request.put(`${url}/api/papers/${paper.id}/position`, { data: { position: 3.4 } });
    expect(saved.ok()).toBe(true);
    const headers = { Origin: url };
    const project = await (await page.request.post(url + "/api/projects", { headers, data: { name: "Quotes", targetJournal: null, cslStyle: "ama" } })).json() as { id: string };
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id] } });
    await page.goto(`${url}/projects/${project.id}`);
    await page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: "Evidence table" }).click();
    await page.getByRole("button", { name: "Fill blank cells" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Read 1 paper" }).click();
    await expect(page.getByText("Finished reading 1 paper.")).toBeVisible();
    await page.getByRole("table").getByRole("button", { name: /^Design, / }).click();
    await dialog.getByRole("button", { name: "Page 1", exact: true }).click();
    await expect(page).toHaveURL(/page=1&evidence=studyDesign\.0$/);
    await expect.poll(async () => (await marked(page)).visible).toBe(true);
    expect((await marked(page)).text.replace(/\s+/g, "").toLowerCase()).toContain("retrospectivecohortstudy");
    await page.getByRole("button", { name: "Back to where you were" }).click();
    await expect(page.getByRole("textbox", { name: "Page number" })).toHaveValue("3");
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
