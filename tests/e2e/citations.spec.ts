import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { manuscriptSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

async function addReference(request: APIRequestContext, url: string, metadata: Record<string, unknown>) {
  const response = await request.post(url + "/api/references", {
    data: { journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null, ...metadata },
  });
  expect(response.ok()).toBe(true);
  return paperSchema.parse(await response.json());
}

/** A project with two papers that have no citation keys yet, as most of the owner's papers. */
async function setUp(request: APIRequestContext, url: string, cslStyle: "ama" | "vancouver" = "ama") {
  const gamma = await addReference(request, url, { title: "Gamma trial", authors: ["Gamma, Gil"], journal: "Circulation", year: 2021 });
  const alpha = await addReference(request, url, { title: "Alpha cohort", authors: ["Alpha, Ann", "Beta, Bob"], journal: "JAHA", year: 2020 });
  expect(gamma.citekey).toBeNull();
  const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Numbers fixture", cslStyle } })).json());
  const api = url + "/api/projects/" + project.id;
  expect((await request.put(api + "/papers", { data: { paperIds: [gamma.id, alpha.id] } })).ok()).toBe(true);
  return { project, api, gamma, alpha, write: url + `/projects/${project.id}?tab=write` };
}

const manuscript = async (request: APIRequestContext, api: string) => manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
const editorOf = (page: Page) => page.getByRole("textbox", { name: "Manuscript text" });
const numbersOf = (page: Page) => editorOf(page).locator(".cm-citation");
const savedOf = (page: Page) => page.getByRole("status").filter({ hasText: /^Saved$/u });
const referencesOf = (page: Page) => page.getByRole("region", { name: "Cited references" })
  .getByRole("list", { name: "Numbered references" }).getByRole("listitem");

async function cite(page: Page, title: string, keys = false) {
  if (keys) await page.keyboard.press("ControlOrMeta+Shift+c");
  else await page.getByRole("button", { name: "Cite", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Cite a paper" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("searchbox").fill(title.split(" ")[0]);
  await dialog.getByRole("button", { name: new RegExp(title) }).click();
  await expect(dialog).toHaveCount(0);
}

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-m55-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("Cite puts numbered citations in the page, joins a group, and citing an earlier paper swaps the numbers", async ({ page }, info) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    // With the cursor still on a heading, Cite says where to click instead of breaking the heading.
    await page.getByRole("button", { name: "Cite", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText("Click in a sentence first, then cite.");
    await expect(page.getByRole("dialog", { name: "Cite a paper" })).toHaveCount(0);
    expect((await manuscript(page.request, fixture.api)).markdown.startsWith("## Introduction\n")).toBe(true);
    await editor.locator(".cm-line", { hasText: "Introduction" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Risk rose.");
    // ⌘⇧C opens Cite; the citation goes before the full stop.
    await cite(page, "Gamma trial", true);
    await page.keyboard.type(" Both agree.");
    await cite(page, "Alpha cohort");
    // Citing next to a number joins its group, and a paper already in it is not added again.
    await cite(page, "Gamma trial");
    await cite(page, "Gamma trial");
    await expect(numbersOf(page)).toHaveText(["1", "1,2"]);
    await expect(numbersOf(page).first()).toHaveAttribute("aria-label", "Citation 1: Gamma 2021");

    // A new first sentence citing Alpha makes Alpha number 1.
    await editor.locator(".cm-line", { hasText: "Risk rose" }).click();
    await page.keyboard.press("Home");
    await page.keyboard.type("Background. ");
    await page.keyboard.press("ArrowLeft");
    await cite(page, "Alpha cohort");
    await expect(numbersOf(page)).toHaveText(["1", "2", "1,2"]);
    await expect(savedOf(page)).toBeVisible();
    const stored = await manuscript(page.request, fixture.api);
    const key = async (id: string) => paperSchema.parse(await (await page.request.get(url + "/api/papers/" + id)).json()).citekey as string;
    const gammaKey = await key(fixture.gamma.id);
    const alphaKey = await key(fixture.alpha.id);
    expect(stored.markdown).toContain(`Background [@${alphaKey}]. Risk rose [@${gammaKey}]. Both agree [@${alphaKey}; @${gammaKey}].`);
    // The picker's citations are project papers, so no check complains.
    expect(stored.issues.filter(({ code }) => code === "not-in-project")).toEqual([]);
    await expect(referencesOf(page)).toHaveText([/^1\.\s*Alpha A, Beta B\./, /^2\.\s*Gamma G\./]);
    // The number is raised, and the space before it is hidden.
    await expect(editor.locator(".cm-line", { hasText: "Background" })).toContainText("Background1. Risk rose2.");
    await page.locator(".manuscript-sheet").screenshot({ path: info.outputPath("numbers-ama.png") });

    // "Show citation keys" shows the text as stored.
    await page.getByRole("checkbox", { name: "Show citation keys" }).check();
    await expect(editor).toContainText(`Background [@${alphaKey}].`);
    await expect(numbersOf(page)).toHaveCount(0);
    await page.getByRole("checkbox", { name: "Show citation keys" }).uncheck();
    await expect(numbersOf(page)).toHaveCount(3);

    // Vancouver shows the number in parentheses after a space.
    await page.getByRole("button", { name: "Edit project" }).click();
    await page.getByRole("dialog").getByRole("combobox", { name: /citation style/i }).selectOption("vancouver");
    await page.getByRole("dialog").getByRole("button", { name: /^Save/ }).click();
    await expect(numbersOf(page)).toHaveText(["(1)", "(2)", "(1,2)"]);
    await expect(editor.locator(".cm-line", { hasText: "Background" })).toContainText("Background (1). Risk rose (2).");
    await page.setViewportSize({ width: 760, height: 900 });
    await page.screenshot({ path: info.outputPath("numbers-vancouver-760.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await numbersOf(page).nth(2).click();
    await expect(page.getByRole("dialog", { name: "Citation" })).toBeVisible();
    await page.screenshot({ path: info.outputPath("choices-dark-760.png") });
  });
});

test("one Backspace removes a citation and its reference, ⌘Z brings both back, and a number offers its paper", async ({ page }, info) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    const keys = await (await page.request.post(fixture.api + "/citekeys", { data: { paperIds: [fixture.gamma.id, fixture.alpha.id] } })).json() as { citekeys: { paperId: string; citekey: string }[] };
    const keyOf = (id: string) => keys.citekeys.find(({ paperId }) => paperId === id)?.citekey as string;
    const gammaKey = keyOf(fixture.gamma.id);
    const alphaKey = keyOf(fixture.alpha.id);
    const current = await manuscript(page.request, fixture.api);
    expect((await page.request.put(fixture.api + "/manuscript", {
      data: { markdown: `## Introduction\n\nRisk rose [@${gammaKey}].\n\nOthers agree [@${alphaKey}].\n`, expectedVersion: current.version },
    })).ok()).toBe(true);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(numbersOf(page)).toHaveText(["1", "2"]);
    await expect(referencesOf(page)).toHaveText([/^1\.\s*Gamma G\./, /^2\.\s*Alpha A, Beta B\./]);

    // After the full stop, Left moves before it; one Backspace takes the whole citation and Gamma leaves References.
    await editor.locator(".cm-line", { hasText: "Risk rose" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await expect(editor.locator(".cm-line", { hasText: "Risk rose" })).toHaveText("Risk rose.");
    await expect(numbersOf(page)).toHaveText(["1"]);
    await expect(savedOf(page)).toBeVisible();
    await expect(referencesOf(page)).toHaveText([/^1\.\s*Alpha A, Beta B\./]);
    expect((await manuscript(page.request, fixture.api)).markdown).toContain("Risk rose.\n");

    // ⌘Z brings back both the citation and its reference.
    await page.keyboard.press("ControlOrMeta+z");
    await expect(numbersOf(page)).toHaveText(["1", "2"]);
    await expect(savedOf(page)).toBeVisible();
    await expect(referencesOf(page)).toHaveText([/^1\.\s*Gamma G\./, /^2\.\s*Alpha A, Beta B\./]);
    expect((await manuscript(page.request, fixture.api)).markdown).toContain(`Risk rose [@${gammaKey}].`);

    // Cite Gamma next to Alpha's number: one group.
    await editor.locator(".cm-line", { hasText: "Others agree" }).click();
    await page.keyboard.press("End");
    await cite(page, "Gamma trial");
    await expect(numbersOf(page)).toHaveText(["1", "1,2"]);

    // Clicking a group lists its papers: Open paper, or Remove from this citation.
    await numbersOf(page).nth(1).click();
    const popover = page.getByRole("dialog", { name: "Citation" });
    await expect(popover).toBeVisible();
    await expect(popover.getByRole("link", { name: "Open paper" })).toHaveCount(2);
    await page.screenshot({ path: info.outputPath("citation-popover.png") });
    await popover.getByRole("listitem").filter({ hasText: "Alpha" }).getByRole("button", { name: "Remove from this citation" }).click();
    await expect(popover).toHaveCount(0);
    await expect(numbersOf(page)).toHaveText(["1", "1"]);
    await expect(savedOf(page)).toBeVisible();
    expect((await manuscript(page.request, fixture.api)).markdown).toContain(`Others agree [@${gammaKey}].`);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(numbersOf(page)).toHaveText(["1", "1,2"]);

    // In Vancouver, one Backspace also takes the space before "(1)".
    expect((await page.request.patch(fixture.api, { data: { cslStyle: "vancouver" } })).ok()).toBe(true);
    await expect(savedOf(page)).toBeVisible();
    await page.reload();
    await expect(numbersOf(page)).toHaveText(["(1)", "(1,2)"]);
    await expect(editor.locator(".cm-line", { hasText: "Risk rose" })).toHaveText("Risk rose (1).");
    await editor.locator(".cm-line", { hasText: "Risk rose" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await expect(editor.locator(".cm-line", { hasText: "Risk rose" })).toHaveText("Risk rose.");
    await expect(savedOf(page)).toBeVisible();
    expect((await manuscript(page.request, fixture.api)).markdown).toContain("Risk rose.\n");
  });
});

test("a cited paper removed from the project or deleted shows a red ? with the way back, and asks first", async ({ page }) => {
  test.setTimeout(90_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    const keys = await (await page.request.post(fixture.api + "/citekeys", { data: { paperIds: [fixture.gamma.id, fixture.alpha.id] } })).json() as { citekeys: { paperId: string; citekey: string }[] };
    const gammaKey = keys.citekeys.find(({ paperId }) => paperId === fixture.gamma.id)?.citekey as string;
    const current = await manuscript(page.request, fixture.api);
    expect((await page.request.put(fixture.api + "/manuscript", {
      data: { markdown: `## Introduction\n\nRisk rose [@${gammaKey}]. Again [@${gammaKey}].\n`, expectedVersion: current.version },
    })).ok()).toBe(true);

    // Removing it from the project asks first, with the count.
    await page.goto(url + `/projects/${fixture.project.id}?tab=papers`);
    await page.getByRole("button", { name: "Remove Gamma trial from project" }).click();
    const ask = page.getByRole("dialog", { name: "Remove a cited paper?" });
    await expect(ask).toContainText("Cited 2 times in Write");
    await ask.getByRole("button", { name: "Keep" }).click();
    await expect(page.getByRole("button", { name: "Remove Gamma trial from project" })).toBeVisible();
    await page.getByRole("button", { name: "Remove Gamma trial from project" }).click();
    await ask.getByRole("button", { name: "Remove anyway" }).click();
    await expect(page.getByRole("button", { name: "Remove Gamma trial from project" })).toHaveCount(0);

    await page.goto(fixture.write);
    await expect(numbersOf(page)).toHaveText(["?", "?"]);
    await expect(numbersOf(page).first()).toHaveAttribute("data-unknown", "true");
    await expect(numbersOf(page).first()).toHaveAttribute("aria-label", `Citation: ${gammaKey} is not a paper in this project`);
    await numbersOf(page).first().click();
    const popover = page.getByRole("dialog", { name: "Citation" });
    await popover.getByRole("button", { name: "Add back to the project" }).click();
    await expect(numbersOf(page)).toHaveText(["1", "1"]);

    // In Recently deleted: Restore.
    expect((await page.request.delete(url + "/api/papers/" + fixture.gamma.id)).ok()).toBe(true);
    await page.reload();
    await expect(numbersOf(page)).toHaveText(["?", "?"]);
    await expect(numbersOf(page).first()).toHaveAttribute("aria-label", `Citation: ${gammaKey} is in Recently deleted`);
    await numbersOf(page).first().click();
    await popover.getByRole("button", { name: "Restore" }).click();
    await expect(numbersOf(page)).toHaveText(["1", "1"]);

    // Deleting it permanently asks first, with the count.
    expect((await page.request.delete(url + "/api/papers/" + fixture.gamma.id)).ok()).toBe(true);
    await page.goto(url + "/settings?tab=data");
    const row = page.getByRole("region", { name: "Recently deleted" }).getByRole("listitem").filter({ hasText: "Gamma trial" });
    await row.getByRole("button", { name: "Delete permanently…" }).click();
    await row.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(row).toContainText("This paper is cited 2 times in Write.");
    await row.getByRole("button", { name: "Delete anyway" }).click();
    await expect(row).toHaveCount(0);
  });
});
