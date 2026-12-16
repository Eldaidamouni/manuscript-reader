import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { manuscriptSchema, manuscriptVersionSchema, manuscriptVersionSummarySchema, ownTextConsentSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

const sections = fileURLToPath(new URL("../fixtures/word/sections.docx", import.meta.url));
const notWord = fileURLToPath(new URL("../fixtures/word/pixel.png", import.meta.url));

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-m58-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

/** A project with one cited paper, a page with text in Introduction and Methods, and the address of its Write tab. */
async function setUp(request: APIRequestContext, url: string) {
  const added = await request.post(url + "/api/references", {
    data: { title: "Alpha cohort", authors: ["Alpha, Ann"], journal: "JAHA", year: 2020, doi: null, pmid: null, pmcid: null, abstract: null },
  });
  const alpha = paperSchema.parse(await added.json());
  const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Heart study", cslStyle: "ama" } })).json());
  const api = url + "/api/projects/" + project.id;
  expect((await request.put(api + "/papers", { data: { paperIds: [alpha.id] } })).ok()).toBe(true);
  expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
  const key = paperSchema.parse(await (await request.get(url + "/api/papers/" + alpha.id)).json()).citekey as string;
  const current = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
  const page = `## Introduction\n\nRisk rises with age [@${key}].\n\n## Methods\n\nAn old method.\n\n## Results\n\n## Discussion\n`;
  expect((await request.put(api + "/manuscript", { data: { markdown: page, expectedVersion: current.version } })).ok()).toBe(true);
  return { project, api, page, write: url + `/projects/${project.id}?tab=write` };
}

const manuscript = async (request: APIRequestContext, api: string) => manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
const consent = async (request: APIRequestContext, api: string) => ownTextConsentSchema.parse(await (await request.get(api + "/own-text-consent")).json());
const editorOf = (page: Page) => page.getByRole("textbox", { name: "Manuscript text" });
const savedOf = (page: Page) => page.getByRole("status").filter({ hasText: /^Saved$/u });

test("Add from Word: preview each part, replace with a copy in History, undo, the consent question once, and the Edit project switch", async ({ page }, info) => {
  test.setTimeout(90_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toContainText("An old method.");

    await page.getByRole("button", { name: "Add from Word" }).click();
    const dialog = page.getByRole("dialog", { name: "Add from Word" });
    await expect(dialog).toContainText("Reader converts the file on this Mac.");

    // A file that is not a Word file is refused in plain words.
    await dialog.getByLabel("Word file").setInputFiles({ name: "notes.docx", mimeType: "application/octet-stream", buffer: Buffer.from("not a word file") });
    await expect(dialog.getByRole("alert")).toHaveText("Choose a Word file (.docx).");

    await dialog.getByLabel("Word file").setInputFiles(sections);
    const parts = dialog.getByRole("list", { name: "Parts of the file" }).getByRole("listitem");
    await expect(parts).toHaveCount(3);
    await expect(parts.nth(0)).toContainText("Methods");
    await expect(parts.nth(0)).toContainText("We enrolled several placeholder volunteers.");
    await expect(parts.nth(0).getByLabel("Goes to")).toHaveValue("section:1");
    await expect(parts.nth(1).getByLabel("Goes to")).toHaveValue("section:2");
    await expect(parts.nth(2)).toContainText("Tables");
    // Tables follows Results, so it stays with the owner's study as a part of Results.
    await expect(parts.nth(2).getByLabel("Goes to")).toHaveValue("section:2");
    await expect(parts.nth(0)).toContainText("Numbered citations 12, 3, 4, 1 and 2 are marked as unlinked references and listed in Checks.");
    await expect(parts.nth(0)).toContainText("Mass per area in kg/m² was noted");
    await expect(dialog).toContainText("1 picture is left out.");
    await expect(dialog).toContainText("The file's own reference list (2 entries) is left out, so Word gets one References list.");
    await expect(dialog).toContainText("Methods has text now. A copy of the whole page is kept in History first.");
    await expect(dialog.getByLabel("Replace the text under these headings")).toBeChecked();
    await dialog.screenshot({ path: info.outputPath("word-preview-1440.png") });
    await page.setViewportSize({ width: 700, height: 900 });
    await dialog.screenshot({ path: info.outputPath("word-preview-700.png") });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.emulateMedia({ colorScheme: "dark" });
    await dialog.screenshot({ path: info.outputPath("word-preview-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });

    // Tables stay out of the page this time.
    await parts.nth(2).getByLabel("Goes to").selectOption("skip");
    const written = page.waitForResponse((response) => response.request().method() === "PUT" && response.url() === fixture.api + "/manuscript");
    await dialog.getByRole("button", { name: "Replace", exact: true }).click();
    expect((await written).ok()).toBe(true);
    await expect(editor).toContainText("We enrolled several placeholder volunteers.");
    await expect(editor).toContainText("The placeholder outcome rose in group A.");
    await expect(editor).not.toContainText("An old method.");
    await expect(editor).not.toContainText("Table text after the references");
    await expect(savedOf(page)).toBeVisible();
    // The file's numbered citations are marked in the page and listed in Checks, which Export counts.
    await expect(editor).toContainText("an earlier protocol [unlinked reference 12].");
    const checks = page.getByRole("list", { name: "Manuscript checks" });
    // "agrees.[unlinked reference 3] Grouped …" is read as one sentence, so its three markers share one entry.
    await expect(checks.getByRole("listitem")).toHaveCount(2);
    await expect(checks.getByRole("listitem").nth(1)).toContainText("as well [unlinked reference 3,4] and earlier.[unlinked reference 1-3]");
    await expect(checks.getByRole("listitem").first()).toContainText("an earlier protocol [unlinked reference 12].");
    await expect(checks.getByRole("listitem").first()).toContainText("A numbered citation from the Word file, which pointed to its own reference list.");

    const saved = await manuscript(page.request, fixture.api);
    expect(saved.markdown).toContain("## Methods\n\nWe enrolled several placeholder volunteers.");
    expect(saved.markdown).toContain("### Statistical analysis");
    expect(saved.markdown).not.toContain("A placeholder title");
    expect(saved.markdown).toContain("Risk rises with age");
    const versions = manuscriptVersionSummarySchema.array().parse(await (await page.request.get(fixture.api + "/manuscript/versions")).json());
    expect(versions[0].reason).toBe("before-upload");
    const copy = manuscriptVersionSchema.parse(await (await page.request.get(fixture.api + "/manuscript/versions/" + versions[0].id)).json());
    expect(copy.markdown).toBe(fixture.page);

    // The consent question, once for this project.
    await expect(dialog).toContainText("Added to the page. A copy of the page from before is in History.");
    await expect(dialog).toContainText("Claude may read your Methods and Results to help write. They are sent to your AI provider.");
    await dialog.screenshot({ path: info.outputPath("word-consent.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await dialog.screenshot({ path: info.outputPath("word-consent-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    expect(await consent(page.request, fixture.api)).toEqual({ allowed: false, provider: "fake", answeredAt: null });
    await dialog.getByRole("button", { name: "Allow" }).click();
    await expect(dialog).toContainText("Claude may read your Methods and Results in this project. You can turn this off in Edit project.");
    expect((await consent(page.request, fixture.api)).allowed).toBe(true);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);

    await page.getByRole("button", { name: "History" }).click();
    const history = page.getByRole("dialog", { name: "History" });
    await expect(history.getByRole("list", { name: "Copies of the page" }).getByRole("listitem").first()).toContainText("Before adding from Word");
    await history.getByRole("button", { name: "Close" }).click();

    // Undo takes the upload back, and that is saved too.
    await editor.locator(".cm-line", { hasText: "We enrolled several" }).click();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor).toContainText("An old method.");
    await expect(editor).not.toContainText("We enrolled several placeholder volunteers.");
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toBe(fixture.page);

    // A second upload adds below and does not ask again.
    await page.getByRole("button", { name: "Add from Word" }).click();
    await dialog.getByLabel("Word file").setInputFiles(sections);
    await expect(parts).toHaveCount(3);
    await parts.nth(1).getByLabel("Goes to").selectOption("skip");
    await parts.nth(2).getByLabel("Goes to").selectOption("skip");
    await dialog.getByLabel("Add below the text already there").check();
    await expect(dialog).not.toContainText("has text now");
    await dialog.getByRole("button", { name: "Add below", exact: true }).click();
    await expect(dialog).toContainText("Added to the page.");
    await expect(dialog).not.toContainText("They are sent to your AI provider.");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(editor).toContainText("An old method.");
    await expect(editor).toContainText("We enrolled several placeholder volunteers.");
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown)
      .toContain("## Methods\n\nAn old method.\n\nWe enrolled several placeholder volunteers.");

    // The Edit project switch.
    await page.getByRole("button", { name: "Edit project" }).click();
    const edit = page.getByRole("dialog", { name: "Edit project" });
    const allow = edit.getByRole("checkbox", { name: "Claude may read your Methods and Results" });
    await expect(allow).toBeChecked();
    await edit.screenshot({ path: info.outputPath("edit-project.png") });
    const answered = page.waitForResponse((response) => response.request().method() === "PUT" && response.url() === fixture.api + "/own-text-consent");
    await allow.uncheck();
    expect((await answered).ok()).toBe(true);
    await expect(allow).not.toBeChecked();
    expect((await consent(page.request, fixture.api)).allowed).toBe(false);
    await edit.getByRole("button", { name: "Close" }).click();

    // Export: "<Project name>.docx" with the page's sections and one References list.
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const exportDialog = page.getByRole("dialog", { name: "Export" });
    await exportDialog.getByRole("button", { name: "Export draft" }).click();
    const download = page.waitForEvent("download");
    await exportDialog.getByRole("link", { name: "Word document" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("Heart study.docx");
    const saveTo = info.outputPath("Heart study.docx");
    await file.saveAs(saveTo);
    const xml = execFileSync("unzip", ["-p", saveTo, "word/document.xml"], { encoding: "utf8" });
    expect(xml).toContain("We enrolled several placeholder volunteers.");
    expect([...xml.matchAll(/<w:t(?:\s[^>]*)?>References<\/w:t>/gu)]).toHaveLength(1);
    expect(xml).not.toContain("A placeholder title");
  });
});

test("Add from Word writes nothing over a page changed elsewhere, and Not now is remembered", async ({ page }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.goto(fixture.write);
    await page.getByRole("button", { name: "Add from Word" }).click();
    const dialog = page.getByRole("dialog", { name: "Add from Word" });
    await dialog.getByLabel("Word file").setInputFiles(notWord);
    await expect(dialog.getByRole("alert")).toHaveText("Choose a Word file (.docx).");
    await dialog.getByLabel("Word file").setInputFiles(sections);
    await expect(dialog.getByRole("list", { name: "Parts of the file" }).getByRole("listitem")).toHaveCount(3);

    // The page is changed in another window while the preview is open: nothing is written, and no copy is kept.
    const current = await manuscript(page.request, fixture.api);
    const elsewhere = current.markdown.replace("An old method.", "A method typed in another window.");
    expect((await page.request.put(fixture.api + "/manuscript", { data: { markdown: elsewhere, expectedVersion: current.version } })).ok()).toBe(true);
    await dialog.getByRole("button", { name: "Replace", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("The page was changed in another window, so nothing was added. Reload the page, then add the file again.");
    expect((await manuscript(page.request, fixture.api)).markdown).toBe(elsewhere);
    const versions = manuscriptVersionSummarySchema.array().parse(await (await page.request.get(fixture.api + "/manuscript/versions")).json());
    expect(versions.map(({ reason }) => reason)).not.toContain("before-upload");
    expect(await consent(page.request, fixture.api)).toEqual({ allowed: false, provider: "fake", answeredAt: null });
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await page.reload();
    await expect(page.getByRole("textbox", { name: "Manuscript text" })).toContainText("A method typed in another window.");
    await page.getByRole("button", { name: "Add from Word" }).click();
    await dialog.getByLabel("Word file").setInputFiles(sections);
    // Leaving every part out says why nothing can be added.
    for (const index of [0, 1, 2]) await dialog.getByRole("list", { name: "Parts of the file" }).getByRole("listitem").nth(index).getByLabel("Goes to").selectOption("skip");
    await expect(dialog).toContainText("Every part is left out. Choose where at least one goes.");
    await expect(dialog.getByRole("button", { name: "Replace", exact: true })).toBeDisabled();
    await dialog.getByRole("list", { name: "Parts of the file" }).getByRole("listitem").nth(0).getByLabel("Goes to").selectOption("section:1");
    await dialog.getByRole("button", { name: "Replace", exact: true }).click();
    await dialog.getByRole("button", { name: "Not now" }).click();
    // The dialog says so once the answer is saved; only then read it back.
    await expect(dialog).toContainText("Claude will not read your Methods and Results in this project. You can allow it in Edit project.");
    const answer = await consent(page.request, fixture.api);
    expect(answer.allowed).toBe(false);
    expect(answer.answeredAt).not.toBeNull();
    await dialog.getByRole("button", { name: "Done" }).click();

    await page.getByRole("button", { name: "Edit project" }).click();
    await expect(page.getByRole("dialog", { name: "Edit project" }).getByRole("checkbox", { name: "Claude may read your Methods and Results" })).not.toBeChecked();
  });
});
