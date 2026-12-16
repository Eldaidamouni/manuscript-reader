import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { noteSchema, paperSchema } from "../../src/shared/library";
import { manuscriptSchema, manuscriptVersionSummarySchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture, selectFixtureTitle } from "./paper-fixtures";

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-m57-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

async function projectWith(request: APIRequestContext, url: string, paperIds: string[], name = "Frailty project") {
  const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name, cslStyle: "ama" } })).json());
  const api = url + "/api/projects/" + project.id;
  expect((await request.put(api + "/papers", { data: { paperIds } })).ok()).toBe(true);
  return { project, api, write: url + `/projects/${project.id}?tab=write` };
}

async function note(request: APIRequestContext, url: string, paperId: string, bodyMd: string) {
  const response = await request.post(`${url}/api/papers/${paperId}/notes`, { data: { bodyMd, noteType: "paper" } });
  expect(response.ok()).toBe(true);
  return noteSchema.parse(await response.json());
}

const manuscript = async (request: APIRequestContext, api: string) => manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
const versions = async (request: APIRequestContext, api: string) =>
  manuscriptVersionSummarySchema.array().parse(await (await request.get(api + "/manuscript/versions")).json());
const editorOf = (page: Page) => page.getByRole("textbox", { name: "Manuscript text" });
const savedOf = (page: Page) => page.getByRole("status").filter({ hasText: /^Saved$/u });
const paragraphOf = (page: Page) => page.getByRole("group", { name: "Claude's paragraph" });
const revisionOf = (page: Page) => page.getByRole("group", { name: "Claude's revision" });

/** Counts the requests that would ask Claude, so a test can prove none was sent. */
function countAssist(page: Page) {
  const counts = { draft: 0, revise: 0 };
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    if (request.url().endsWith("/manuscript/draft")) counts.draft += 1;
    if (request.url().endsWith("/manuscript/revise")) counts.revise += 1;
  });
  return counts;
}

test("a note on a project paper offers a paragraph; nothing is drafted without the yes; Keep adds it and Undo takes it back", async ({ page }, info) => {
  test.setTimeout(120_000);
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    const fixture = await projectWith(page.request, url, [paper.id]);
    const counts = countAssist(page);
    const panel = page.getByRole("region", { name: "Notes", exact: true });
    const offer = panel.getByRole("region", { name: "Draft a paragraph from this note" });

    await page.goto(`${url}/paper/${paper.id}`);
    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Note", exact: true }).click();
    await expect(panel.getByRole("textbox", { name: "Note text" })).toBeFocused();
    await page.keyboard.type("Mortality was 12.5% at 5 years.");
    await expect(panel.getByText("Saved", { exact: true })).toBeVisible();
    // Nothing is asked while the note is still being written.
    await expect(offer).toHaveCount(0);
    await page.getByRole("heading", { level: 1 }).click();
    await expect(offer).toBeVisible();
    await expect(offer).toContainText("Draft a paragraph from this note?");
    await expect(offer.getByRole("combobox", { name: "Section" })).toHaveValue("Introduction");
    await panel.screenshot({ path: info.outputPath("offer.png") });
    expect(counts.draft).toBe(0);

    await offer.getByRole("combobox", { name: "Section" }).selectOption("Discussion");
    await offer.getByRole("button", { name: "Draft paragraph" }).click();
    await expect(page).toHaveURL(fixture.write);
    const block = paragraphOf(page);
    await expect(block).toContainText("Claude's paragraph for Discussion");
    await expect(block).toContainText("Reported values included 12.5 and 5");
    expect(counts.draft).toBe(1);
    // The note Claude drafted from is ticked beside the page.
    await expect(page.getByRole("checkbox", { name: "Use this note" })).toBeChecked();
    const editor = editorOf(page);
    await expect(editor.locator(".cm-line", { hasText: "Reported values" })).toHaveCount(0);
    // Waiting is not saving: the proposal is not part of the text.
    await page.waitForTimeout(1_600);
    const before = await manuscript(page.request, fixture.api);
    expect(before.version).toBe(1);
    expect(before.markdown).not.toContain("Reported values");
    await page.locator(".project-write").screenshot({ path: info.outputPath("proposal.png") });

    await block.getByRole("button", { name: "Keep" }).click();
    await expect(block).toHaveCount(0);
    await expect(editor).toContainText("Reported values included 12.5 and 5");
    await expect(savedOf(page)).toBeVisible();
    const kept = await manuscript(page.request, fixture.api);
    const key = paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).citekey;
    expect(key).toBeTruthy();
    expect(kept.markdown).toBe(`${before.markdown.trimEnd()}\n\nReported values included 12.5 and 5 [@${key}].\n`);
    expect((await versions(page.request, fixture.api)).map(({ reason }) => reason)).toContain("before-keep");
    // Once kept, the citation is numbered like every other in the page (M55), and names its paper.
    await expect(editor.locator(".cm-citation")).toHaveCount(1);
    await expect(editor.locator(".cm-citation")).toHaveAttribute("aria-label", /^Citation 1: /u);

    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor).not.toContainText("Reported values");
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toBe(before.markdown);

    // "Not now" asks nothing of Claude, and the same note is not asked about again.
    await page.goto(`${url}/paper/${paper.id}`);
    await panel.getByRole("button", { name: "Note about the whole paper" }).click();
    await expect(panel.getByRole("textbox", { name: "Note text" })).toBeFocused();
    await page.keyboard.type("Frailty predicted death in older adults.");
    await expect(panel.getByText("Saved", { exact: true })).toBeVisible();
    await page.getByRole("heading", { level: 1 }).click();
    await offer.getByRole("button", { name: "Not now" }).click();
    await expect(offer).toHaveCount(0);
    await panel.getByText("Frailty predicted death in older adults.").click();
    await expect(panel.getByRole("textbox", { name: "Note text" })).toBeFocused();
    await page.keyboard.type(" Again.");
    await expect(panel.getByText("Saved", { exact: true })).toBeVisible();
    await page.getByRole("heading", { level: 1 }).click();
    await expect(panel.getByText("Frailty predicted death in older adults. Again.")).toBeVisible();
    await expect(offer).toHaveCount(0);
    expect(counts.draft).toBe(1);
  });
});

