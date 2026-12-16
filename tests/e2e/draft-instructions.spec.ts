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

test("drafts from the old outline, with the instructions that produced them, are in History to read and copy", async ({ page }, info) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m44-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    // WebKit has no clipboard permissions to grant, so record what Reader copies in both engines.
    await page.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { readerCopied: string[] }).readerCopied = copied;
      navigator.clipboard.writeText = async (text: string) => { copied.push(text); };
    });
    const fixture = await setup(page.request, url);
    // Drafted with instructions, then revised with feedback, in the old outline (Claude drafts in the page from M57).
    const drafted = outlineNodeSchema.parse(await (await page.request.post(fixture.pointUrl + "/draft", {
      data: { expectedVersion: 0, instructions },
    })).json());
    expect(drafted.draftMd).toContain("Reported values included 23.4 and 812");
    const revised = outlineNodeSchema.parse(await (await page.request.post(fixture.pointUrl + "/draft", {
      data: { expectedVersion: drafted.version, revise: true, instructions: feedback },
    })).json());
    expect(revised.draftMd).toMatch(/^In brief, reported values included 23\.4 and 812/u);

    await page.goto(fixture.page);
    const editor = page.getByRole("textbox", { name: "Manuscript text" });
    // The page holds the latest paragraph.
    await expect(editor).toContainText("In brief, reported values included 23.4 and 812");
    // Nothing of the old outline's drafting controls is left. Claude drafts and revises in the page instead (M57).
    for (const gone of ["Draft paragraph", "Revise draft", "Draft versions"]) await expect(page.getByRole("button", { name: gone, exact: true })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Instructions for Claude" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Draft a paragraph", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Revise with Claude", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "History", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "History" });
    const earlier = dialog.getByRole("region", { name: "Earlier drafts from the old outline" });
    await expect(earlier.getByRole("heading", { name: "Discordance prevalence" })).toBeVisible();
    // A case-sensitive match, so the revised "In brief, reported values…" is not taken for it.
    const first = earlier.getByRole("listitem").filter({ hasText: /Reported values included 23\.4 and 812/u });
    await expect(first).toHaveCount(1);
    await first.locator("summary").click();
    await expect(first.getByText("Instructions: " + instructions)).toBeVisible();
    await first.getByRole("button", { name: "Copy text" }).click();
    await expect(first.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { readerCopied: string[] }).readerCopied.join("\n"))).toContain("Reported values included 23.4 and 812");
    await dialog.screenshot({ path: info.outputPath("history-drafts.png") });
    // These hold one paragraph each, so they are copied, never restored over the whole page.
    await expect(earlier.getByRole("button", { name: "Restore this copy" })).toHaveCount(0);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
