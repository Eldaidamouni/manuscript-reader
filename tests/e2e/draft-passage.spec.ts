import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { libraryHighlightSchema, noteSchema } from "../../src/shared/library";
import { outlineNodeSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

const passage = "Discordance between the two measures was present in 23.4% of the 812 patients";
const uncited = [
  "The prevalence of discordance has been flagged as a useful point to include.",
  "It should be expanded once the summary fields are extracted.",
];

async function setup(request: APIRequestContext, url: string) {
  const paper = await importPaperFixture(request, url);
  const paperUrl = url + "/api/papers/" + paper.id;
  const highlight = libraryHighlightSchema.parse(await (await request.post(paperUrl + "/highlights", {
    data: { kind: "text", pageNumber: 4, color: "yellow", quote: passage, rects: [{ left: 0.1, top: 0.6, right: 0.4, bottom: 0.62 }] },
  })).json());
  const onPassage = noteSchema.parse(await (await request.post(paperUrl + "/notes", {
    data: { noteType: "highlight", highlightId: highlight.id, bodyMd: "Good point to add to intro" },
  })).json());
  const reminder = noteSchema.parse(await (await request.post(paperUrl + "/notes", {
    data: { noteType: "paper", bodyMd: "Remember to look at the methods" },
  })).json());

  const project = projectSchema.parse(await (await request.post(url + "/api/projects", {
    data: { name: "Discordance manuscript", targetJournal: "", cslStyle: "vancouver" },
  })).json());
  const api = url + "/api/projects/" + project.id;
  await request.put(api + "/papers", { data: { paperIds: [paper.id] } });
  const section = outlineNodeSchema.parse(await (await request.post(api + "/outline", { data: { title: "Introduction" } })).json());
  async function point(title: string, noteIds: string[]) {
    const node = outlineNodeSchema.parse(await (await request.post(api + "/outline", { data: { title, parentId: section.id } })).json());
    await request.put(api + "/outline/" + node.id + "/notes", { data: { noteIds } });
    return { node, url: api + "/outline/" + node.id };
  }
  return {
    page: url + "/projects/" + project.id + "?tab=write",
    prevalence: await point("Discordance prevalence", [onPassage.id]),
    methods: await point("Methods reminder", [reminder.id]),
    uncited: await point("Uncited sentences", [onPassage.id]),
  };
}

test("draft a paragraph from the highlighted passage, and refuse a point with only a reminder", async ({ page }, info) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m41-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setup(page.request, url);
    await page.goto(fixture.page);

    await page.getByRole("button", { name: "Discordance prevalence", exact: true }).click();
    const drafted = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url() === fixture.prevalence.url + "/draft");
    await page.getByRole("button", { name: "Draft paragraph", exact: true }).click();
    expect((await drafted).status()).toBe(200);
    const editor = page.getByRole("textbox", { name: "Draft text" });
    // Since M43 the fake writes in its own words, with the passage's numbers.
    await expect(editor).toContainText("Reported values included 23.4 and 812");
    await expect(page.getByRole("status").filter({ hasText: "Saved. No problems found." })).toBeVisible();
    await expect(page.getByText("Check before using")).toHaveCount(0);

    await page.getByRole("button", { name: "Methods reminder", exact: true }).click();
    const refused = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url() === fixture.methods.url + "/draft");
    await page.getByRole("button", { name: "Draft paragraph", exact: true }).click();
    expect((await refused).status()).toBe(422);
    await expect(page.getByRole("alert")).toHaveText(
      "Nothing to draft from yet. The evidence on this point states no finding. Write the finding in the note, highlight the passage in the paper and add a note to it, or confirm values on the paper's Summary tab.");
    await expect(editor).toHaveText("");
    await page.screenshot({ path: info.outputPath("nothing-to-draft.png") });
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the check list quotes each sentence that needs a citation", async ({ page }, info) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m41-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setup(page.request, url);
    const invented = ["Discordance was 31.2% in men.", "It was 31.2% in women."];
    const saved = outlineNodeSchema.parse(await (await page.request.patch(fixture.uncited.url, {
      data: { draftMd: [...uncited, ...invented].join(" ") },
    })).json());
    expect(saved.issues.map(({ code }) => code)).toEqual([
      "missing-citation", "missing-citation", "missing-citation", "unsupported-number", "missing-citation", "unsupported-number",
    ]);
    const needsCitation = (sentence: string) => `“${sentence}” This sentence needs an assigned citation.`;

    for (const width of [1440, 700]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(fixture.page);
      await page.getByRole("button", { name: "Uncited sentences", exact: true }).click();
      const issues = page.getByRole("list", { name: "Draft verification issues" }).getByRole("listitem");
      // The same invented number in two sentences is one warning.
      await expect(issues).toHaveText([
        ...uncited.map(needsCitation), needsCitation(invented[0]), "The assigned evidence does not contain 31.2.", needsCitation(invented[1]),
      ]);
      await page.locator(".project-issues").screenshot({ path: info.outputPath(`check-list-${width}.png`) });
    }

    // The quoted sentence stays readable in the dark theme.
    await page.emulateMedia({ colorScheme: "dark" });
    const sentence = page.locator(".issue-sentence").first();
    await expect.poll(() => sentence.evaluate((element) => getComputedStyle(element).color)).toBe("rgb(231, 233, 238)");
    await page.locator(".project-issues").screenshot({ path: info.outputPath("check-list-dark.png") });
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
