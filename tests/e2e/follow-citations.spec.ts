import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { projectDetailsSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

test("follow a project's citations: counts, Show all, and Add once (M82)", async ({ page }, info) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-citations-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LITERATURE_PROVIDER: "fake", REFERENCES_PROVIDER: "fake", LLM_PROVIDER: "fake" });
    const { url } = reader;
    const post = async (path: string, data: unknown) => (await page.request.post(url + path, { headers: { Origin: url }, data })).json();
    const project = projectSchema.parse(await post("/api/projects", { name: "Review", targetJournal: null, cslStyle: "ama" }));
    // The three project works of the OpenAlex fixtures, by DOI.
    const ids = [];
    for (const n of [1, 2, 3]) {
      ids.push(paperSchema.parse(await post("/api/references", {
        title: `Project study ${n}`, authors: [`Cara Cole${n}`], journal: "Heart", year: 2020 + n, doi: `10.5555/reader.project.${n}`, pmid: null, pmcid: null, abstract: null,
      })).id);
    }
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers: { Origin: url }, data: { paperIds: ids } });

    await page.goto(`${url}/projects/${project.id}?tab=papers`);
    await page.getByRole("button", { name: "Find articles" }).click();
    await page.getByRole("radio", { name: "Follow citations" }).check();
    await expect(page.getByText("It sends each paper’s DOI or PMID, nothing else. Claude is used only if you ask it to rank them.")).toBeVisible();
    await page.getByRole("button", { name: "Find what these 3 papers cite" }).click();

    const list = page.getByRole("list", { name: "Papers cited by this project's papers" });
    await expect(page.getByRole("status").filter({ hasText: "cited by 2 or more" })).toContainText("4 papers are cited by 2 or more of your 3 papers.", { timeout: 15_000 });
    // The third paper cites the first: a paper of the project, left out.
    await expect(page.getByRole("status").filter({ hasText: "cited by 2 or more" })).toContainText("already in this project are left out (1)");
    await expect(list.getByRole("listitem")).toHaveCount(4);
    await expect(list.getByRole("listitem").first()).toContainText("Cited by 3 of 3");
    // A paper without a PMID or DOI cannot be added.
    const bare = list.getByRole("listitem").filter({ hasText: "No PubMed or DOI record" });
    await expect(bare).toHaveCount(1);
    await expect(bare.getByRole("button", { name: "Add" })).toHaveCount(0);

    // Papers cited once are under Show all.
    await page.getByRole("button", { name: /Show all \(\d+ more, each cited once\)/ }).click();
    await expect(list.getByRole("listitem")).toHaveCount(6);
    await page.getByRole("button", { name: "Show only papers cited more than once" }).click();
    await expect(list.getByRole("listitem")).toHaveCount(4);

    await page.screenshot({ path: info.outputPath("follow-citations-wide.png"), fullPage: true });
    await page.setViewportSize({ width: 760, height: 900 });
    await page.screenshot({ path: info.outputPath("follow-citations-760.png"), fullPage: true });
    // Rank by fit: the question is the owner's to type; the price is on the button.
    const ask = page.getByRole("textbox", { name: "Rank by fit to" });
    await ask.fill("Does troponin predict heart failure?");
    await page.getByRole("button", { name: /^Rank \d+ papers? by fit \(about \$/ }).click();
    await expect(page.getByRole("textbox", { name: "Ranked by fit to" })).toHaveValue("Does troponin predict heart failure?", { timeout: 15_000 });
    await expect(list.getByRole("listitem").first()).toContainText("Strong fit");
    await expect(list).not.toContainText("Cited by 9 of the project's papers.");
    await page.screenshot({ path: info.outputPath("follow-citations-ranked-760.png"), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: info.outputPath("follow-citations-ranked-wide.png"), fullPage: true });
    const beta = list.getByRole("listitem").filter({ hasText: "Beta fixture trial of blood pressure targets" });
    await beta.getByRole("button", { name: "Add" }).click();
    await expect(beta).toContainText("In this project");
    await expect(beta.getByRole("button", { name: "Add" })).toHaveCount(0);
    const details = projectDetailsSchema.parse(await (await page.request.get(`${url}/api/projects/${project.id}`)).json());
    expect(details.papers.filter(({ title }) => title === "Beta fixture trial of blood pressure targets")).toHaveLength(1);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
