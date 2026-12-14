import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { libraryHighlightSchema, paperSchema } from "../../src/shared/library";
import { projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture, moreTool, selectFixtureTitle } from "./paper-fixtures";

const pdf = async (name: string) => ({
  name, mimeType: "application/pdf", buffer: await readFile(new URL("../fixtures/" + name, import.meta.url)),
});

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-everyday-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

const papers = async (page: Page, url: string) => paperSchema.array().parse(await (await page.request.get(url + "/api/papers")).json());

test("select several papers, delete them together, and undo", async ({ page }) => {
  await withReader(async (url) => {
    for (const title of ["Alpha cohort", "Beta cohort", "Gamma trial"]) await page.request.post(url + "/api/references", {
      headers: { Origin: url }, data: { title, authors: [], journal: null, year: 2020, doi: null, pmid: null, pmcid: null, abstract: null },
    });
    const titles = async () => (await papers(page, url)).map(({ title }) => title).sort();
    await page.goto(url + "/library");
    await page.getByRole("button", { name: "Select", exact: true }).click();
    const bar = page.getByRole("toolbar", { name: "Selected papers" });
    await expect(bar.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
    // Clicking anywhere on the row selects it and does not open the paper.
    await page.getByRole("listitem").filter({ hasText: "Gamma trial" }).getByText("2020").click({ force: true });
    await expect(page.getByRole("checkbox", { name: "Gamma trial" })).toBeChecked();
    await expect(page).toHaveURL(url + "/library");
    // A selected paper that the filter hides is not counted or deleted.
    await page.getByRole("searchbox", { name: "Search library" }).fill("cohort");
    await expect(page.getByRole("checkbox")).toHaveCount(2);
    await expect(bar).toContainText("Click the papers you want");
    await bar.getByRole("button", { name: "Select all 2" }).click();
    await bar.getByRole("button", { name: "Delete 2 papers" }).click();
    await expect(page.getByText("2 papers deleted")).toBeVisible();
    expect(await titles()).toEqual(["Gamma trial"]);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(titles).toEqual(["Alpha cohort", "Beta cohort", "Gamma trial"]);
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Alpha cohort" })).toBeVisible();
  });
});

test("import several files, delete a paper, undo, restore it, and delete it permanently", async ({ page }) => {
  await withReader(async (url) => {
    await page.goto(url + "/library");
    await page.getByRole("button", { name: "Add paper", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("PDF or Word file").setInputFiles([
      await pdf("cardiology.pdf"), await pdf("scanned.pdf"),
      { name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a pdf") },
      { name: "data.csv", mimeType: "text/csv", buffer: Buffer.from("a,b") },
    ]);
    await expect(dialog.getByText("1 file was skipped. Reader imports PDF and Word files.")).toBeVisible();
    await dialog.getByRole("button", { name: "Import 3 papers" }).click();
    await expect(dialog.getByRole("heading", { name: "2 of 3 papers added" })).toBeVisible();
    await expect(dialog.getByRole("listitem").filter({ hasText: "broken.pdf" })).toContainText("Choose a PDF or Word (.docx) file.");
    await dialog.getByRole("button", { name: "Done" }).click();
    const saved = await papers(page, url);
    expect(saved).toHaveLength(2);

    const paper = saved.find(({ doi }) => doi);
    if (!paper) throw new Error("The fixture paper is missing.");
    // The offline Crossref fixture supplies the journal, which the PDF import leaves blank.
    expect(paper.journal).toBe("Frontiers in Cardiovascular Medicine");

    await page.goto(`${url}/paper/${paper.id}`);
    const remove = async () => {
      await page.getByRole("button", { name: "Paper details", exact: true }).click();
      await page.getByRole("button", { name: "Delete paper" }).click();
    };
    await remove();
    await expect(page).toHaveURL(url + "/library");
    await expect(page.getByText("Paper deleted")).toBeVisible();
    await expect.poll(async () => (await papers(page, url)).length).toBe(1);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => (await papers(page, url)).length).toBe(2);

    await page.goto(`${url}/paper/${paper.id}`);
    await remove();
    await expect(page.getByText("Paper deleted")).toBeVisible();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    const trash = page.getByRole("region", { name: "Recently deleted" });
    const row = trash.getByRole("listitem").filter({ hasText: paper.title });
    await row.getByRole("button", { name: "Restore" }).click();
    await expect(trash.getByText("Nothing here.")).toBeVisible();
    expect(await papers(page, url)).toHaveLength(2);

    await page.goto(`${url}/paper/${paper.id}`);
    await remove();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await row.getByRole("button", { name: "Delete permanently…" }).click();
    await row.getByRole("button", { name: "Keep" }).click();
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Delete permanently…" }).click();
    await row.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(trash.getByText("Nothing here.")).toBeVisible();
    expect(await papers(page, url)).toHaveLength(1);
    await expect(page.getByText("Paper deleted")).toHaveCount(0);
  });
});

test("notes and unsaved drafts survive leaving and reloading", async ({ page }) => {
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    await page.goto(`${url}/paper/${paper.id}`);
    // Notes in a paper save themselves. See notes-panel.spec.ts for what happens when that fails.
    await page.getByRole("button", { name: "Note about the whole paper" }).click();
    await page.getByRole("textbox", { name: "Note text" }).fill("A half-finished thought");
    await page.reload();
    await expect(page.locator(".note-card")).toContainText("A half-finished thought");

    const headers = { Origin: url };
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", {
      headers, data: { name: "Kept drafts", targetJournal: null, cslStyle: "vancouver" },
    })).json());
    const outline = `${url}/api/projects/${project.id}/outline`;
    const section = await (await page.request.post(outline, { headers, data: { parentId: null, title: "Introduction" } })).json() as { id: string };
    await page.request.post(outline, { headers, data: { parentId: section.id, title: "First point" } });
    await page.goto(`${url}/projects/${project.id}`);
    await page.getByRole("button", { name: "First point", exact: true }).click();
    const draft = page.getByRole("textbox", { name: "Draft text" });
    await expect(draft).toHaveAttribute("contenteditable", "true");
    await draft.fill("An unsaved paragraph");
    await page.reload();
    await page.getByRole("button", { name: "First point", exact: true }).click();
    await expect(draft).toHaveText("An unsaved paragraph");

    // Another point shows no sign of the problem, so the outline and Export point to the unsaved one.
    const outlineRegion = page.getByRole("region", { name: "Outline" });
    await outlineRegion.getByRole("button", { name: "Add section" }).click();
    await page.getByRole("textbox", { name: "Outline title" }).fill("Methods");
    await page.getByRole("textbox", { name: "Outline title" }).press("Enter");
    await expect(page.getByRole("heading", { name: "Methods", level: 2 })).toBeVisible();
    await expect(outlineRegion.getByRole("img", { name: "Unsaved changes" })).toHaveCount(1);
    await page.getByRole("button", { name: "Export", exact: true }).click();
    await expect(page.getByRole("button", { name: "Export draft" })).toBeDisabled();
    await page.getByRole("dialog").getByRole("button", { name: "First point" }).click();
    await expect(draft).toHaveText("An unsaved paragraph");

    await page.getByRole("button", { name: "Rename point" }).click();
    await page.getByRole("textbox", { name: "New title" }).fill("Renamed point");
    await page.getByRole("button", { name: "Save title" }).click();
    await expect(page.getByRole("heading", { name: "Renamed point" })).toBeVisible();
    await expect(draft).toHaveText("An unsaved paragraph");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(outlineRegion.getByRole("img", { name: "Unsaved changes" })).toHaveCount(0);
    // The open point is remembered, and sections can be reordered.
    await outlineRegion.getByRole("button", { name: "Introduction", exact: true }).click();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Introduction", level: 2 })).toBeVisible();
    await outlineRegion.getByRole("button", { name: "Move Introduction down" }).click();
    await expect(outlineRegion.getByRole("button", { name: "Move Introduction down" })).toBeDisabled();
    // A section keeps its points safe until they are deleted one by one.
    await expect(page.getByRole("button", { name: "Delete section" })).toBeDisabled();
    await outlineRegion.getByRole("button", { name: "Renamed point" }).click();
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("Its text is deleted too."); void dialog.accept(); });
    await page.getByRole("button", { name: "Delete point" }).click();
    await expect(outlineRegion.getByRole("button", { name: "Renamed point" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Methods", level: 2 })).toBeVisible();

    await page.getByRole("button", { name: "Edit project" }).click();
    await page.getByRole("button", { name: "Delete project" }).click();
    await expect(page.getByText("Project deleted")).toBeVisible();
    await expect(page).toHaveURL(url + "/projects");
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.goto(`${url}/projects/${project.id}`);
    await expect(page.getByRole("heading", { name: "Kept drafts" })).toBeVisible();
  });
});