test("ticked notes and papers beside the page: Try again with what to change, Discard leaves the text, checks and Cite in the proposal", async ({ page }, info) => {
  test.setTimeout(90_000);
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    const fixture = await projectWith(page.request, url, [paper.id]);
    await note(page.request, url, paper.id, "Mortality was 4 percent in frail adults.");
    await note(page.request, url, paper.id, "unsupported-fixture: risk rose in frail adults.");
    await note(page.request, url, paper.id, "uncited-fixture: mortality was 9 percent at one year.");
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    const start = await manuscript(page.request, fixture.api);
    const tray = page.getByRole("complementary", { name: "Project notes" });
    const claude = tray.getByRole("region", { name: "Draft with Claude" });
    const draft = claude.getByRole("button", { name: "Draft a paragraph" });
    await expect(draft).toBeDisabled();

    // The section follows the cursor.
    await editor.locator(".cm-line", { hasText: "Results" }).click();
    await expect(claude).toContainText("Writing: Results");
    await editor.locator(".cm-line", { hasText: "Introduction" }).click();
    await expect(claude).toContainText("Writing: Introduction");
    const ticks = tray.getByRole("checkbox", { name: "Use this note" });
    await ticks.nth(0).check();
    await draft.click();
    const block = paragraphOf(page);
    await expect(block).toContainText("Reported values included 4 (");
    await expect(block.locator(".cm-citation-chip")).toHaveCount(1);
    await page.locator(".project-write").screenshot({ path: info.outputPath("panel.png") });

    await block.getByRole("button", { name: "Try again" }).click();
    const change = block.getByRole("textbox", { name: "What to change (optional)" });
    await expect(change).toBeFocused();
    await page.keyboard.type("Make it shorter.");
    await block.getByRole("button", { name: "Draft again" }).click();
    await expect(block).toContainText("In brief, reported values included 4");
    await block.getByRole("button", { name: "Discard" }).click();
    await expect(block).toHaveCount(0);
    await page.waitForTimeout(1_400);
    const after = await manuscript(page.request, fixture.api);
    expect(after.markdown).toBe(start.markdown);
    expect(after.version).toBe(start.version);

    // A citation Claude was not given is flagged, and shows as unknown.
    await ticks.nth(0).uncheck();
    await ticks.nth(1).check();
    await draft.click();
    await expect(block.getByRole("list", { name: "Checks on Claude's text" })).toContainText("Citation @unassigned-fixture was not in the evidence sent to Claude.");
    await expect(block.locator('.cm-citation-chip[data-unknown="true"]')).toHaveText("(@unassigned-fixture?)");
    await block.getByRole("button", { name: "Discard" }).click();

    // An uncited sentence offers the paper Claude drafted from; nothing is cited until the click.
    await ticks.nth(1).uncheck();
    await ticks.nth(2).check();
    await draft.click();
    const checks = block.getByRole("list", { name: "Checks on Claude's text" });
    await expect(checks).toContainText("An uncited claim followed.");
    const cite = checks.getByRole("button", { name: /^Cite / });
    await expect(cite).toBeVisible();
    await cite.click();
    await expect(checks).toHaveCount(0);
    await block.getByRole("button", { name: "Keep" }).click();
    await expect(savedOf(page)).toBeVisible();
    const key = paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).citekey;
    expect((await manuscript(page.request, fixture.api)).markdown).toContain(`Reported values included 9 [@${key}]. An uncited claim followed [@${key}].`);
  });
});

