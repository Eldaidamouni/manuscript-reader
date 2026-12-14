import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSummarySchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("fill the evidence table from a paper, confirm a value with its quote, and export it", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    const scanned = await importPaperFixture(page.request, url, "scanned.pdf");
    const summary = async () => paperSummarySchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}/summary`)).json()).fields;
    await page.goto(url + "/library");
    await page.getByRole("link", { name: "Evidence table", exact: true }).click();
    const table = page.getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Study", "Design", "Sample size", "Exposure", "Outcome", "Main result"]);
    await expect(table.getByRole("rowheader")).toHaveCount(2);

    await page.getByRole("button", { name: "Fill blank cells" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Claude will read 1 paper");
    await dialog.getByText("1 paper will be skipped").click();
    await expect(dialog.getByRole("listitem")).toContainText("This paper has no searchable text for AI.");
    await dialog.getByRole("button", { name: "Read 1 paper" }).click();
    await expect(page.getByText("Finished reading 1 paper.")).toBeVisible();

    const cell = table.getByRole("button", { name: /^Design, Hu et al\. 2024/ });
    await expect(cell).toContainText("retrospective cohort study");
    await expect(cell).toContainText("Not confirmed");
    await expect(page.getByText("2 papers, 1 value to confirm")).toBeVisible();
    // Home counts the same values, and leads here.
    const home = page.getByRole("link", { name: "Home", exact: true });
    const left = page.getByRole("region", { name: "To finish", exact: true });
    await home.click();
    await left.getByRole("link", { name: /1 value to confirm/ }).click();
    await cell.click();
    await expect(dialog.getByText("Quote from the paper")).toBeVisible();
    await dialog.getByRole("textbox", { name: "Study design" }).fill("Retrospective cohort");
    await page.reload();
    await cell.click();
    await expect(dialog.getByRole("textbox", { name: "Study design" })).toHaveValue("Retrospective cohort");
    await dialog.getByRole("button", { name: "Confirm Study design" }).click();
    await expect(dialog.getByText("Confirmed", { exact: true })).toBeVisible();
    expect((await summary()).studyDesign).toMatchObject({ text: "Retrospective cohort", status: "confirmed", pageNumber: 1 });
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(cell).toContainText("Confirmed");
    await home.click();
    await expect(page.getByRole("region", { name: "Recent notes", exact: true })).toBeVisible();
    await expect(left).toHaveCount(0);
    await page.getByRole("link", { name: "Evidence table", exact: true }).click();

    // Cells accept the reader's own values too.
    await table.getByRole("button", { name: "Sample size, Hu et al. 2024, blank" }).click();
    await dialog.getByRole("textbox", { name: "Sample size" }).fill("924");
    await dialog.getByRole("button", { name: "Confirm Sample size" }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(table.getByRole("button", { name: /^Sample size, Hu et al\. 2024, confirmed: 924/ })).toBeVisible();

    await page.getByText("Columns", { exact: true }).click();
    await page.getByRole("checkbox", { name: "Limitations" }).check();
    await page.getByRole("checkbox", { name: "Exposure" }).uncheck();
    await page.reload();
    await expect(table.getByRole("columnheader")).toHaveText(["Study", "Design", "Sample size", "Outcome", "Main result", "Limitations"]);

    await page.getByText("Export", { exact: true }).click();
    for (const [name, filename] of [["Excel", "evidence-table.xlsx"], ["Word", "evidence-table.docx"]]) {
      const download = page.waitForEvent("download");
      await page.getByRole("link", { name, exact: true }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe(filename);
      expect((await readFile(await file.path())).subarray(0, 2).toString()).toBe("PK");
    }

    const headers = { Origin: url };
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Scans", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [scanned.id] } });
    await page.reload();
    await page.getByRole("combobox", { name: "Project" }).selectOption({ label: "Scans" });
    await expect(table.getByRole("rowheader")).toHaveCount(1);
    await page.getByRole("combobox", { name: "Project" }).selectOption("");

    await cell.click();
    await dialog.getByText("Quote from the paper").click();
    await dialog.getByRole("button", { name: "Page 1", exact: true }).click();
    await expect(page).toHaveURL(`${url}/paper/${paper.id}?page=1&evidence=studyDesign.0`);
    await page.getByRole("tab", { name: "Summary", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Study design" })).toHaveValue("Retrospective cohort");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
