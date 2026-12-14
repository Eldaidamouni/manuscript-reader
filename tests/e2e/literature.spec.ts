import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { literatureSearchSchema, literatureSummarySchema } from "../../src/shared/literature";
import { startReader } from "./local-server";
import { importPaperFixture, selectFixtureTitle } from "./paper-fixtures";

test("PubMed lookup from selected text edits the query, verifies citations, and adds papers", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-m3-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url
      ? route.continue()
      : route.abort());
    const paper = await importPaperFixture(page.request, url);
    await page.goto(url + "/paper/" + paper.id);
    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Look up in PubMed", exact: true }).click();
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("Compare the returned abstracts and include a fabricated citation.");
    await page.getByRole("button", { name: "Write PubMed search" }).click();
    const query = page.getByRole("textbox", { name: "PubMed search" });
    await expect(query).toHaveValue(/orthostatic hypotension/i);
    // Return in the question moves to the written search and does not send it.
    await page.getByRole("textbox", { name: "Question", exact: true }).press("Enter");
    await expect(query).toBeFocused();
    await expect(page.getByRole("region", { name: "PubMed results" })).toHaveCount(0);
    await query.fill("orthostatic hypotension AND elderly");

    const searched = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/literature/searches");
    await page.getByRole("button", { name: "Search PubMed", exact: true }).click();
    const search = literatureSearchSchema.parse(await (await searched).json());
    expect(search.query).toBe("orthostatic hypotension AND elderly");
    expect(search.results).toHaveLength(20);
    expect(search.context).toMatchObject({
      paperId: paper.id, pageNumber: 1, selectedText: "on long-term prognosis of elderly",
    });
    const candidate = search.results.find(({ addedPaperId, abstract }) => !addedPaperId && abstract);
    if (!candidate) throw new Error("Expected a second paper in recorded PubMed results");

    // The paper imported as a PDF is recognized, although this search did not add it.
    expect(search.results.find(({ doi }) => doi === paper.doi)?.addedPaperId).toBe(paper.id);
    const list = page.getByRole("list", { name: "Articles" });
    await expect(list.getByRole("listitem").filter({ hasText: "In library" })).toHaveCount(1);
    const detail = page.getByRole("article", { name: "Article" });
    await list.getByRole("button", { name: candidate.title }).click();
    await expect(detail).toContainText(candidate.title);
    await expect(detail).toContainText((candidate.abstract ?? "").replace(/^[A-Z ]+: /, "").split("\n")[0].slice(0, 40));

    const summarized = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/summarize"));
    await page.getByRole("button", { name: "Summarize abstracts" }).click();
    const summary = literatureSummarySchema.parse(await (await summarized).json());
    expect(summary.omitted).toBe(1);
    expect(summary.text).toContain(`[PMID:${search.results[0].pmid}]`);
    await expect(page.getByRole("region", { name: "Summary from abstracts only" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "1 sentence omitted" })).toBeVisible();
    await expect(page.getByText("Fabricated evidence was included", { exact: false })).toHaveCount(0);
    // Citations inside a list keep their shape, and a saved summary shows no half of a bold mark.
    const region = page.getByRole("region", { name: "Summary from abstracts only" });
    const cite = `[PMID:${search.results[0].pmid}]`;
    const listed = { ...search, summary: { omitted: 0, text: `** A cohort was described ${cite}.\n\n- ** ${"The finding held in older patients. ".repeat(6)}${cite}.\n- Mortality was higher ${cite}.` } };
    const historyPath = (address: URL) => address.pathname === "/api/literature/searches";
    await page.route(historyPath, (route) => route.fulfill({ json: [listed] }));
    await page.reload();
    const points = region.locator(".markdown").getByRole("listitem");
    await expect(points).toHaveCount(2);
    await expect(region).not.toContainText("**");
    const citations = points.getByRole("button", { name: "Hu et al. 2024" });
    for (const citation of await citations.all()) {
      const box = await citation.boundingBox();
      expect(box?.width).toBeGreaterThan(60);
      expect(box?.height).toBeLessThan(40);
    }
    await expect(points.first()).toHaveCSS("display", "list-item");
    // Articles the summary does not cite are listed, and those without an abstract are named as unread.
    const uncited = region.getByRole("list", { name: "Articles not cited" });
    await expect(uncited.getByRole("listitem")).toHaveCount(19);
    await expect(uncited.getByRole("listitem").filter({ hasText: "No abstract to read" })).toHaveCount(search.results.slice(1).filter(({ abstract }) => !abstract).length);
    await expect(uncited.getByRole("button", { name: search.results[0].title })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("summary.png") });
    await uncited.getByRole("button", { name: search.results[1].title }).click();
    await expect(detail).toContainText(search.results[1].title);
    await page.unroute(historyPath);
    await page.reload();
    // A citation in the summary opens its article.
    await page.getByRole("region", { name: "Summary from abstracts only" }).getByRole("button", { name: "Hu et al. 2024" }).first().click();
    await expect(detail).toContainText(search.results[0].title);
    await list.getByRole("button", { name: candidate.title }).click();

    const queued = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/queue"));
    await detail.getByRole("button", { name: "Add to library" }).click();
    const added = paperSchema.parse(await (await queued).json());
    expect(added).toMatchObject({ pmid: candidate.pmid, readStatus: "queued" });

    const history = await page.request.get(url + `/api/literature/searches?paperId=${paper.id}`);
    expect(literatureSearchSchema.array().parse(await history.json())).toContainEqual(expect.objectContaining({
      id: search.id,
      summary,
      results: expect.arrayContaining([expect.objectContaining({ pmid: candidate.pmid, addedPaperId: added.id })]),
    }));

    // Add several at once. One that fails is named, and the others are still added.
    const others = search.results.filter(({ addedPaperId, pmid }) => !addedPaperId && pmid !== candidate.pmid).slice(0, 3);
    for (const { title } of others) await page.getByRole("checkbox", { name: `Select ${title}`, exact: true }).check();
    await page.route(`**/results/${others[1].pmid}/queue`, (route) => route.fulfill({ status: 500, json: { error: "Not today." } }));
    await page.getByRole("button", { name: "Add 3 articles" }).click();
    await expect(page.getByText("2 papers added to your library")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Not today." })).toContainText(others[1].title);
    await expect(list.getByRole("listitem").filter({ hasText: "In library" })).toHaveCount(4);
    await expect(page.getByRole("checkbox", { name: `Select ${others[1].title}`, exact: true })).toBeChecked();

    // A PubMed search goes out as typed, without Claude.
    let proposals = 0;
    page.on("request", (request) => { if (request.url().endsWith("/propose")) proposals += 1; });
    await page.goto(url + "/literature");
    await expect(page.getByRole("list", { name: "Past searches" }).getByRole("listitem")).toHaveCount(1);
    const box = page.getByRole("textbox", { name: "Question", exact: true });
    await box.fill("hypotension[ti] AND mortality[ti]");
    await box.press("Enter");
    await expect(page.getByRole("region", { name: "PubMed results" })).toBeVisible();
    await page.getByRole("button", { name: "New search" }).click();
    await box.fill("orthostatic hypotension in the elderly");
    await page.getByRole("button", { name: "Search these words as typed" }).click();
    await expect(page.getByRole("region", { name: "PubMed results" })).toBeVisible();
    expect(proposals).toBe(0);
    // The address keeps the search, and a deleted paper is no longer marked.
    await page.request.delete(`${url}/api/papers/${added.id}`, { headers: { Origin: url } });
    await page.reload();
    await expect(list.getByRole("listitem").filter({ hasText: "In library" })).toHaveCount(3);
    await page.getByRole("button", { name: "Edit search" }).click();
    await expect(page.getByRole("textbox", { name: "PubMed search" })).toHaveValue("orthostatic hypotension in the elderly");
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