test("reopen a paper where reading stopped and change a highlight's color", async ({ page }) => {
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    const api = `${url}/api/papers/${paper.id}`;
    const position = async () => paperSchema.parse(await (await page.request.get(api)).json()).readingPosition ?? 0;
    const highlights = async () => libraryHighlightSchema.array().parse(await (await page.request.get(api + "/highlights")).json());
    await page.goto(`${url}/paper/${paper.id}`);
    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Highlight yellow" }).click();
    const mark = page.getByTestId("paper-highlight").locator(".TextHighlight__part").first();
    await expect(mark).toBeVisible();
    const menu = page.getByRole("toolbar", { name: "Highlight actions" });
    const color = async () => (await highlights()).map((item) => item.color);
    await mark.click({ force: true });
    await menu.getByRole("button", { name: "Change to green" }).click();
    await expect.poll(color).toEqual(["green"]);
    await (await moreTool(page, "Undo highlight change")).click();
    await expect.poll(color).toEqual(["yellow"]);
    await (await moreTool(page, "Redo highlight change")).click();
    await expect.poll(color).toEqual(["green"]);

    const region = page.getByRole("region", { name: "Paper PDF" });
    const scroller = region.locator(".pdfViewer").locator("..");
    await scroller.evaluate((element) => {
      const target = element.querySelector<HTMLElement>('.page[data-page-number="6"]');
      if (target) element.scrollTop = target.offsetTop + target.offsetHeight * 0.4;
    });
    await expect.poll(position).toBeGreaterThan(6.3);
    const left = await position();
    expect(left).toBeLessThan(6.5);
    await page.reload();
    await expect(region.locator('.page[data-page-number="6"] .textLayer')).toBeVisible();
    const top = await scroller.evaluate((element) => {
      const target = element.querySelector<HTMLElement>('.page[data-page-number="6"]');
      return target ? 6 + (element.scrollTop - target.offsetTop) / target.offsetHeight : 0;
    });
    expect(Math.abs(top - left)).toBeLessThan(0.05);
  });
});
