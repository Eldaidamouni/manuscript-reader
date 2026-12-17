import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

const pasted = [
  "References",
  "1. Hu J, Chi J, Cai H, et al. Effect of orthostatic hypotension on long-term prognosis of elderly patients with stable coronary artery disease: a retrospective cohort study. Front Cardiovasc Med. 2024;11:1342379.",
  "2. Reader Fixture Group. Offline fixture record 02. Offline fixture journal. 2023.",
  "3. Beta B. Beta fixture trial of blood pressure targets. Offline Fixture Circulation. 2022.",
  "4. Nobody N. A paper no database has. Nowhere. 1999.",
  "5. Hu J. 2024. doi:10.3389/fcvm.2024.1342379",
].join("\n");

test("find the exact papers of a pasted list, review each entry, and add the chosen ones (M68)", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-paper-list-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "fake" });
    const { url } = reader;
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers: { Origin: url }, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.goto(`${url}/projects/${project.id}?tab=papers`);
    await page.getByRole("button", { name: "Find articles" }).click();
    await page.getByRole("radio", { name: "Find these papers" }).check();
    const box = page.getByRole("textbox", { name: "Papers to find" });
    await box.fill(pasted);
    await expect(page.getByRole("status").filter({ hasText: "papers in this list" })).toContainText("5 papers in this list. Claude reads the 4 without a DOI or PMID");
    await page.getByRole("button", { name: "Find these 5 papers" }).click();

    const review = page.getByRole("list", { name: "Papers from your list" });
    await expect(review.getByRole("listitem")).toHaveCount(5, { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "Found 4 of 5 papers" })).toBeVisible();
    const row = (n: number) => review.getByRole("listitem").nth(n - 1);
    await expect(row(1)).toContainText("Matched by title");
    await expect(row(1)).toContainText("Effect of orthostatic hypotension on long-term prognosis");
    await expect(row(2)).toContainText("Offline fixture record 02");
    await expect(row(3)).toContainText("Beta fixture trial of blood pressure targets");
    await expect(row(4)).toContainText("Not found: looked for “A paper no database has” (Nobody, 1999).");
    await expect(row(4).getByRole("link", { name: "Search PubMed" })).toHaveAttribute("href", /pubmed\.ncbi\.nlm\.nih\.gov\/\?term=/);
    await expect(row(5)).toContainText("Matched by DOI");
    // Entry 5 is the same paper as entry 1, so it is counted once.
    await row(2).getByRole("checkbox").uncheck();
    await page.getByRole("button", { name: "Add 2 papers" }).click();

    await expect(page.getByRole("region", { name: "Project papers" })).toBeVisible();
    const titles = page.locator(".paper-row-title");
    await expect(titles).toHaveCount(2);
    await expect(titles.filter({ hasText: "Effect of orthostatic hypotension" })).toHaveCount(1);
    await expect(titles.filter({ hasText: "Beta fixture trial of blood pressure targets" })).toHaveCount(1);

    // The topic search is still the other choice.
    await page.getByRole("button", { name: "Find articles" }).click();
    await page.getByRole("radio", { name: "Search a topic" }).check();
    await expect(page.getByRole("textbox", { name: "What is it about?" })).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
