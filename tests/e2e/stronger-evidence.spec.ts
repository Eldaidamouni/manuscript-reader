import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { manuscriptSchema, projectDetailsSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

async function addReference(request: APIRequestContext, url: string, metadata: Record<string, unknown>) {
  const response = await request.post(url + "/api/references", {
    data: { authors: ["Author, Ann"], journal: "Heart", year: 2019, doi: null, pmid: null, pmcid: null, abstract: null, ...metadata },
  });
  expect(response.ok()).toBe(true);
  return paperSchema.parse(await response.json());
}

const sentence = "Orthostatic hypotension was linked to higher mortality, HR 1.32 (95% CI 1.10-1.58)";
/** A sentence of the owner's own Results that cites a paper: it stays on this computer. */
const ownResult = "Orthostatic hypotension was more common in women than in men, unlike earlier reports";

test("find stronger evidence for a cited sentence: the library first, then PubMed, and the page stays as it was", async ({ page }, info) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m60-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const { request } = page;

    const source = await addReference(request, url, { title: "Orthostatic hypotension in a small clinic", authors: ["Source, Sam"], year: 2015 });
    const uncited = await addReference(request, url, { title: "Orthostatic hypotension and mortality in older adults", year: 2020 });
    const elsewhere = await addReference(request, url, { title: "Orthostatic hypotension and falls", year: 2018 });
    const pooled = await addReference(request, url, {
      title: "Blood pressure on standing", year: 2022,
      abstract: "We pooled twelve cohorts and found that orthostatic hypotension predicted mortality.",
    });
    await addReference(request, url, { title: "Bone density in athletes" });
    const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Standing blood pressure", cslStyle: "ama" } })).json());
    const api = `${url}/api/projects/${project.id}`;
    expect((await request.put(api + "/papers", { data: { paperIds: [source.id, uncited.id, elsewhere.id] } })).ok()).toBe(true);
    expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
    const key = async (id: string) => paperSchema.parse(await (await request.get(url + "/api/papers/" + id)).json()).citekey as string;
    const markdown = `## Introduction\n\nFalls are common in older adults.\n\n${sentence} [@${await key(source.id)}].\n\nFalls lead to fractures [@${await key(elsewhere.id)}].\n\n## Methods\n\n## Results\n\n${ownResult} [@${await key(source.id)}].\n\n## Discussion\n`;
    const folded = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
    expect((await request.put(api + "/manuscript", { data: { markdown, expectedVersion: folded.version } })).ok()).toBe(true);
    const before = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());

    await page.goto(`${url}/projects/${project.id}?tab=write`);
    const editor = page.getByRole("textbox", { name: "Manuscript text" });
    await expect(editor).toHaveAttribute("contenteditable", "true");
    const find = page.getByRole("button", { name: "Find stronger evidence" });
    // Only a sentence that cites a paper has the entry.
    await editor.locator(".cm-line", { hasText: "Falls are common" }).click();
    await page.keyboard.press("End");
    await expect(find).toBeDisabled();
    await editor.locator(".cm-line", { hasText: "Orthostatic hypotension was linked" }).click();
    await page.keyboard.press("End");
    await expect(find).toBeEnabled();
    await find.click();

    const panel = page.getByRole("complementary", { name: "Stronger evidence" });
    await expect(panel).toContainText(sentence);
    await expect(page.getByRole("complementary", { name: "Project notes" })).toHaveCount(0);

    // The library first, at no cost: the cited paper is left out, papers without a PDF are found by their abstract.
    const library = panel.getByRole("list", { name: "Papers in your library" });
    const row = (title: string) => library.getByRole("listitem").filter({ hasText: title });
    await expect(row("Blood pressure on standing")).toContainText("orthostatic hypotension");
    await expect(row("Orthostatic hypotension and mortality in older adults")).toContainText("In this project");
    await expect(row("Orthostatic hypotension and falls")).toContainText("Cited in your text");
    await expect(row("Orthostatic hypotension in a small clinic")).toHaveCount(0);
    await expect(row("Bone density in athletes")).toHaveCount(0);
    const details = async () => projectDetailsSchema.parse(await (await request.get(api)).json());
    await row("Blood pressure on standing").getByRole("button", { name: "Add to project" }).click();
    await expect(row("Blood pressure on standing")).toContainText("In this project");
    expect((await details()).papers.map(({ id }) => id)).toContain(pooled.id);

    // Then PubMed, on request: the search is shown, holds none of the owner's numbers, and can be edited.
    await panel.getByRole("button", { name: "Also search PubMed" }).click();
    const query = panel.getByRole("textbox", { name: "PubMed search" });
    await expect(query).toHaveValue(/Orthostatic hypotension was linked to higher mortality/u);
    const written = await query.inputValue();
    for (const number of ["1.32", "1.10", "1.58", "95", "@"]) expect(written).not.toContain(number);
    const edited = "orthostatic hypotension AND mortality AND cohort";
    await query.fill(edited);
    // A search PubMed has nothing for says so, and costs nothing.
    await query.fill("nothing matches this");
    await panel.getByRole("button", { name: "Search PubMed" }).click();
    await expect(panel.getByRole("alert")).toHaveText("PubMed has no other study for this search. Try a broader search.");
    await query.fill(edited);
    await expect(panel.getByRole("alert")).toHaveCount(0);
    // The offline PubMed records carry no publication types, so two are given here, to see the labels.
    await page.route(api + "/stronger/pubmed", async (route) => {
      const response = await route.fetch();
      const body = await response.json() as { results: { publicationTypes: string[] }[] };
      body.results[0].publicationTypes = ["Journal Article", "Meta-Analysis"];
      body.results[1].publicationTypes = ["Randomized Controlled Trial"];
      await route.fulfill({ response, json: body });
    });
    const searched = page.waitForRequest((sent) => sent.method() === "POST" && sent.url() === api + "/stronger/pubmed");
    await panel.getByRole("button", { name: "Search PubMed" }).click();
    expect((await searched).postDataJSON()).toMatchObject({ query: edited });

    const studies = panel.getByRole("list", { name: "Stronger studies from PubMed" }).getByRole("listitem");
    await expect(studies).toHaveCount(5);
    await expect(studies.nth(0).locator(".stronger-design")).toHaveText("Meta-analysis");
    await expect(studies.nth(1).locator(".stronger-design")).toHaveText("Randomized trial");
    await expect(studies.nth(2).locator(".stronger-design")).toHaveCount(0);
    // An invented PMID is dropped, and a reason naming a number its abstract does not have is not shown.
    await expect(panel.getByText("987654")).toHaveCount(0);
    await expect(panel.locator('a[href*="999999999"]')).toHaveCount(0);
    await expect(studies.first().getByRole("link")).toHaveAttribute("href", /^https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/\d+\/$/u);
    await expect(panel.getByRole("checkbox", { name: /Let Claude read the papers you add/u })).toBeChecked();
    const title = (await studies.first().getByRole("link").textContent()) ?? "";
    await studies.first().getByRole("button", { name: "Add to project" }).click();
    await expect(studies.first()).toContainText("In this project");
    const added = (await details()).papers.find((paper) => paper.title === title);
    expect(added?.aiPolicy).toBe("cloud_ok");
    await panel.screenshot({ path: info.outputPath("stronger-evidence.png") });
    await page.locator(".project-write").screenshot({ path: info.outputPath("write-with-panel.png") });

    // Nothing above wrote to the page.
    const after = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
    expect(after.markdown).toBe(before.markdown);
    expect(after.version).toBe(before.version);

    // Typing in the search, closing the panel and opening it again keep the studies Claude chose.
    await query.press("End");
    await query.type(" AND adults");
    await expect(studies).toHaveCount(5);
    await panel.getByRole("button", { name: "Close" }).click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole("complementary", { name: "Project notes" })).toBeVisible();
    await find.click();
    await expect(query).toHaveValue(edited + " AND adults");
    await expect(studies).toHaveCount(5);
    await expect(studies.first()).toContainText("In this project");

    // A cited sentence of the owner's Results: the library list is free, and the paid steps say why they send nothing.
    const usage = async () => ((await (await request.get(url + "/api/usage")).json()) as { recent: unknown[] }).recent.length;
    const calls = await usage();
    await editor.locator(".cm-line", { hasText: "more common in women" }).click();
    await page.keyboard.press("End");
    await expect(find).toBeEnabled();
    await find.click();
    await expect(panel).toContainText(ownResult);
    await expect(panel.getByRole("list", { name: "Papers in your library" })).toBeVisible();
    await panel.getByRole("button", { name: "Also search PubMed" }).click();
    await expect(panel.getByRole("alert")).toHaveText("This sentence describes your own study, so Reader sends it to Claude only with your permission.");
    await expect(panel.getByRole("textbox", { name: "PubMed search" })).toHaveCount(0);
    expect(await usage()).toBe(calls);
    // The panel asks in place, with the same words as everywhere else, and goes on after a yes.
    await expect(panel).toContainText("Claude may read your Methods and Results to help write. They are sent to your AI provider.");
    await panel.getByRole("button", { name: "Allow and continue" }).click();
    await expect(panel.getByRole("textbox", { name: "PubMed search" })).toBeVisible();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    expect(((await (await request.get(api + "/own-text-consent")).json()) as { allowed: boolean }).allowed).toBe(true);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("on a long page the entry and the panel are in view for a sentence far down, at laptop and narrow widths", async ({ page }, info) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m60-long-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const { request } = page;
    const source = await addReference(request, url, { title: "Orthostatic hypotension in a small clinic", authors: ["Source, Sam"], year: 2015 });
    await addReference(request, url, { title: "Orthostatic hypotension and mortality in older adults", year: 2020 });
    const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Long page", cslStyle: "ama" } })).json());
    const api = `${url}/api/projects/${project.id}`;
    expect((await request.put(api + "/papers", { data: { paperIds: [source.id] } })).ok()).toBe(true);
    expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
    const sourceKey = paperSchema.parse(await (await request.get(url + "/api/papers/" + source.id)).json()).citekey as string;
    const filler = Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1} says something about falls.`).join("\n\n");
    const folded = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
    const markdown = `## Introduction\n\n${filler}\n\n## Discussion\n\nLast of all, ${sentence} [@${sourceKey}].\n`;
    expect((await request.put(api + "/manuscript", { data: { markdown, expectedVersion: folded.version } })).ok()).toBe(true);

    for (const size of [{ width: 1400, height: 800 }, { width: 1100, height: 800 }]) {
      await page.setViewportSize(size);
      await page.goto(`${url}/projects/${project.id}?tab=write`);
      const editor = page.getByRole("textbox", { name: "Manuscript text" });
      await expect(editor).toHaveAttribute("contenteditable", "true");
      // The editor draws only the lines in view, so the keyboard goes to the end of the page.
      await editor.locator(".cm-line").first().click();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("End");
      await expect(editor.locator(".cm-line", { hasText: "Last of all" })).toBeInViewport();
      const find = page.getByRole("button", { name: "Find stronger evidence" });
      await expect(find).toBeEnabled();
      await expect(find).toBeInViewport();
      await find.click();
      const panel = page.getByRole("complementary", { name: "Stronger evidence" });
      await expect(panel.getByRole("heading", { name: "Stronger evidence" })).toBeInViewport();
      await expect(panel.getByRole("list", { name: "Papers in your library" })).toContainText("Orthostatic hypotension and mortality in older adults");
      await page.screenshot({ path: info.outputPath(`long-page-${size.width}.png`) });
    }
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
