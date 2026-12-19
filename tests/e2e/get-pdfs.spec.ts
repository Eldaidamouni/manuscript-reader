import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { projectSchema } from "../../src/shared/projects";
import { textPdf } from "../unit/text-pdf";
import { startReader } from "./local-server";

test("Get PDFs opens each paper in the browser and adds the PDFs saved to Downloads, asking about any it can't match", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-get-pdfs-e2e-"));
  // Never the owner's Downloads: the test's own folder.
  const downloads = join(dir, "Downloads");
  await mkdir(downloads);
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(join(dir, "data"), { LLM_PROVIDER: "fake", READER_DOWNLOADS_DIR: downloads });
    const { url } = reader;
    const headers = { Origin: url };
    const reference = async (title: string, author: string, year: number, doi: string | null) => paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title, authors: [author], journal: null, year, doi, pmid: null, pmcid: null, abstract: "A short abstract.",
    } })).json());
    const hu = await reference("Effect of orthostatic hypotension on long-term prognosis", "Jiaman Hu", 2024, "10.3389/fcvm.2024.1342379");
    const zed = await reference("A trial of a new drug", "Ann Zed", 2020, "10.5555/zed.1");
    const lee = await reference("A cohort of older adults", "Mia Lee", 2018, "10.5555/lee.3");
    await reference("Notes from a meeting", "Bo Yi", 2019, null).then(async (yi) => {
      const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
      await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [hu.id, zed.id, lee.id, yi.id] } });
      await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    });
    // Paid papers open through the library. The test answers for the library's site.
    await page.context().route("https://proxy.example.edu/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>Library</p>" }));
    const dialog = page.getByRole("dialog", { name: "Get PDFs" });

    // Without a library link, a paper that isn't free says how to open it.
    await page.getByRole("button", { name: "Get PDFs" }).click();
    await expect(dialog.getByRole("status")).toHaveText("Added 0 of 4.");
    await expect(dialog).toContainText("Not free. Add your library link in Settings to open it through your library.");
    await expect(dialog).toContainText("No DOI to look it up. Use Add PDF in the table.");
    await dialog.getByRole("button", { name: "Done" }).click();
    expect((await page.request.put(url + "/api/settings/library-link", { headers, data: { prefix: "https://proxy.example.edu/login?url=" } })).ok()).toBe(true);
    await page.reload();

    await page.getByRole("button", { name: "Get PDFs" }).click();
    const opening = page.waitForEvent("popup");
    await dialog.getByRole("button", { name: "Open next: Hu 2024" }).click();
    const popup = await opening;
    await popup.waitForLoadState();
    expect(popup.url()).toBe("https://proxy.example.edu/login?url=https://doi.org/10.3389/fcvm.2024.1342379");
    await popup.close();
    // The browser saves the PDF; its DOI matches, so it is added by itself.
    await writeFile(join(downloads, "hu.pdf"), await readFile("tests/fixtures/cardiology.pdf"));
    await expect(dialog.getByRole("status")).toHaveText("Added 1 of 4.");
    await expect(dialog.getByRole("listitem").filter({ hasText: "Hu 2024" })).toContainText("Added");

    // A PDF with no DOI is not added until the owner says which paper it is.
    const next = page.waitForEvent("popup");
    await dialog.getByRole("button", { name: "Open next: Zed 2020" }).click();
    await (await next).close();
    await writeFile(join(downloads, "zed.pdf"), textPdf(["A trial of a new drug", "Results for 31 people."]));
    await expect(dialog).toContainText("zed.pdf arrived, but Reader found no DOI in it.");
    await expect(dialog.getByRole("status")).toHaveText("Added 1 of 4.");
    await dialog.getByRole("button", { name: "Add to Zed 2020" }).click();
    await expect(dialog.getByRole("status")).toHaveText("Added 2 of 4.");

    // An author manuscript is added and labelled, here and in the table and the reader.
    await writeFile(join(downloads, "lee.pdf"), textPdf(["HHS Public Access", "Author manuscript", "A cohort of older adults", "doi:10.5555/lee.3"]));
    await expect(dialog.getByRole("listitem").filter({ hasText: "Lee 2018" })).toContainText("Added · Accepted manuscript");
    await dialog.getByRole("button", { name: "Done" }).click();
    const table = page.getByRole("table");
    await expect(table.getByRole("rowheader").filter({ hasText: "Lee 2018" })).toContainText("Accepted manuscript");
    await expect(table.getByRole("rowheader").filter({ hasText: "Hu 2024" })).not.toContainText("Add PDF");
    await page.goto(`${url}/paper/${lee.id}`);
    await expect(page.getByText("Accepted manuscript: its page numbers differ from the journal’s.")).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a LibKey link typed in Settings opens the paper on LibKey by its bare DOI (M64)", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-libkey-e2e-"));
  const downloads = join(dir, "Downloads");
  await mkdir(downloads);
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(join(dir, "data"), { LLM_PROVIDER: "fake", READER_DOWNLOADS_DIR: downloads });
    const { url } = reader;
    const headers = { Origin: url };
    const zed = paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title: "A trial of a new drug", authors: ["Ann Zed"], journal: null, year: 2020, doi: "10.5555/zed.1", pmid: null, pmcid: null, abstract: "A short abstract.",
    } })).json());
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [zed.id] } });
    await page.context().route("https://libkey.io/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>LibKey</p>" }));

    await page.goto(`${url}/settings?tab=literature`);
    await page.getByRole("textbox", { name: "Library link" }).fill("https://libkey.io/libraries/123/{doi}");
    await page.getByRole("button", { name: "Save link" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();

    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    await page.getByRole("button", { name: "Get PDFs" }).click();
    const opening = page.waitForEvent("popup");
    await page.getByRole("dialog", { name: "Get PDFs" }).getByRole("button", { name: "Open next: Zed 2020" }).click();
    const popup = await opening;
    await popup.waitForLoadState();
    expect(popup.url()).toBe("https://libkey.io/libraries/123/10.5555/zed.1");
    await popup.close();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the paper menu and the Add button name the same waiting paper, after the last-opened paper was added (M65)", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-get-pdfs-menu-e2e-"));
  const downloads = join(dir, "Downloads");
  await mkdir(downloads);
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(join(dir, "data"), { LLM_PROVIDER: "fake", READER_DOWNLOADS_DIR: downloads });
    const { url } = reader;
    const headers = { Origin: url };
    const reference = async (title: string, author: string, year: number, doi: string) => paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title, authors: [author], journal: null, year, doi, pmid: null, pmcid: null, abstract: "A short abstract.",
    } })).json());
    const papers = [
      await reference("A trial of a new drug", "Ann Zed", 2020, "10.5555/zed.1"),
      await reference("A cohort of older adults", "Mia Lee", 2018, "10.5555/lee.3"),
      await reference("A registry of heart failure", "Bo Yi", 2016, "10.5555/yi.4"),
    ];
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: papers.map(({ id }) => id) } });
    await page.context().route("https://doi.org/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>Publisher</p>" }));
    expect((await page.request.put(url + "/api/settings/library-link", { headers, data: { prefix: "https://doi.org/" } })).ok()).toBe(true);
    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    await page.getByRole("button", { name: "Get PDFs" }).click();
    const dialog = page.getByRole("dialog", { name: "Get PDFs" });

    // Zed is opened and its PDF arrives; then a PDF without a DOI arrives.
    const opening = page.waitForEvent("popup");
    await dialog.getByRole("button", { name: "Open next: Zed 2020" }).click();
    await (await opening).close();
    await writeFile(join(downloads, "zed.pdf"), textPdf(["A trial of a new drug", "doi:10.5555/zed.1"]));
    await expect(dialog.getByRole("status")).toHaveText("Added 1 of 3.");
    // The browser saves Zed again, stamped differently: nothing to ask about.
    await writeFile(join(downloads, "zed (1).pdf"), textPdf(["A trial of a new drug", "doi:10.5555/zed.1", "Downloaded again"]));
    await writeFile(join(downloads, "scan.pdf"), textPdf(["A registry of heart failure", "Results for 31 people."]));
    await expect(dialog).toContainText("scan.pdf arrived, but Reader found no DOI in it.");
    await expect(dialog).not.toContainText("zed (1).pdf");
    const menu = dialog.getByRole("combobox", { name: "Paper for scan.pdf" });
    const chosen = await menu.locator("option:checked").textContent();
    await expect(dialog.getByRole("button", { name: `Add to ${chosen}` })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Add to Zed 2020" })).toHaveCount(0);
    await menu.selectOption({ label: "Yi 2016" });
    await dialog.getByRole("button", { name: "Add to Yi 2016" }).click();
    await expect(dialog.getByRole("status")).toHaveText("Added 2 of 3.");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Papers tab gets PDFs the same way: its button and its links open Get PDFs, which adds what the browser downloads (M66)", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-papers-get-pdfs-e2e-"));
  const downloads = join(dir, "Downloads");
  await mkdir(downloads);
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(join(dir, "data"), { LLM_PROVIDER: "fake", READER_DOWNLOADS_DIR: downloads });
    const { url } = reader;
    const headers = { Origin: url };
    const reference = async (title: string, author: string, year: number, doi: string, pmcid: string | null) => paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title, authors: [author], journal: null, year, doi, pmid: null, pmcid, abstract: "A short abstract.",
    } })).json());
    const zed = await reference("A trial of a new drug", "Ann Zed", 2020, "10.5555/zed.1", "PMC1234567");
    const lee = await reference("A cohort of older adults", "Mia Lee", 2018, "10.5555/lee.3", null);
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [zed.id, lee.id] } });
    expect((await page.request.put(url + "/api/settings/library-link", { headers, data: { prefix: "https://proxy.example.edu/login?url=" } })).ok()).toBe(true);
    await page.context().route("https://pmc.ncbi.nlm.nih.gov/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>PMC</p>" }));
    await page.context().route("https://proxy.example.edu/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>Library</p>" }));
    await page.goto(`${url}/projects/${project.id}?tab=papers`);
    const box = page.getByRole("region", { name: "Missing PDFs" });
    await expect(box).toContainText("2 papers need a PDF.");
    await expect(box).toContainText("Get PDFs opens each one in your browser and adds the PDFs you download.");
    const dialog = page.getByRole("dialog", { name: "Get PDFs" });

    // A paper's own link opens it in the browser and opens Get PDFs, which adds the PDF the browser saves.
    const opening = page.waitForEvent("popup");
    await page.getByRole("link", { name: "Get the PDF of A trial of a new drug: Free in PubMed Central" }).click();
    const popup = await opening;
    expect(popup.url()).toBe("https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/");
    await popup.close();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Open free copy: Zed 2020" })).toHaveText("Open again");
    await writeFile(join(downloads, "zed.pdf"), textPdf(["A trial of a new drug", "doi:10.5555/zed.1"]));
    await expect(dialog.getByRole("status")).toHaveText("Added 1 of 2.");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(box).toContainText("1 paper needs a PDF.");
    await expect(page.getByRole("listitem").filter({ hasText: "A trial of a new drug" })).not.toContainText("No PDF");

    // The box's button opens the same window for the rest, through the library.
    await box.getByRole("button", { name: "Get PDFs" }).click();
    const next = page.waitForEvent("popup");
    await dialog.getByRole("button", { name: "Open next: Lee 2018" }).click();
    const library = await next;
    expect(library.url()).toBe("https://proxy.example.edu/login?url=https://doi.org/10.5555/lee.3");
    await library.close();
    await writeFile(join(downloads, "lee.pdf"), textPdf(["A cohort of older adults", "doi:10.5555/lee.3"]));
    await expect(dialog.getByRole("status")).toHaveText("Added 1 of 1.");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(box).toHaveCount(0);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Get PDFs opens several papers at once, and a PDF with another DOI is added when the owner chooses, after a warning (M75)", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-get-pdfs-e2e-"));
  const downloads = join(dir, "Downloads");
  await mkdir(downloads);
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(join(dir, "data"), { LLM_PROVIDER: "fake", READER_DOWNLOADS_DIR: downloads });
    const { url } = reader;
    const headers = { Origin: url };
    const reference = async (title: string, author: string, doi: string) => paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title, authors: [author], journal: null, year: 2020, doi, pmid: null, pmcid: null, abstract: "A short abstract.",
    } })).json());
    const papers: { id: string }[] = [];
    for (const [n, author] of ["Ann Zed", "Mia Lee", "Bo Yi", "Kai Ito", "Eva Roe", "Uma Sen", "Tom Vos", "Ida Fox", "Lou Ng", "Max Orr", "Nia Poe", "Oto Qi"].entries()) papers.push(await reference(`Example study number ${n + 1}`, author, `10.5555/example.${n + 1}`));
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: papers.map(({ id }) => id) } });
    expect((await page.request.put(url + "/api/settings/library-link", { headers, data: { prefix: "https://proxy.example.edu/login?url=" } })).ok()).toBe(true);
    await page.context().route("https://proxy.example.edu/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>Library</p>" }));
    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    await page.getByRole("button", { name: "Get PDFs" }).click();
    const dialog = page.getByRole("dialog", { name: "Get PDFs" });

    // Ten at a time, in the table's order; then the two left.
    const popups: string[] = [];
    page.on("popup", (popup) => { popups.push(popup.url()); void popup.close(); });
    await dialog.getByRole("button", { name: "Open next 10" }).click();
    await expect.poll(() => popups.length).toBe(10);
    await expect(dialog.getByText("Open again", { exact: true })).toHaveCount(10);
    await dialog.getByRole("button", { name: "Open next 2" }).click();
    await expect.poll(() => popups.length).toBe(12);
    await expect(dialog.getByRole("button", { name: /^Open next/ })).toHaveCount(0);

    // A print copy with another DOI: Reader says which DOI it read and adds it when the owner chooses.
    await writeFile(join(downloads, "print.pdf"), textPdf(["Example study number 1", "doi:10.5555/print.1"]));
    await expect(dialog).toContainText("print.pdf arrived with DOI 10.5555/print.1, which is not the DOI of any paper here. Check its title before you add it.");
    await dialog.getByRole("combobox", { name: "Paper for print.pdf" }).selectOption({ label: "Zed 2020" });
    await dialog.getByRole("button", { name: "Add to Zed 2020" }).click();
    await expect(dialog.getByRole("status")).toHaveText("Added 1 of 12.");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Done" }).click();

    // Attach on a paper's own page warns first, then attaches when the owner says so.
    await page.goto(`${url}/paper/${papers[1].id}`);
    await page.getByLabel("PDF or Word file").setInputFiles({ name: "lee.pdf", mimeType: "application/pdf", buffer: textPdf(["Example study number 2", "doi:10.5555/print.2"]) });
    const attach = page.getByRole("dialog", { name: "Attach PDF" });
    await attach.getByRole("button", { name: "Attach PDF" }).click();
    await expect(attach.getByRole("alert")).toHaveText("This PDF’s DOI is 10.5555/print.2, but this paper’s is 10.5555/example.2. Check that it is the same paper.");
    await attach.getByRole("button", { name: "Attach anyway" }).click();
    await expect(attach).toHaveCount(0);
    await expect.poll(async () => paperSchema.parse(await (await page.request.get(`${url}/api/papers/${papers[1].id}`)).json()).fileSha256).not.toBeNull();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