test("Revise with Claude: your own sections ask permission first and are only reworded; a changed number turns Replace off", async ({ page }, info) => {
  test.setTimeout(90_000);
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    const fixture = await projectWith(page.request, url, [paper.id]);
    const counts = countAssist(page);
    const start = await manuscript(page.request, fixture.api);
    const text = "## Introduction\n\nHeart failure is common.\n\n## Methods\n\nWe enrolled 5,000 adults.\n\n## Results\n\nThe HR was 1.32.\n\n## Discussion\n";
    expect((await page.request.put(fixture.api + "/manuscript", { data: { markdown: text, expectedVersion: start.version } })).ok()).toBe(true);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    const revise = page.getByRole("button", { name: "Revise with Claude" });
    await expect(revise).toBeDisabled();

    await editor.locator(".cm-line", { hasText: "We enrolled" }).click({ clickCount: 3 });
    await page.keyboard.press("ControlOrMeta+j");
    const block = revisionOf(page);
    await expect(block).toContainText("Claude may read your Methods and Results to help write.");
    expect(counts.revise).toBe(1);
    await page.locator(".project-write").screenshot({ path: info.outputPath("consent.png") });
    await block.getByRole("button", { name: "Allow and continue" }).click();
    await expect(block).toContainText("Put simply, we enrolled 5,000 adults.");
    await expect(block).toContainText("Claude's rewording");
    await block.getByRole("button", { name: "Replace" }).click();
    await expect(editor).toContainText("Put simply, we enrolled 5,000 adults.");
    await expect(savedOf(page)).toBeVisible();
    expect((await manuscript(page.request, fixture.api)).markdown).toContain("## Methods\n\nPut simply, we enrolled 5,000 adults.\n\n## Results");
    expect((await versions(page.request, fixture.api)).map(({ reason }) => reason)).toContain("before-replace");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor).toContainText("We enrolled 5,000 adults.");
    await expect(editor).not.toContainText("Put simply");

    await editor.locator(".cm-line", { hasText: "The HR was" }).click({ clickCount: 3 });
    await expect(revise).toBeEnabled();
    await revise.click();
    await expect(block).toContainText("Put simply, the HR was 1.32.");
    await page.locator(".project-write").screenshot({ path: info.outputPath("revision.png") });
    // Editing the selected text while Claude's version waits turns Replace off; Undo turns it on again.
    await editor.locator(".cm-line", { hasText: "The HR was" }).click();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("X");
    await expect(block).toContainText("The selected text changed since you asked.");
    await expect(block.getByRole("button", { name: "Replace" })).toBeDisabled();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(block.getByRole("button", { name: "Replace" })).toBeEnabled();
    await expect(block).not.toContainText("The selected text changed");
    await block.getByRole("button", { name: "Try again" }).click();
    await expect(block.getByRole("textbox", { name: "What to change (optional)" })).toBeFocused();
    await page.keyboard.type("round the numbers");
    await block.getByRole("button", { name: "Revise again" }).click();
    await expect(block).toContainText("Changed a number: 1.32 → 1.3");
    await expect(block.getByRole("button", { name: "Replace" })).toBeDisabled();
    await block.getByRole("button", { name: "Discard" }).click();
    await expect(editor).toContainText("The HR was 1.32.");

    // The permission can be taken back in Edit project.
    await page.getByRole("button", { name: "Edit project" }).click();
    const allowed = page.getByRole("checkbox", { name: "Claude may read your Methods and Results" });
    await expect(allowed).toBeChecked();
    await allowed.uncheck();
    await expect(allowed).not.toBeChecked();
    await expect(allowed).toBeEnabled();
    await page.getByRole("dialog", { name: "Edit project" }).getByRole("button", { name: "Close" }).click();
    await editor.locator(".cm-line", { hasText: "The HR was" }).click({ clickCount: 3 });
    await page.keyboard.press("ControlOrMeta+j");
    await expect(block).toContainText("Claude may read your Methods and Results to help write.");
    await block.getByRole("button", { name: "Not now" }).click();
    await expect(block).toHaveCount(0);
  });
});

test("an Ask AI answer goes to Write with citations instead of note links, and waits to be kept", async ({ page }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    const fixture = await projectWith(page.request, url, [paper.id]);
    await note(page.request, url, paper.id, "Follow-up lasted 8 years.");
    await page.goto(`${url}/projects/${fixture.project.id}?tab=ask`);
    await page.getByRole("textbox", { name: "Question" }).fill("How long was follow-up?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await page.getByRole("button", { name: "Use in Write" }).click();
    await expect(page).toHaveURL(fixture.write);
    const block = page.getByRole("group", { name: "Claude's paragraph" });
    await expect(block).toContainText("Answer from Ask AI");
    await expect(block).toContainText("A project note supplies evidence about follow-up");
    await expect(block).not.toContainText("note:");
    await expect(block.locator(".cm-citation-chip")).toHaveCount(1);
    const before = await manuscript(page.request, fixture.api);
    await block.getByRole("button", { name: "Keep" }).click();
    await expect(savedOf(page)).toBeVisible();
    const key = paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).citekey;
    expect((await manuscript(page.request, fixture.api)).markdown).toBe(`${before.markdown.trimEnd()}\n\nA project note supplies evidence about follow-up [@${key}].\n`);
  });
});
