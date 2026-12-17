import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { paperSummarySchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("the evidence table is only in projects: no sidebar link, no Home line, and old addresses open Projects", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    // A value Claude suggested and nobody confirmed: Home used to count it.
    expect((await page.request.post(`${url}/api/papers/${paper.id}/summary/suggest`, { headers })).ok()).toBe(true);
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id] } });

    const asked: string[] = [];
    page.on("request", (request) => { if (new URL(request.url()).pathname.startsWith("/api/evidence")) asked.push(request.url()); });
    await page.goto(url);
    await expect(page.getByRole("region", { name: "Projects", exact: true })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("navigation", { name: "Screens" }).getByRole("link", { name: "Projects", exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Screens" }).getByRole("link", { name: "Evidence table" })).toHaveCount(0);
    await expect(page.getByRole("main")).not.toContainText("to confirm");
    expect(asked).toEqual([]);

    // The search box does not offer the screen either.
    await page.getByRole("navigation", { name: "Screens" }).getByRole("link", { name: "Library", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+k");
    const search = page.getByRole("dialog", { name: "Search" });
    await search.getByRole("searchbox").fill("Projects");
    await expect(search.getByText("Go to")).toHaveCount(1);
    await search.getByRole("searchbox").fill("Evidence table");
    await expect(search.getByText("Go to")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.goto(url + "/evidence");
    await expect(page).toHaveURL(url + "/projects");
    await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
    await page.goto(`${url}/evidence?projectId=${project.id}`);
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=evidence`);
    await expect(page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: "Evidence table" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("table").getByRole("rowheader")).toHaveCount(1);

    // Back to an old address inside the app, without a reload.
    await page.goto(url + "/library");
    await expect(page.getByRole("heading", { name: "Library", level: 1 })).toBeVisible();
    await page.evaluate(() => {
      window.history.pushState(null, "", "/evidence");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page).toHaveURL(url + "/projects");
    await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("fill a project's evidence table, confirm a value with its quote, keep columns per project, and export it", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    const scanned = await importPaperFixture(page.request, url, "scanned.pdf");
    const outside = paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title: "A reference without a PDF", authors: ["Ann Zed"], journal: null, year: 2020, doi: null, pmid: null, pmcid: null, abstract: null,
    } })).json());
    const summary = async () => paperSummarySchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}/summary`)).json()).fields;
    const create = async (name: string, paperIds: string[]) => {
      const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name, targetJournal: null, cslStyle: "ama" } })).json());
      await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds } });
      return project;
    };
    const main = await create("Main review", [paper.id, scanned.id]);
    await create("Other review", [outside.id]);

    await page.goto(url + "/projects");
    await page.getByRole("list", { name: "Manuscript projects" }).getByRole("link", { name: "Main review" }).click();
    const tabs = page.getByRole("navigation", { name: "Project", exact: true });
    await tabs.getByRole("link", { name: "Evidence table" }).click();
    const table = page.getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Study", "What it studies", "Design", "Sample size", "Exposure", "Outcome", "Main result"]);
    await expect(table.getByRole("rowheader")).toHaveCount(2);
    const coverage = page.getByRole("status", { name: "What Claude has read" });
    await expect(coverage).toHaveText(/^Claude has read 0 of 2 papers\. 1 has no searchable text\./);
    await expect(coverage.getByRole("button", { name: /^Read 1 paper/ })).toBeVisible();

    await coverage.getByRole("button", { name: /^Read 1 paper/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Claude will read 1 paper");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Fill blank cells" }).click();
    await expect(dialog).toContainText("Claude will read 1 paper");
    await expect(dialog).toContainText("Replaces Claude’s earlier unchecked values, and those Clear table removed. Checked values stay, and so do values you removed one at a time.");
    await dialog.getByText("1 paper will be skipped").click();
    await expect(dialog.getByRole("listitem")).toContainText("This paper has no searchable text for AI.");
    await dialog.getByRole("button", { name: "Read 1 paper" }).click();
    await expect(page.getByText("Finished reading 1 paper.")).toBeVisible();
    await expect(coverage).toHaveText("Claude has read 1 of 2 papers. 1 has no searchable text.");

    const cell = table.getByRole("button", { name: /^Design, Hu et al\. 2024/ });
    // The cell shows Claude's short form; its dialog shows the whole value.
    await expect(cell.locator(".evidence-text")).toHaveText("Retrospective cohort");
    await expect(cell).toContainText("Not confirmed");
    await expect(page.getByText("2 papers, 1 value to confirm")).toBeVisible();
    // Read one paper again: every column, after saying what is replaced. A paper Claude cannot read is not offered.
    await table.getByRole("button", { name: /^More for / }).last().click();
    await expect(page.getByRole("button", { name: "Read this paper again" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await table.getByRole("button", { name: "More for Hu et al. 2024" }).click();
    await page.getByRole("button", { name: "Read this paper again" }).click();
    await expect(dialog).toContainText("Claude will read 1 paper for all columns, including those not shown.");
    await expect(dialog).toContainText("Replaces Claude’s earlier unchecked values, and those Clear table removed. Checked values stay, and so do values you removed one at a time.");
    const again = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/evidence/fill" && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Read 1 paper" }).click();
    expect((await again).status()).toBe(202);
    expect((await again).request().postDataJSON()).toEqual({ projectId: main.id, paperIds: [paper.id] });
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Finished reading 1 paper.")).toBeVisible();
    await expect(cell.locator(".evidence-text")).toHaveText("Retrospective cohort");
    // Home no longer counts the values, and the sidebar leads back to the project's table.
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await expect(page.getByRole("region", { name: "Recent notes", exact: true })).toBeVisible();
    await expect(page.getByRole("main")).not.toContainText("to confirm");
    await page.getByRole("navigation", { name: "Your projects" }).getByRole("link", { name: "Main review" }).click();
    await cell.click();
    await expect(dialog.getByText("Quote from the paper")).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "Study design" })).toHaveValue("retrospective cohort study");
    await dialog.getByRole("textbox", { name: "Study design" }).fill("Retrospective cohort");
    await page.reload();
    await cell.click();
    await expect(dialog.getByRole("textbox", { name: "Study design" })).toHaveValue("Retrospective cohort");
    await dialog.getByRole("button", { name: "Confirm Study design" }).click();
    await expect(dialog.getByText("Confirmed", { exact: true })).toBeVisible();
    expect((await summary()).studyDesign).toMatchObject({ text: "Retrospective cohort", status: "confirmed", pageNumber: 1 });
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(cell).toContainText("Confirmed");

    // Cells accept the reader's own values too.
    await table.getByRole("button", { name: "Sample size, Hu et al. 2024, blank" }).click();
    await dialog.getByRole("textbox", { name: "Sample size" }).fill("924");
    await dialog.getByRole("button", { name: "Confirm Sample size" }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(table.getByRole("button", { name: /^Sample size, Hu et al\. 2024, confirmed: 924/ })).toBeVisible();

    // Each project keeps its own columns.
    await page.getByText("Columns", { exact: true }).click();
    await page.getByRole("checkbox", { name: "Limitations" }).check();
    await page.getByRole("checkbox", { name: "Exposure" }).uncheck();
    const changed = ["Study", "What it studies", "Design", "Sample size", "Outcome", "Main result", "Limitations"];
    await expect(table.getByRole("columnheader")).toHaveText(changed);
    const projects = page.getByRole("navigation", { name: "Your projects" });
    await projects.getByRole("link", { name: "Other review" }).click();
    await tabs.getByRole("link", { name: "Evidence table" }).click();
    await expect(table.getByRole("rowheader")).toHaveCount(1);
    await expect(table.getByRole("columnheader")).toHaveText(["Study", "What it studies", "Design", "Sample size", "Exposure", "Outcome", "Main result"]);
    await projects.getByRole("link", { name: "Main review" }).click();
    await tabs.getByRole("link", { name: "Evidence table" }).click();
    await expect(table.getByRole("columnheader")).toHaveText(changed);
    await page.reload();
    await expect(table.getByRole("columnheader")).toHaveText(changed);

    await page.getByText("Export table", { exact: true }).click();
    for (const [name, filename] of [["Excel", "evidence-table.xlsx"], ["Word", "evidence-table.docx"]]) {
      const download = page.waitForEvent("download");
      await page.getByRole("link", { name, exact: true }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe(filename);
      const bytes = await readFile(await file.path());
      expect(bytes.subarray(0, 2).toString()).toBe("PK");
    }
    expect(new URL(await page.getByRole("link", { name: "Word", exact: true }).getAttribute("href") ?? "", url).searchParams.get("projectId")).toBe(main.id);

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

test("the read button and the fill dialog count the same papers: a paper filled by hand is not offered", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    // The owner types a value into every default column of a paper Claude has never read.
    const typed = { text: "Typed by hand", status: "confirmed", pageNumber: null };
    const fields = Object.fromEntries(["aim", "studyDesign", "sampleSize", "exposure", "outcome", "effect"].map((key) => [key, typed]));
    expect((await page.request.put(`${url}/api/papers/${paper.id}/summary`, { headers, data: { fields } })).ok()).toBe(true);
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Typed review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id] } });

    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    const coverage = page.getByRole("status", { name: "What Claude has read" });
    await expect(coverage).toHaveText("Claude has read 0 of 1 paper.");
    await expect(page.getByRole("table").getByRole("rowheader")).toHaveCount(1);
    await expect(coverage.getByRole("button")).toHaveCount(0);

    // A blank column Claude may fill brings the offer back, at the price the dialog asks.
    await page.getByText("Columns", { exact: true }).click();
    await page.getByRole("checkbox", { name: "Limitations" }).check();
    await page.getByText("Columns", { exact: true }).click();
    const read = coverage.getByRole("button", { name: /^Read 1 paper/ });
    await expect(read).toBeVisible();
    const price = /about (\$[\d.,]+)/.exec((await read.textContent()) ?? "")?.[1];
    await read.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Claude will read 1 paper");
    if (price) await expect(dialog).toContainText(`This will cost about ${price}.`);
    else await expect(dialog).toContainText("Reader doesn’t know this model’s price.");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // Relevance is the owner's own judgment, so showing only it offers nothing to read.
    await page.getByText("Columns", { exact: true }).click();
    await page.getByRole("checkbox", { name: "Relevance" }).check();
    for (const name of ["What it studies", "Design", "Sample size", "Exposure", "Outcome", "Main result", "Limitations"]) await page.getByRole("checkbox", { name, exact: true }).uncheck();
    await expect(page.getByRole("table").getByRole("columnheader")).toHaveText(["Study", "Relevance"]);
    await expect(coverage.getByRole("button")).toHaveCount(0);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("remove a value and restore it, clear the table but keep checked values, and leave a paper out and bring it back", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    expect((await page.request.post(`${url}/api/papers/${paper.id}/summary/suggest`, { headers })).ok()).toBe(true);
    const checked = { sampleSize: { text: "924 people", status: "confirmed", pageNumber: null } };
    expect((await page.request.put(`${url}/api/papers/${paper.id}/summary`, { headers, data: { fields: checked } })).ok()).toBe(true);
    const other = paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title: "A reference without a PDF", authors: ["Ann Zed"], journal: null, year: 2020, doi: null, pmid: null, pmcid: null, abstract: null,
    } })).json());
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id, other.id] } });
    const summary = async () => paperSummarySchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}/summary`)).json()).fields;

    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    const table = page.getByRole("table");
    const dialog = page.getByRole("dialog");
    await expect(table.getByRole("rowheader")).toHaveCount(2);
    const design = table.getByRole("button", { name: /^Design, Hu et al\. 2024/ });
    await expect(design).toContainText("Retrospective cohort");

    // Remove one value in its dialog: it leaves the table, and comes back exactly as it was.
    await design.click();
    await dialog.getByRole("button", { name: "Remove Study design" }).click();
    await expect(dialog.getByText("Removed value")).toBeVisible();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(table.getByRole("button", { name: "Design, Hu et al. 2024, blank" })).toBeVisible();
    expect((await summary()).studyDesign).toMatchObject({ text: "retrospective cohort study", status: "dismissed" });
    await page.getByRole("checkbox", { name: "Show removed (1)" }).check();
    const removed = table.getByRole("button", { name: /^Design, Hu et al\. 2024, removed/ });
    await expect(removed).toContainText("Removed");
    await removed.click();
    await dialog.getByRole("button", { name: "Restore Study design" }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(design).toContainText("Not confirmed");
    expect((await summary()).studyDesign).toMatchObject({ text: "retrospective cohort study", status: "ai_suggested", evidence: [{ pageNumber: 1 }] });
    await expect(page.getByRole("checkbox", { name: /^Show removed/ })).toHaveCount(0);

    // Clear table asks first, with the count. Cancel changes nothing; Remove keeps the checked value.
    await page.getByRole("button", { name: "Clear table…" }).click();
    await expect(dialog).toContainText("Remove 1 value Claude suggested for 1 paper? Values you checked stay.");
    await expect(dialog).toContainText("or have Claude read their cells again with Fill blank cells.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(design).toContainText("Retrospective cohort");
    // Clear table removes Claude's values in every field, shown or not. With Design hidden, the switch still counts the
    // removed value and says which column to show to see it.
    await page.getByText("Columns", { exact: true }).click();
    await page.getByRole("checkbox", { name: "Design", exact: true }).uncheck();
    await page.getByText("Columns", { exact: true }).click();
    await page.getByRole("button", { name: "Clear table…" }).click();
    await expect(dialog).toContainText("Values in columns that are not shown are removed too; show those columns to see them.");
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const showRemoved = page.getByRole("checkbox", { name: "Show removed (1)" });
    await showRemoved.check();
    await expect(page.getByText("1 removed value is in a column that is not shown (Design). Show it under Columns to see it.")).toBeVisible();
    await page.getByText("Columns", { exact: true }).click();
    await page.getByRole("checkbox", { name: "Design", exact: true }).check();
    await page.getByText("Columns", { exact: true }).click();
    await expect(page.getByText(/in a column that is not shown/)).toHaveCount(0);
    await expect(table.getByRole("button", { name: /^Design, Hu et al\. 2024, removed/ })).toContainText("Removed");
    await showRemoved.uncheck();
    await expect(table.getByRole("button", { name: "Design, Hu et al. 2024, blank" })).toBeVisible();
    await expect(table.getByRole("button", { name: /^Sample size, Hu et al\. 2024, confirmed: 924 people/ })).toBeVisible();
    expect((await summary()).sampleSize).toMatchObject({ text: "924 people", status: "confirmed" });

    // Leave a paper out of the table: it stays in the project, and can come back.
    await table.getByRole("button", { name: "More for Zed 2020" }).click();
    await page.getByRole("button", { name: "Leave out of table" }).click();
    await expect(table.getByRole("rowheader")).toHaveCount(1);
    await page.getByRole("button", { name: "Show left-out papers (1)" }).click();
    await page.getByRole("button", { name: "Bring back Zed 2020" }).click();
    await expect(table.getByRole("rowheader")).toHaveCount(2);
    await page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: "Papers" }).click();
    await expect(page.getByText("A reference without a PDF")).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a number note names the page the number is on, and its link opens that page", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    let headers = { Origin: reader.url };
    const paper = await importPaperFixture(page.request, reader.url);
    expect((await page.request.post(`${reader.url}/api/papers/${paper.id}/summary/suggest`, { headers })).ok()).toBe(true);
    const project = projectSchema.parse(await (await page.request.post(reader.url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${reader.url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id] } });
    await reader.stop();

    // An older Reader saved Claude's value with a number its quote lacks, and the old wording of the note.
    const library = new Database(join(dir, "library.sqlite"));
    try {
      const pages = library.prepare("SELECT page_number AS pageNumber FROM pages WHERE paper_id = ? AND text LIKE '%94.05%'").all(paper.id);
      expect(pages).toEqual([{ pageNumber: 4 }]);
      const row = library.prepare("SELECT fields FROM paper_summaries WHERE paper_id = ?").get(paper.id) as { fields: string };
      const fields = JSON.parse(row.fields) as Record<string, Record<string, unknown>>;
      fields.studyDesign = { ...fields.studyDesign, text: "retrospective cohort study; 94.05% were men",
        warning: "In the paper, but not in the quotes below: 94.05. Check before confirming." };
      library.prepare("UPDATE paper_summaries SET fields = ? WHERE paper_id = ?").run(JSON.stringify(fields), paper.id);
    } finally {
      library.close();
    }

    // Starting Reader again rewrites the note with the page.
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    headers = { Origin: reader.url };
    const { studyDesign } = paperSummarySchema.parse(await (await page.request.get(`${reader.url}/api/papers/${paper.id}/summary`)).json()).fields;
    expect(studyDesign).toMatchObject({ status: "ai_suggested", text: "retrospective cohort study; 94.05% were men",
      warning: "94.05 is on p.4, not in these quotes. Check before confirming." });

    await page.goto(`${reader.url}/projects/${project.id}?tab=evidence`);
    const design = page.getByRole("table").getByRole("button", { name: /^Design, Hu et al\. 2024/ });
    await expect(design).toContainText("Not confirmed, quotes incomplete");
    await design.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("94.05 is on p.4, not in these quotes.")).toBeVisible();
    await dialog.getByRole("button", { name: "94.05 on page 4" }).click();
    await expect(page).toHaveURL(`${reader.url}/paper/${paper.id}?page=4`);
    await expect(page.getByRole("region", { name: "Paper PDF" }).locator('.page[data-page-number="4"] .textLayer').getByText(/94\.05/).first()).toBeVisible();

    // On the paper's Summary tab, the same link turns to p.4 and marks the number.
    await page.goto(`${reader.url}/paper/${paper.id}?page=1`);
    await expect(page.getByRole("textbox", { name: "Page number" })).toHaveValue("1");
    await page.getByRole("tab", { name: "Summary", exact: true }).click();
    await page.getByRole("region", { name: "Structured summary" }).getByRole("button", { name: "94.05 on page 4" }).click();
    await expect(page.getByRole("textbox", { name: "Page number" })).toHaveValue("4");
    await expect.poll(() => page.evaluate(() => [...(CSS.highlights.get("reader-passage") ?? [])].map(String).join("|"))).toContain("94.05");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("find missing quotes, then confirm a paper's checked values (M76)", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    let headers = { Origin: reader.url };
    const paper = await importPaperFixture(page.request, reader.url);
    expect((await page.request.post(`${reader.url}/api/papers/${paper.id}/summary/suggest`, { headers })).ok()).toBe(true);
    const project = projectSchema.parse(await (await page.request.post(reader.url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${reader.url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id] } });
    await reader.stop();

    // Claude's value states a number printed on p.4 that its quote lacks.
    const library = new Database(join(dir, "library.sqlite"));
    try {
      const row = library.prepare("SELECT fields FROM paper_summaries WHERE paper_id = ?").get(paper.id) as { fields: string };
      const fields = JSON.parse(row.fields) as Record<string, Record<string, unknown>>;
      fields.studyDesign = { ...fields.studyDesign, text: "retrospective cohort study; 94.05% were men" };
      library.prepare("UPDATE paper_summaries SET fields = ? WHERE paper_id = ?").run(JSON.stringify(fields), paper.id);
    } finally {
      library.close();
    }
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    headers = { Origin: reader.url };

    await page.goto(`${reader.url}/projects/${project.id}?tab=evidence`);
    const design = page.getByRole("table").getByRole("button", { name: /^Design, Hu et al\. 2024/ });
    await expect(design).toContainText("Not confirmed, quotes incomplete");
    await page.getByRole("button", { name: "Find missing quotes for 1 value" }).click();
    const dialog = page.getByRole("dialog", { name: "Find missing quotes" });
    await expect(dialog).toContainText("1 value in 1 paper states numbers that the paper prints but its quotes don’t hold.");
    await dialog.getByRole("button", { name: "Find quotes" }).click();
    await expect(page.getByText("Looked for missing quotes in 1 paper.")).toBeVisible();
    await expect(design).toContainText("Quotes checked");
    await expect(page.getByRole("button", { name: /^Find missing quotes/ })).toHaveCount(0);
    const { studyDesign } = paperSummarySchema.parse(await (await page.request.get(`${reader.url}/api/papers/${paper.id}/summary`)).json()).fields;
    expect(studyDesign).toMatchObject({ status: "ai_suggested", text: "retrospective cohort study; 94.05% were men" });
    expect(studyDesign?.warning).toBeUndefined();
    expect(studyDesign?.evidence?.at(-1)).toMatchObject({ pageNumber: 4, quote: expect.stringContaining("94.05") });

    await page.getByRole("button", { name: "More for Hu et al. 2024" }).click();
    await page.getByRole("button", { name: "Confirm checked values (1)" }).click();
    const confirm = page.getByRole("dialog", { name: "Confirm checked values: Hu et al. 2024" });
    await expect(confirm.getByRole("listitem")).toHaveCount(1);
    await expect(confirm.getByRole("listitem")).toHaveText("Design: retrospective cohort study; 94.05% were men");
    await confirm.getByRole("button", { name: "Confirm 1 value" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(design).toContainText("Confirmed");
    expect(paperSummarySchema.parse(await (await page.request.get(`${reader.url}/api/papers/${paper.id}/summary`)).json()).fields.studyDesign)
      .toMatchObject({ status: "confirmed", text: "retrospective cohort study; 94.05% were men" });
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a paper without a PDF is read from its abstract, and a PDF dropped on its Add PDF button is attached", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const reference = paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title: "Lipoprotein(a) and stroke", authors: ["Ann Zed"], journal: null, year: 2020, doi: null, pmid: null, pmcid: "PMC10864443",
      abstract: "Background: Lipoprotein(a) may predict stroke. Methods: This retrospective cohort study followed 120 adults.",
    } })).json());
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Abstracts", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [reference.id] } });
    const paper = async () => paperSchema.parse(await (await page.request.get(`${url}/api/papers/${reference.id}`)).json());

    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    const coverage = page.getByRole("status", { name: "What Claude has read" });
    await expect(coverage).toHaveText(/^Claude has read 0 of 1 paper\. 1 has no PDF: it can be read from its abstract, and it is free to download\./);
    const study = page.getByRole("table").getByRole("rowheader");
    await expect(study).toContainText("Not read yet");
    await expect(study.getByRole("link", { name: "Open free copy" })).toHaveAttribute("href", "https://pmc.ncbi.nlm.nih.gov/articles/PMC10864443/");

    await coverage.getByRole("button", { name: /^Read 1 paper/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("It has no PDF with searchable text, so Claude reads its abstract.");
    await dialog.getByRole("button", { name: "Read 1 paper" }).click();
    await expect(page.getByText("Finished reading 1 paper.")).toBeVisible();
    await expect(study).toContainText("Abstract only");
    const cell = page.getByRole("table").getByRole("button", { name: /^Design, Zed 2020/ });
    await expect(cell.locator(".evidence-text")).toHaveText("Retrospective cohort");
    await expect(cell).toContainText("From the abstract");

    // The quote is from the abstract, so it has no page to open.
    await cell.click();
    await expect(dialog).toContainText("From the abstract only. Check against the full paper.");
    await expect(dialog.locator("blockquote")).toHaveText(["retrospective cohort study Abstract"]);
    await expect(dialog.getByRole("button", { name: /^Page / })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Done" }).click();

    const { name, buffer } = { name: "cardiology.pdf", buffer: await readFile(new URL("../fixtures/cardiology.pdf", import.meta.url)) };
    const transfer = await page.evaluateHandle(({ name, data }) => {
      const files = new DataTransfer();
      files.items.add(new File([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], name, { type: "application/pdf" }));
      return files;
    }, { name, data: buffer.toString("base64") });
    // A drop just beside the button attaches nothing, and does not open the general import.
    await cell.dispatchEvent("drop", { dataTransfer: transfer });
    await expect(page.getByRole("status").filter({ hasText: "drop it on its Add PDF button" })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await paper()).toMatchObject({ fileSha256: null, aiPolicy: reference.aiPolicy });

    await study.getByRole("button", { name: "Add PDF" }).dispatchEvent("drop", { dataTransfer: transfer });
    await expect(dialog.getByRole("heading", { name: "Attach PDF" })).toBeVisible();
    await dialog.getByRole("button", { name: "Attach PDF" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(study.getByRole("button", { name: "Add PDF" })).toHaveCount(0);
    expect(await paper()).toMatchObject({ fileSha256: expect.any(String), aiPolicy: reference.aiPolicy });
    // Claude has read only the abstract, so the full text is offered.
    await expect(study).toContainText("Abstract only");
    await coverage.getByRole("button", { name: /^Read 1 paper/ }).click();
    await expect(dialog).toContainText("Claude will read 1 paper for all columns");
    await expect(dialog).not.toContainText("abstract");
    await dialog.getByRole("button", { name: "Read 1 paper" }).click();
    await expect(study).toContainText("Full text");
    // The full text's value replaces the unchecked one from the abstract.
    await expect(cell).not.toContainText("From the abstract");
    await expect(coverage.getByRole("button")).toHaveCount(0);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("across these papers: each paper in one line, a comparison Reader has checked, chips that open the cell, and a note when the table changes", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    const reference = paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title: "Lipoprotein(a) and stroke", authors: ["Ann Zed"], journal: null, year: 2020, doi: null, pmid: null, pmcid: null,
      abstract: "Background: Lipoprotein(a) may predict stroke. Methods: This retrospective cohort study followed 120 adults.",
    } })).json());
    for (const id of [paper.id, reference.id]) {
      expect((await page.request.post(`${url}/api/papers/${id}/summary/suggest`, { headers })).ok()).toBe(true);
    }
    // A main result typed and checked by hand.
    expect((await page.request.put(`${url}/api/papers/${paper.id}/summary`, { headers, data: { fields: {
      effect: { text: "HR 1.42 per SD", status: "confirmed", pageNumber: null },
    } } })).ok()).toBe(true);
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Across", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id, reference.id] } });

    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    await page.getByRole("button", { name: "Across these papers" }).click();
    const panel = page.getByRole("region", { name: "Across these papers" });
    const lines = panel.getByRole("list", { name: "Each paper" }).getByRole("listitem");
    await expect(lines).toHaveCount(2);
    await expect(lines.filter({ hasText: "Hu et al. 2024" })).toContainText("Main result: HR 1.42 per SD");
    await expect(lines.filter({ hasText: "Hu et al. 2024" })).toContainText("Checked");
    await expect(lines.filter({ hasText: "Zed 2020" })).toContainText("No values for these columns yet");

    await panel.getByRole("button", { name: /^Compare papers/ }).click();
    await expect(panel).toContainText("Built from 2 papers: 1 checked value, 2 unchecked, 1 from the abstract only. Writing still uses only values you check.");
    const agree = panel.getByRole("list", { name: "They agree" }).getByRole("listitem");
    await expect(agree).toHaveCount(1);
    await expect(agree).toContainText("Both papers used a retrospective cohort design.");
    await expect(agree).toContainText("Not checked");
    await expect(agree).toContainText("Abstract only");
    await expect(panel).toContainText(/Reader left out \d+ statements it could not check against the table\./);
    await expect(panel).not.toContainText("987654");

    // A chip opens that cell, even in a column that is not shown.
    await agree.getByRole("button", { name: "Zed 2020: Design" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Design: Zed 2020" })).toBeVisible();
    await dialog.getByRole("button", { name: "Done" }).click();

    // Removing a value it was built from makes the comparison out of date.
    await agree.getByRole("button", { name: "Hu et al. 2024: Design" }).click();
    await dialog.getByRole("button", { name: "Remove Study design" }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(panel).toContainText("The table has changed since this comparison. Compare again.");

    // A statement can be removed, and so can the whole comparison.
    await agree.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(agree).toHaveCount(0);
    await panel.getByRole("button", { name: "Delete comparison" }).click();
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(panel.getByRole("list", { name: "They agree" })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: /^Compare papers/ })).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Fill blank cells reads again the cells Clear table emptied, but not a value removed from its own cell", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-refill-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id] } });
    expect((await page.request.post(`${url}/api/papers/${paper.id}/summary/suggest`, { headers })).ok()).toBe(true);

    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    const table = page.getByRole("table");
    const dialog = page.getByRole("dialog");
    // Only Design is shown, so it alone decides what is blank.
    await page.getByText("Columns", { exact: true }).click();
    for (const name of ["What it studies", "Sample size", "Exposure", "Outcome", "Main result"]) {
      await page.getByRole("checkbox", { name, exact: true }).uncheck();
    }
    await page.getByText("Columns", { exact: true }).click();
    const design = table.getByRole("button", { name: /^Design, Hu et al\. 2024/ });
    await expect(design).toContainText("Retrospective cohort");
    const fill = async () => { await page.getByRole("button", { name: "Fill blank cells" }).click(); };

    await page.getByRole("button", { name: "Clear table…" }).click();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(table.getByRole("button", { name: "Design, Hu et al. 2024, blank" })).toBeVisible();
    await fill();
    await expect(dialog).toContainText("Claude will read 1 paper");
    await dialog.getByRole("button", { name: "Read 1 paper" }).click();
    await expect(page.getByText("Finished reading 1 paper.")).toBeVisible();
    await expect(design).toContainText("Retrospective cohort");
    await expect(design).toContainText("Not confirmed");
    await expect(page.getByRole("checkbox", { name: /^Show removed/ })).toHaveCount(0);

    // Removed from its own cell, the value stays removed.
    await design.click();
    await dialog.getByRole("button", { name: "Remove Study design" }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
    await fill();
    await expect(dialog).toContainText("There are no blank cells to fill in these columns.");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a row's menu shows above the rows under it, and opens upward near the bottom of the window (M64)", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-evidence-menu-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const ids: string[] = [];
    for (const [index, author] of ["Ann Abe", "Ben Cho", "Cy Dov", "Di Eng", "Ed Fox", "Flo Gin"].entries()) {
      ids.push(paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
        title: `A cohort study of outcomes, part ${index + 1}, with a title long enough to wrap over several lines in the study column`,
        authors: [author], journal: null, year: 2010 + index, doi: null, pmid: null, pmcid: null, abstract: "A short abstract.",
      } })).json()).id);
    }
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: ids } });
    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    const table = page.getByRole("table");
    await expect(table.getByRole("rowheader")).toHaveCount(6);

    // Newest first: Gin 2015 is the top row and Abe 2010 the last.
    // Every item is the topmost thing along its middle: no cell of the rows below covers it.
    const uncovered = async (name: string) => {
      const menu = page.getByRole("navigation", { name: `Actions for ${name}` });
      await expect(menu).toBeVisible();
      const viewport = page.viewportSize()!;
      for (const item of await menu.locator("a, button").all()) {
        const box = (await item.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
        expect(await item.evaluate((element) => {
          const { left, top, width, height } = element.getBoundingClientRect();
          // The left end lies over the study column of the rows below, the centre over their other cells.
          return [left + 6, left + width / 2].every((x) => {
            const hit = document.elementFromPoint(x, top + height / 2);
            return !!hit && element.contains(hit);
          });
        })).toBe(true);
      }
    };
    await table.getByRole("button", { name: "More for Gin 2015" }).click();
    await uncovered("Gin 2015");
    // A click in the menu is not a click away from it.
    await page.getByRole("navigation", { name: "Actions for Gin 2015" }).click({ position: { x: 4, y: 4 } });
    await expect(page.getByRole("navigation", { name: "Actions for Gin 2015" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("navigation", { name: "Actions for Gin 2015" })).toHaveCount(0);

    // The last row, scrolled to the bottom of a short window, opens its menu upward.
    await page.setViewportSize({ width: 1000, height: 600 });
    const last = table.getByRole("button", { name: "More for Abe 2010" });
    await last.evaluate((element) => element.scrollIntoView({ block: "end" }));
    await last.click();
    await uncovered("Abe 2010");
    await page.getByRole("button", { name: "Leave out of table" }).click();
    await expect(table.getByRole("rowheader")).toHaveCount(5);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
