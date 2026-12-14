import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { projectDetailsSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

const pdf = async (name: string) => ({ name, mimeType: "application/pdf", buffer: await readFile(new URL("../fixtures/" + name, import.meta.url)) });

test("find articles for a project, keep the best, add them, and complete the missing PDFs", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-finder-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const create = async (name: string) => projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name, targetJournal: null, cslStyle: "ama" } })).json()).id;
    const details = async (id: string) => projectDetailsSchema.parse(await (await page.request.get(`${url}/api/projects/${id}`)).json());
    const id = await create("Orthostatic hypotension and death");
    await page.goto(`${url}/projects/${id}`);
    await page.getByRole("button", { name: "Find articles" }).click();
    const topic = page.getByRole("textbox", { name: "What is it about?" });
    await expect(topic).toHaveValue("Orthostatic hypotension and death");
    await page.getByRole("button", { name: "Write PubMed search" }).click();
    const query = page.getByRole("textbox", { name: "PubMed search" });
    await expect(query).toHaveValue("orthostatic hypotension AND prognosis");
    await expect(page.getByText("PubMed has 20 articles for this search.")).toBeVisible();
    // A changed search is counted again before it can be used.
    await query.fill("nothing matches this");
    await expect(page.getByRole("button", { name: "Count articles" })).toBeVisible();
    await query.press("Tab");
    await expect(page.getByText("PubMed has 0 articles for this search.")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Find the best/ })).toBeDisabled();
    await query.fill("orthostatic hypotension");
    await query.press("Tab");
    const wanted = page.getByRole("spinbutton", { name: "Number of articles" });
    await wanted.fill("60");
    await expect(page.getByText("Choose 1 to 50.")).toBeVisible();
    await wanted.fill("4");
    await page.getByRole("button", { name: "Find the best 4" }).click();

    const list = page.getByRole("list", { name: "Suggested articles" });
    await expect(list.getByRole("listitem")).toHaveCount(4);
    await expect(list.getByText("It studies the same exposure and outcome.")).toHaveCount(3);
    // One reason named a number that its abstract does not contain.
    await expect(page.getByText("987654")).toHaveCount(0);
    // The list is kept for later.
    await page.reload();
    await page.getByRole("button", { name: "Find articles" }).click();
    await expect(list.getByRole("listitem")).toHaveCount(4);
    await list.getByRole("checkbox").nth(3).uncheck();
    await page.getByRole("button", { name: "Add 3 articles" }).click();
    await expect(page.getByText("3 articles added to this project")).toBeVisible();
    // The free copy arrives by itself.
    const missing = page.getByRole("region", { name: "Missing PDFs" });
    await expect(missing).toContainText("2 papers need a PDF. Reader found 1 free copy.");
    await expect(page.getByText("No PDF", { exact: true })).toHaveCount(2);
    await expect(page.getByRole("link", { name: /Open in PubMed$/ })).toHaveCount(2);
    expect((await details(id)).papers.map(({ aiPolicy }) => aiPolicy)).toEqual(["cloud_ok", "cloud_ok", "cloud_ok"]);
    await page.getByRole("button", { name: "Find articles" }).click();
    await expect(list.getByText("In this project")).toHaveCount(3);
    await page.getByRole("button", { name: "Change search" }).click();
    await expect(query).toHaveValue("orthostatic hypotension");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(list).toBeVisible();

    // A PDF downloaded by hand finds its article. Another paper's file is named as a stranger.
    await page.request.delete(`${url}/api/papers/${(await details(id)).papers.find(({ fileSha256 }) => fileSha256)?.id}`, { headers });
    for (const { id: paperId } of await (await page.request.get(url + "/api/deleted")).json().then((all: { papers: { id: string }[] }) => all.papers)) await page.request.delete(`${url}/api/deleted/papers/${paperId}`, { headers });
    const second = await create("By hand");
    const reference = await (await page.request.post(url + "/api/references", { headers, data: {
      title: "Orthostatic hypotension in stable coronary disease", authors: ["Jiaman Hu"], journal: null, year: 2024, doi: "10.3389/fcvm.2024.1342379", pmid: null, pmcid: "PMC10864443", abstract: null,
    } })).json() as { id: string };
    await page.request.put(`${url}/api/projects/${second}/papers`, { headers, data: { paperIds: [reference.id] } });
    await page.goto(`${url}/projects/${second}?tab=papers`);
    await expect(missing).toContainText("1 paper needs a PDF.");
    await expect(page.getByRole("link", { name: /^Get the PDF of/ })).toHaveAttribute("href", "https://pmc.ncbi.nlm.nih.gov/articles/PMC10864443/");
    await page.request.patch(`${url}/api/papers/${reference.id}`, { headers, data: { aiPolicy: "cloud_ok" } });
    const dialog = page.getByRole("dialog");
    await page.getByLabel("PDFs for this project").setInputFiles(await pdf("cardiology.pdf"));
    await expect(dialog.getByRole("button", { name: "Add 1 PDF" })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    // A drop beside the box, on the list itself, is matched too.
    const files = (await Promise.all(["cardiology.pdf", "scanned.pdf"].map(pdf))).map(({ name, buffer }) => ({ name, data: buffer.toString("base64") }));
    const transfer = await page.evaluateHandle((list) => {
      const data = new DataTransfer();
      for (const file of list) data.items.add(new File([Uint8Array.from(atob(file.data), (character) => character.charCodeAt(0))], file.name, { type: "application/pdf" }));
      return data;
    }, files);
    await page.getByRole("link", { name: "Orthostatic hypotension in stable coronary disease", exact: true }).dispatchEvent("drop", { dataTransfer: transfer });
    await expect(dialog).toHaveCount(1);
    await dialog.getByRole("button", { name: "Add 2 PDFs" }).click();
    await expect(dialog.getByRole("listitem").first()).toContainText("PDF added");
    await expect(dialog.getByRole("listitem").nth(1)).toContainText("doesn’t match an article in this project");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(missing).toHaveCount(0);
    const { papers } = await details(second);
    expect(papers).toHaveLength(1);
    expect(papers[0]).toMatchObject({ id: reference.id, pageCount: 11, aiPolicy: "cloud_ok" });
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
