import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { projectReferencesSchema } from "../../src/shared/citations";
import { paperSchema } from "../../src/shared/library";
import { outlineNodeSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

async function addReference(request: APIRequestContext, url: string, metadata: Record<string, unknown>) {
  const response = await request.post(url + "/api/references", {
    data: { authors: ["Reader Fixture Group"], journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null, ...metadata },
  });
  expect(response.ok()).toBe(true);
  return paperSchema.parse(await response.json());
}

test("Complete reference details fills volume, issue and pages, and says what it filled", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m52-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LITERATURE_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const request = page.request;
    // Added by hand, so they start without the details: one with a PMID, one with only a DOI, one with neither.
    const record = await addReference(request, url, {
      title: "Offline fixture record 01 with inline markup & escaped text", journal: "Offline fixture journal", year: 2023, pmid: "900000000001",
    });
    const beta = await addReference(request, url, {
      title: "Beta fixture trial of blood pressure targets", authors: ["Beta, Bob"], journal: "Offline Fixture Circulation", year: 2021,
      doi: "10.5555/reader.fixture.beta",
    });
    const bare = await addReference(request, url, { title: "Unpublished fixture manuscript", year: 2022 });
    const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Details fixture", cslStyle: "ama" } })).json());
    const route = url + "/api/projects/" + project.id;
    expect((await request.put(route + "/papers", { data: { paperIds: [record.id, beta.id, bare.id] } })).ok()).toBe(true);
    expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
    const key = async (id: string) => paperSchema.parse(await (await request.get(url + "/api/papers/" + id)).json()).citekey;
    const [recordKey, betaKey, bareKey] = [await key(record.id), await key(beta.id), await key(bare.id)];
    const section = outlineNodeSchema.parse(await (await request.post(route + "/outline", { data: { title: "Introduction" } })).json());
    expect((await request.patch(route + "/outline/" + section.id, {
      data: { draftMd: `First [@${recordKey}]. Second [@${betaKey}]. Third [@${bareKey}].` },
    })).ok()).toBe(true);

    await page.goto(url + `/projects/${project.id}?tab=write`);
    const references = page.getByRole("region", { name: "Cited references" });
    const numbered = references.getByRole("list", { name: "Numbered references" }).getByRole("listitem");
    await expect(numbered).toHaveText([/Offline fixture journal\. Published online 2023\./, /Offline Fixture Circulation\. Published online 2021\./, /2022/]);

    const complete = references.getByRole("button", { name: "Complete reference details" });
    await complete.click();
    await expect(references.getByText("Filled 8 details in 2 papers.")).toBeVisible();
    await expect(references.getByRole("list", { name: "Details filled" }).getByRole("listitem")).toHaveText([
      "Offline fixture record 01 with inline markup & escaped text: volume, issue, pages and journal abbreviation",
      "Beta fixture trial of blood pressure targets: volume, issue, pages and journal abbreviation",
    ]);
    await expect(references.getByRole("list", { name: "Details not filled" }).getByRole("listitem"))
      .toHaveText(["Unpublished fixture manuscript: no PMID or DOI to look up"]);
    await expect(numbered).toHaveText([
      /Offline Fixture J\. 2023;9\(3\):e014567\.$/,
      /Offline Fixture Circ\. 2021;143\(12\):1180-1189\. doi:10\.5555\/reader\.fixture\.beta$/,
      /2022/,
    ]);
    await expect(numbered.nth(0).locator("i")).toHaveText("Offline Fixture J");
    // Pandoc wrote that list, not the plain fallback, which prints the same AMA entries.
    expect(projectReferencesSchema.parse(await (await request.get(route + "/references")).json()).formatter).toBe("pandoc");

    // Only the four details changed; the title and the citation key are as they were.
    const stored = paperSchema.parse(await (await request.get(url + "/api/papers/" + record.id)).json());
    expect(stored).toMatchObject({ volume: "9", issue: "3", pages: "e014567", journalAbbrev: "Offline Fixture J", title: record.title, citekey: recordKey });

    // A second run fills nothing; the paper with no identifier is why, so it does not say the list is complete.
    await complete.click();
    await expect(references.getByText("Nothing was filled.")).toBeVisible();
    await expect(references.getByText("Nothing new to fill.")).toHaveCount(0);
    await expect(references.getByRole("list", { name: "Details not filled" }).getByRole("listitem"))
      .toHaveText(["Unpublished fixture manuscript: no PMID or DOI to look up"]);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
