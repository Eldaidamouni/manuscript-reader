import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, noteSchema } from "../../src/shared/library";
import {
  draftVersionSchema, outlineNodeSchema, paperSummarySchema, projectDetailsSchema, projectExportSchema,
  placementSchema, projectAnswerSchema,

} from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("build an outline, confirm evidence, preserve a draft version, and export cited Word", async ({ page }, info) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m5-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url
      ? route.continue()
      : route.abort());
    const paper = await importPaperFixture(page.request, url);
    const paperUrl = url + "/api/papers/" + paper.id;
    const highlight = libraryHighlightSchema.parse(await (await page.request.post(paperUrl + "/highlights", {
      data: { kind: "text", pageNumber: 5, color: "yellow", quote: "all-cause mortality", rects: [{ left: 0.1, top: 0.6, right: 0.4, bottom: 0.62 }] },
    })).json());
    const noteResponse = await page.request.post(paperUrl + "/notes", {
      data: { noteType: "paper", sectionHint: "results", highlightId: highlight.id, bodyMd: "The assigned evidence describes follow-up." },
    });
    const note = noteSchema.parse(await noteResponse.json());

    await page.goto(url + "/paper/" + paper.id);
    await page.getByRole("tab", { name: "Summary", exact: true }).click();
    await page.getByRole("button", { name: "Suggest from paper", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Study design", exact: true })).toHaveValue("retrospective cohort study");
    const quotes = page.getByRole("region", { name: "Structured summary" }).getByRole("group").first();
    await expect(quotes).toContainText("retrospective cohort study");
    await expect(quotes.getByRole("button", { name: "Page 1", exact: true })).toBeVisible();
    const confirm = page.waitForResponse((response) =>
      response.request().method() === "PUT" && response.url() === paperUrl + "/summary");
    await page.getByRole("button", { name: "Confirm Study design", exact: true }).click();
    expect(paperSummarySchema.parse(await (await confirm).json()).fields.studyDesign?.status).toBe("confirmed");

    await page.goto(url + "/projects");
    await page.getByRole("button", { name: "New project" }).click();
    await page.getByRole("textbox", { name: "Project name" }).fill("Reader manuscript fixture");
    const created = page.waitForURL(/\/projects\/[A-Z0-9]{26}$/);
    await page.getByRole("button", { name: "Create project" }).click();
    await created;
    const projectUrl = url + "/api" + new URL(page.url()).pathname;
    const project = projectDetailsSchema.parse(await (await page.request.get(projectUrl)).json());
    expect(project.name).toBe("Reader manuscript fixture");
    await page.getByRole("button", { name: "Add from library" }).click();
    await page.getByRole("dialog").getByRole("checkbox", { name: paper.title }).check();
    const papersSaved = page.waitForResponse((response) =>
      response.request().method() === "PUT" && response.url() === projectUrl + "/papers");
    await page.getByRole("dialog").getByRole("button", { name: "Add paper", exact: true }).click();
    expect((await papersSaved).ok()).toBe(true);
    await expect(page.getByRole("region", { name: "Project papers" }).getByRole("link", { name: paper.title })).toBeVisible();

    const tabs = page.getByRole("navigation", { name: "Project", exact: true });
    await tabs.getByRole("link", { name: "Evidence table" }).click();
    await expect(page.getByRole("table").getByRole("button", { name: /^Design, .*confirmed: retrospective cohort study/ })).toBeVisible();
    await tabs.getByRole("link", { name: "Write" }).click();
    await expect(page).toHaveURL(/\?tab=write$/);

    async function addNode(title: string, section: string) {
      await page.getByRole("listitem", { name: section, exact: true }).getByRole("button", { name: "Add point" }).click();
      const outlineTitle = page.getByRole("textbox", { name: "Outline title" });
      await outlineTitle.fill(title);
      const createdNode = page.waitForResponse((response) =>
        response.request().method() === "POST" && response.url() === projectUrl + "/outline");
      await outlineTitle.press("Enter");
      const node = outlineNodeSchema.parse(await (await createdNode).json());
      await expect(page.getByRole("heading", { name: title, level: 2 })).toBeVisible();
      return node;
    }
    await page.getByRole("button", { name: "Use standard sections" }).click();
    const outline = page.getByRole("region", { name: "Outline" });
    for (const title of ["Introduction", "Methods", "Results", "Discussion"]) {
      await expect(outline.getByRole("button", { name: title, exact: true })).toBeVisible();
    }
    await expect(page.getByRole("button", { name: "Use standard sections" })).toHaveCount(0);
    const sections = projectDetailsSchema.parse(await (await page.request.get(projectUrl)).json()).nodes;
    expect(sections.map(({ title }) => title)).toEqual(["Introduction", "Methods", "Results", "Discussion"]);
    const point = await addNode("Cohort follow-up", "Results");
    expect(point.parentId).toBe(sections[2].id);
    const nodeUrl = projectUrl + "/outline/" + point.id;
    const proposal = await page.request.post(projectUrl + "/suggest-placement");
    expect(placementSchema.array().parse(await proposal.json()))
      .toContainEqual({ noteId: note.id, nodeId: point.id });
    const asked = await page.request.post(projectUrl + "/ask", { data: { question: "What evidence is in the notes?" } });
    const projectAnswer = projectAnswerSchema.parse(await asked.json());
    expect(projectAnswer).toMatchObject({ issues: [] });
    expect(projectAnswer.text).toContain(`[note:${note.id}]`);
    await page.getByRole("button", { name: "Cohort follow-up", exact: true }).click();
    const assigned = page.waitForResponse((response) =>
      response.request().method() === "PUT" && response.url() === nodeUrl + "/notes");
    await page.getByRole("complementary", { name: "Project notes" })
      .getByRole("button", { name: "Assign to point", exact: true }).click();
    expect(outlineNodeSchema.parse(await (await assigned).json()).noteIds).toEqual([note.id]);

    function waitForDraft() {
      return page.waitForResponse((response) =>
        response.request().method() === "POST" && response.url() === nodeUrl + "/draft");
    }
    const firstDraft = waitForDraft();
    await page.getByRole("button", { name: "Draft paragraph", exact: true }).click();
    const draft = outlineNodeSchema.parse(await (await firstDraft).json());
    expect(draft.draftMd).toContain("[@");
    expect(draft.issues).toEqual([]);

    const edited = "The follow-up was 987654 years [@unassigned-fixture].";
    const draftEditor = page.getByRole("textbox", { name: "Draft text" });
    await expect(draftEditor).toHaveAttribute("contenteditable", "true");
    await draftEditor.fill(edited);
    const editDone = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url() === nodeUrl);
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    const checked = outlineNodeSchema.parse(await (await editDone).json());
    expect(checked.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "unknown-citekey", text: "unassigned-fixture" }),
      expect.objectContaining({ code: "unsupported-number", text: "987654" }),
    ]));

    await page.getByRole("button", { name: "Draft paragraph", exact: true }).click();
    const replace = waitForDraft();
    await page.getByRole("button", { name: "Replace draft", exact: true }).click();
    const replacement = outlineNodeSchema.parse(await (await replace).json());
    expect(replacement.issues).toEqual([]);
    const history = await page.request.get(nodeUrl + "/versions");
    expect(draftVersionSchema.array().parse(await history.json())).toContainEqual(expect.objectContaining({ draftMd: edited }));

    await page.getByRole("button", { name: "Draft versions" }).click();
    await page.getByRole("dialog").getByText("Version 2").click();
    await expect(page.getByRole("dialog")).toContainText("987654");
    await page.getByRole("button", { name: "Close" }).click();

    // The answer saved earlier is on its own tab, and Back returns to writing.
    await tabs.getByRole("link", { name: "Ask AI" }).click();
    await expect(page.getByRole("article").filter({ hasText: "What evidence is in the notes?" })).toContainText("source note");
    await expect(page.getByRole("link", { name: "source note" }).first()).toHaveAttribute("href", `/paper/${paper.id}?highlight=${highlight.id}`);
    await page.goBack();
    await expect(draftEditor).toContainText(replacement.draftMd.slice(0, 20));

    await page.getByRole("button", { name: "Export", exact: true }).click();
    const exported = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url() === projectUrl + "/export");
    await page.getByRole("button", { name: "Export draft", exact: true }).click();
    const bundle = projectExportSchema.parse(await (await exported).json());
    expect(bundle).toMatchObject({ warning: null, files: ["draft.md", "references.bib", "draft.docx"] });
    await expect(page.getByRole("link", { name: "Word document" })).toBeVisible();
    const word = await page.request.get(projectUrl + `/exports/${bundle.id}/draft.docx`);
    const bytes = await word.body();
    expect(word.status()).toBe(200);
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    await writeFile(info.outputPath("draft.docx"), bytes);
    const current = projectDetailsSchema.parse(await (await page.request.get(projectUrl)).json());
    expect(current.nodes.find(({ id }) => id === point.id)?.draftMd).toBe(replacement.draftMd);

    // Removing a paper whose note is in the outline asks first, and can be declined.
    await page.getByRole("button", { name: "Close" }).click();
    await tabs.getByRole("link", { name: /^Papers/ }).click();
    const remove = page.getByRole("button", { name: `Remove ${paper.title} from project` });
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("1 note from it"); void dialog.dismiss(); });
    await remove.click();
    await expect(remove).toBeVisible();
    page.once("dialog", (dialog) => void dialog.accept());
    await remove.click();
    await expect(page.getByRole("heading", { name: "No papers yet" })).toBeVisible();
    const emptied = projectDetailsSchema.parse(await (await page.request.get(projectUrl)).json());
    expect(emptied.papers).toEqual([]);
    expect(emptied.nodes.find(({ id }) => id === point.id)).toMatchObject({ noteIds: [], draftMd: replacement.draftMd });
    expect((await page.request.get(paperUrl)).ok()).toBe(true);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
