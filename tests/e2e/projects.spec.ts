import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, noteSchema, paperSchema } from "../../src/shared/library";
import {
  manuscriptSchema, paperSummarySchema, projectAnswerSchema, projectDetailsSchema, projectExportSchema,
} from "../../src/shared/projects";
import { checkRows } from "./check-rows";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("confirm evidence, write the manuscript as one page with its checks, and export cited Word", async ({ page }, info) => {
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
    const asked = await page.request.post(projectUrl + "/ask", { data: { question: "What evidence is in the notes?" } });
    const projectAnswer = projectAnswerSchema.parse(await asked.json());
    expect(projectAnswer).toMatchObject({ issues: [] });
    expect(projectAnswer.text).toContain(`[note:${note.id}]`);

    // Write is one page with the four headings; the project's notes are beside it to read.
    await tabs.getByRole("link", { name: "Write" }).click();
    await expect(page).toHaveURL(/\?tab=write$/);
    const editor = page.getByRole("textbox", { name: "Manuscript text" });
    await expect(editor).toHaveAttribute("contenteditable", "true");
    for (const title of ["Introduction", "Methods", "Results", "Discussion"]) {
      await expect(editor.locator(".cm-md-heading", { hasText: title })).toBeVisible();
    }
    await expect(page.getByRole("complementary", { name: "Project notes" })).toContainText("The assigned evidence describes follow-up.");
    await expect(page.getByRole("button", { name: "Assign to point" })).toHaveCount(0);
    // Citing needs the paper's key; the reference export gives it one.
    expect((await page.request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
    const key = paperSchema.parse(await (await page.request.get(paperUrl)).json()).citekey;
    expect(key).toBeTruthy();

    const manuscriptUrl = projectUrl + "/manuscript";
    // Discussion is about the literature, so its numbers are checked against the cited papers (Results is the author's own).
    await editor.locator(".cm-line", { hasText: "Discussion" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const invented = `The follow-up was 987654 years [@${key}].`;
    await page.keyboard.type(invented);
    const saved = page.getByRole("status").filter({ hasText: /^Saved$/u });
    await expect(saved).toBeVisible();
    // A number that is not in the cited paper's evidence is listed under Checks.
    await expect.poll(() => checkRows(page)).toEqual([`“${invented}” The cited papers' evidence does not contain 987654.`]);
    // Rewritten without it, the check goes. One Backspace takes the whole citation, the space before it included.
    const presses = invented.length - ` [@${key}]`.length + 1;
    for (let index = 0; index < presses; index += 1) await page.keyboard.press("Backspace");
    await page.keyboard.type(`The cohort was followed over time [@${key}].`);
    await expect(saved).toBeVisible();
    await expect(page.getByRole("region", { name: "Checks" })).toHaveCount(0);
    const stored = manuscriptSchema.parse(await (await page.request.get(manuscriptUrl)).json());
    expect(stored.markdown).toContain(`## Discussion\n\nThe cohort was followed over time [@${key}].`);
    expect(stored.issues).toEqual([]);

    // The answer saved earlier is on its own tab, and Back returns to the page as it was.
    await tabs.getByRole("link", { name: "Ask AI" }).click();
    await expect(page.getByRole("article").filter({ hasText: "What evidence is in the notes?" })).toContainText("source note");
    await expect(page.getByRole("link", { name: "source note" }).first()).toHaveAttribute("href", `/paper/${paper.id}?highlight=${highlight.id}`);
    await page.goBack();
    await expect(editor).toContainText("The cohort was followed over time");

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
    expect(word.headers()["content-disposition"]).toContain("Reader manuscript fixture.docx");
    await writeFile(info.outputPath("draft.docx"), bytes);
    const markdown = await (await page.request.get(projectUrl + `/exports/${bundle.id}/draft.md`)).text();
    expect(markdown).toContain("# Reader manuscript fixture");
    expect(markdown).toContain("The cohort was followed over time");

    // Removing the cited paper asks first; once confirmed the text stays and its citation has no number.
    await page.getByRole("button", { name: "Close" }).click();
    await tabs.getByRole("link", { name: /^Papers/ }).click();
    await page.getByRole("button", { name: `Remove ${paper.title} from project` }).click();
    const ask = page.getByRole("dialog", { name: "Remove a cited paper?" });
    await expect(ask).toContainText("Cited once in Write.");
    await ask.getByRole("button", { name: "Remove anyway" }).click();
    await expect(page.getByRole("heading", { name: "No papers yet" })).toBeVisible();
    const emptied = projectDetailsSchema.parse(await (await page.request.get(projectUrl)).json());
    expect(emptied.papers).toEqual([]);
    expect(manuscriptSchema.parse(await (await page.request.get(manuscriptUrl)).json()).markdown).toBe(stored.markdown);
    expect((await page.request.get(paperUrl)).ok()).toBe(true);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
