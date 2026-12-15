import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { libraryHighlightSchema, noteSchema } from "../../src/shared/library";
import { outlineNodeSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

const passage = "Discordance between the two measures was present in 23.4% of the 812 patients";
const instructions = "Lead with the prevalence, in the past tense.";
const feedback = "Shorter please";

async function setup(request: APIRequestContext, url: string) {
  const paper = await importPaperFixture(request, url);
  const paperUrl = url + "/api/papers/" + paper.id;
  const highlight = libraryHighlightSchema.parse(await (await request.post(paperUrl + "/highlights", {
    data: { kind: "text", pageNumber: 4, color: "yellow", quote: passage, rects: [{ left: 0.1, top: 0.6, right: 0.4, bottom: 0.62 }] },
  })).json());
  const note = noteSchema.parse(await (await request.post(paperUrl + "/notes", {
    data: { noteType: "highlight", highlightId: highlight.id, bodyMd: "Good point to add to intro" },
  })).json());

  const project = projectSchema.parse(await (await request.post(url + "/api/projects", {
    data: { name: "Discordance manuscript", targetJournal: "", cslStyle: "vancouver" },
  })).json());
  const api = url + "/api/projects/" + project.id;
  await request.put(api + "/papers", { data: { paperIds: [paper.id] } });
  const section = outlineNodeSchema.parse(await (await request.post(api + "/outline", { data: { title: "Introduction" } })).json());
  const point = outlineNodeSchema.parse(await (await request.post(api + "/outline", {
    data: { title: "Discordance prevalence", parentId: section.id },
  })).json());
  const pointUrl = api + "/outline/" + point.id;
  await request.put(pointUrl + "/notes", { data: { noteIds: [note.id] } });
  return { page: url + "/projects/" + project.id + "?tab=write", pointUrl };
}

test("draft with instructions, revise with feedback, and see the instructions in Draft versions", async ({ page }, info) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m44-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setup(page.request, url);
    await page.goto(fixture.page);
    await page.getByRole("button", { name: "Discordance prevalence", exact: true }).click();

    const editor = page.getByRole("textbox", { name: "Draft text" });
    const box = page.getByRole("textbox", { name: "Instructions for Claude", exact: true });
    const revise = page.getByRole("button", { name: "Revise draft", exact: true });
    const draftPosted = () => page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url() === fixture.pointUrl + "/draft");

    // With no saved draft there is nothing to revise, even with text in the box.
    await expect(box).toHaveValue("");
    await box.fill(instructions);
    await expect(revise).toBeDisabled();

    // Draft paragraph sends the box's text with a fresh draft.
    let posted = draftPosted();
    await page.getByRole("button", { name: "Draft paragraph", exact: true }).click();
    let response = await posted;
    expect(response.status()).toBe(200);
    expect(JSON.stringify(response.request().postDataJSON())).toContain(instructions);
    await expect(editor).toContainText("Reported values included 23.4 and 812");
    await expect(page.getByRole("status").filter({ hasText: "Saved. No problems found." })).toBeVisible();
    // The box keeps the instructions that produced the draft.
    await expect(box).toHaveValue(instructions);
    await expect(revise).toBeEnabled();

    // Revise draft sends the draft and the feedback, and replaces the draft without asking.
    await box.fill(feedback);
    posted = draftPosted();
    await revise.click();
    response = await posted;
    expect(response.status()).toBe(200);
    expect(JSON.stringify(response.request().postDataJSON())).toContain(feedback);
    await expect(page.getByRole("dialog", { name: "Replace draft" })).toHaveCount(0);
    await expect(editor).toHaveText(/^In brief, reported values included 23\.4 and 812/u);
    await expect(page.getByRole("status").filter({ hasText: "Saved. No problems found." })).toBeVisible();
    await expect(box).toHaveValue(feedback);
    await page.locator(".draft-editor").screenshot({ path: info.outputPath("revised.png") });

    // The earlier draft is a version, with the instructions that produced it.
    await page.getByRole("button", { name: "Draft versions", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Draft versions" });
    // A case-sensitive match, so the revised "In brief, reported values…" is not taken for it.
    const earlier = dialog.locator("details").filter({ hasText: /Reported values included 23\.4 and 812/u });
    await expect(earlier).toHaveCount(1);
    await earlier.locator("summary").click();
    await expect(earlier.getByText("Instructions: " + instructions)).toBeVisible();
    await dialog.screenshot({ path: info.outputPath("versions.png") });
    await page.keyboard.press("Escape");

    // With the draft text cleared there is nothing to revise, even though a draft is saved.
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await expect(editor).toHaveText("");
    await expect(revise).toBeDisabled();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
