import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

test("find and order a project's papers on its Papers tab, and keep the order (M64)", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-project-papers-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const reference = async (title: string, authors: string[], journal: string | null, year: number | null) => paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title, authors, journal, year, doi: null, pmid: null, pmcid: null, abstract: "A short abstract.",
    } })).json()).id;
    const ids = [
      await reference("Lung function and heart failure", ["Ann Abe", "Bo Yi"], "Lung Medicine", 2019),
      await reference("Biomarkers in older adults", ["Ben Chö", "Ann Abe", "Cy Dov"], "Clinical Chemistry", 2024),
      await reference("Zinc and outcomes", ["Cy Dov"], null, null),
    ];
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: ids } });
    await page.goto(`${url}/projects/${project.id}?tab=papers`);

    const titles = page.locator(".paper-row-title");
    // Newest first to begin with; a paper without a year last.
    await expect(titles).toHaveText(["Biomarkers in older adults", "Lung function and heart failure", "Zinc and outcomes"]);
    const search = page.getByRole("searchbox", { name: "Find in this project" });
    await search.fill("abe");
    await expect(titles).toHaveText(["Biomarkers in older adults", "Lung function and heart failure"]);
    await expect(page.getByRole("status").filter({ hasText: "papers" })).toHaveText("2 of 3 papers");
    // Accents are ignored, and words can come in any order.
    await search.fill("cho chemistry");
    await expect(titles).toHaveText(["Biomarkers in older adults"]);
    await search.fill("nothing like this");
    await expect(titles).toHaveCount(0);
    await expect(page.getByText("No papers in this project match “nothing like this”.")).toBeVisible();
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await expect(titles).toHaveCount(3);
    await expect(page.getByRole("status").filter({ hasText: "of 3 papers" })).toHaveCount(0);

    await page.getByRole("combobox", { name: "Order" }).selectOption({ label: "Title A–Z" });
    await expect(titles).toHaveText(["Biomarkers in older adults", "Lung function and heart failure", "Zinc and outcomes"]);
    await page.getByRole("combobox", { name: "Order" }).selectOption({ label: "First author" });
    await expect(titles).toHaveText(["Lung function and heart failure", "Biomarkers in older adults", "Zinc and outcomes"]);
    // The order stays after leaving the tab and coming back.
    await page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: "Evidence table" }).click();
    await page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: "Papers" }).click();
    await expect(page.getByRole("combobox", { name: "Order" })).toHaveValue("author");
    await expect(titles).toHaveText(["Lung function and heart failure", "Biomarkers in older adults", "Zinc and outcomes"]);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
