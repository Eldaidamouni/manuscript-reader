import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { manuscriptSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

/** M56: checks underlined in the page, the Checks list jumps to each, "I checked this", and "about my study". */

async function addReference(request: APIRequestContext, url: string, metadata: Record<string, unknown>) {
  const response = await request.post(url + "/api/references", {
    data: { journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null, ...metadata },
  });
  expect(response.ok()).toBe(true);
  return paperSchema.parse(await response.json());
}

const risk = "Risk rose with age.";
const cohort = "In our cohort, the HR was 1.32";
const women = "We think risk is higher in women.";
const methodsKey = "nobody2021none";

/** A project with one cited paper and a page with three warnings in Introduction and Discussion, and one in Methods. */
async function setUp(request: APIRequestContext, url: string) {
  const gamma = await addReference(request, url, { title: "Gamma trial", authors: ["Gamma, Gil"], journal: "Circulation", year: 2021 });
  const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Checks fixture", cslStyle: "ama" } })).json());
  const api = url + "/api/projects/" + project.id;
  expect((await request.put(api + "/papers", { data: { paperIds: [gamma.id] } })).ok()).toBe(true);
  expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
  const key = paperSchema.parse(await (await request.get(url + "/api/papers/" + gamma.id)).json()).citekey as string;
  const opened = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
  const markdown = [
    "## Introduction", "", `Background comes first [@${key}]. ${risk} Both agree [@${key}].`, "",
    "## Methods", "", `We used the 2021 CKD-EPI equation [@${methodsKey}].`, "",
    "## Results", "", "The HR was 1.40.", "",
    "## Discussion", "", `${cohort} [@${key}]. ${women}`, "",
  ].join("\n");
  const saved = await request.put(api + "/manuscript", { data: { markdown, expectedVersion: opened.version } });
  expect(saved.ok()).toBe(true);
  expect(manuscriptSchema.parse(await saved.json()).issues.map(({ code }) => code)).toEqual([
    "missing-citation", "not-in-project", "not-in-your-results", "missing-citation",
  ]);
  return { api, key, write: url + `/projects/${project.id}?tab=write` };
}

const editorOf = (page: Page) => page.getByRole("textbox", { name: "Manuscript text" });
const savedOf = (page: Page) => page.getByRole("status").filter({ hasText: /^Saved$/u });
const checksOf = (page: Page) => page.getByRole("list", { name: "Manuscript checks" }).getByRole("listitem");
const checkFor = (page: Page, sentence: string) => checksOf(page).filter({ hasText: sentence });

/** The text of each underlined sentence, joined again where a citation number splits its underline. */
const underlined = (page: Page, kind: "check" | "study") => editorOf(page).evaluate((element, which) => {
  const marks = [...element.querySelectorAll<HTMLElement>(which === "check" ? ".cm-check" : ".cm-own-study")];
  const joined = new Map<string, string>();
  for (const mark of marks) {
    const key = mark.dataset.check ?? "";
    joined.set(key, (joined.get(key) ?? "") + (mark.textContent ?? ""));
  }
  return [...joined.values()];
}, kind);

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-m56-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("checks are underlined in the page, the list jumps to each, and an underline stays on its words while typing", async ({ page }, info) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");

    // Each sentence with a warning is underlined once, a citation number inside it included.
    await expect.poll(() => underlined(page, "check")).toEqual([risk, `We used the 2021 CKD-EPI equation?.`, `${cohort}1.`, women]);
    // A sentence about the study, in a section about other papers, is tinted.
    await expect.poll(() => underlined(page, "study")).toEqual([`${cohort}1.`]);
    await expect(editor.locator(".cm-own-study").first()).toHaveAttribute("title", "About your study");
    await expect(editor.locator(".cm-check").first()).toHaveAttribute("title", "This sentence needs a citation.");

    // The list quotes each sentence; its quote takes the cursor to the sentence in the page.
    await expect(checksOf(page)).toHaveCount(4);
    await page.getByRole("button", { name: `Go to “${women}”` }).click();
    await expect(editor).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(women);
    await page.locator(".manuscript-checks").screenshot({ path: info.outputPath("checks-1440.png") });

    // Typing above an underlined sentence, before the page is saved, keeps the underline on the same words.
    // The save is held until the underline has been read, so the page cannot have new checks yet.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(fixture.api + "/manuscript", async (route) => {
      if (route.request().method() === "PUT") await held;
      await route.continue();
    });
    await page.getByRole("button", { name: `Go to “${risk}”` }).click();
    await editor.locator(".cm-line", { hasText: "Introduction" }).first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("A new opening");
    await expect(page.getByRole("status").filter({ hasText: /^Saving…$/u })).toBeVisible();
    await expect.poll(() => underlined(page, "check")).toEqual([risk, `We used the 2021 CKD-EPI equation?.`, `${cohort}1.`, women]);
    release();
    await expect(savedOf(page)).toBeVisible();
    // Once saved, the new sentence has its own warning and underline.
    await expect.poll(() => underlined(page, "check")).toEqual(["A new opening", risk, `We used the 2021 CKD-EPI equation?.`, `${cohort}1.`, women]);

    for (const width of [760]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator(".manuscript-sheet").screenshot({ path: info.outputPath(`page-${width}.png`) });
      await page.locator(".manuscript-checks").screenshot({ path: info.outputPath(`checks-${width}.png`) });
    }
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator(".manuscript-sheet").screenshot({ path: info.outputPath("page-dark.png") });
    await page.locator(".manuscript-checks").screenshot({ path: info.outputPath("checks-dark.png") });
  });
});

test("I checked this hides a warning until its sentence changes, and a hidden warning can be brought back", async ({ page }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");

    await checkFor(page, risk).getByRole("button", { name: "I checked this" }).click();
    await expect(checkFor(page, risk)).toHaveCount(0);
    await expect.poll(() => underlined(page, "check")).not.toContain(risk);
    await expect(page.getByText("1 checked warning hidden.")).toBeVisible();
    // Export counts only the warnings still open.
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export" });
    await expect(dialog.getByText("3 checks to review in Write.")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();

    // It stays hidden after a reload.
    await page.reload();
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(checksOf(page)).toHaveCount(3);
    await expect(checkFor(page, risk)).toHaveCount(0);

    // A hidden warning can be brought back.
    await checkFor(page, women).getByRole("button", { name: "I checked this" }).click();
    await expect(page.getByText("2 checked warnings hidden.")).toBeVisible();
    await page.getByRole("button", { name: "Show checked warnings" }).click();
    const hidden = page.getByRole("list", { name: "Checked warnings" }).getByRole("listitem");
    await expect(hidden).toHaveCount(2);
    await hidden.filter({ hasText: women }).getByRole("button", { name: "Bring back" }).click();
    await expect(checkFor(page, women)).toHaveCount(1);
    await expect(page.getByText("1 checked warning hidden.")).toBeVisible();

    // Editing one word of the checked sentence brings its warning back.
    await hidden.filter({ hasText: risk }).getByRole("button", { name: `Go to “${risk}”` }).click();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(risk);
    await page.keyboard.type("Risk grew with age.");
    await expect(savedOf(page)).toBeVisible();
    await expect(checkFor(page, "Risk grew with age.")).toHaveCount(1);
    await expect(page.getByText(/checked warnings? hidden/u)).toHaveCount(0);
  });
});

test("a sentence can be marked as about the study or about other papers, and the choice taken back", async ({ page }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");

    // The Methods are the study's own: no choice is offered there.
    const methods = checkFor(page, "CKD-EPI");
    await expect(methods.getByRole("button")).toHaveText([`“We used the 2021 CKD-EPI equation [@${methodsKey}].”`, "I checked this"]);

    // A sentence in the Discussion read as about other papers needs a citation; about the study, it needs none.
    await checkFor(page, women).getByRole("button", { name: "About my study" }).click();
    await expect(checkFor(page, women)).toHaveCount(0);
    await expect.poll(() => underlined(page, "study")).toEqual([`${cohort}1.`, women]);
    const about = page.getByRole("list", { name: "Sentences about your study" }).getByRole("listitem");
    await expect(about).toHaveCount(2);
    // Taken back, its warning returns.
    await about.filter({ hasText: women }).getByRole("button", { name: "About other papers" }).click();
    await expect(checkFor(page, women)).toContainText("This sentence needs a citation.");
    await expect.poll(() => underlined(page, "study")).toEqual([`${cohort}1.`]);

    // A sentence Reader reads as about the study can be read as about other papers: its number is then checked against the paper.
    await checkFor(page, cohort).getByRole("button", { name: "About other papers" }).click();
    await expect(checkFor(page, cohort)).toContainText("The cited papers' evidence does not contain 1.32.");
    await expect.poll(() => underlined(page, "study")).toEqual([]);
    // The choice is kept, and taken back from the same place.
    await page.reload();
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await checkFor(page, cohort).getByRole("button", { name: "About my study" }).click();
    await expect(checkFor(page, cohort)).toContainText("Your Methods and Results do not contain 1.32.");
    await expect.poll(() => underlined(page, "study")).toEqual([`${cohort}1.`]);
    const stored = await page.request.get(fixture.api + "/manuscript");
    expect(manuscriptSchema.parse(await stored.json()).studySentences.map(({ override }) => override)).toEqual([null]);
  });
});

test("a clean sentence marked as about other papers can be taken back, and a page without warnings shows no Checks", async ({ page }, info) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    const current = manuscriptSchema.parse(await (await page.request.get(fixture.api + "/manuscript")).json());
    const found = `We found that risk rose [@${fixture.key}].`;
    const clean = `## Introduction\n\nBackground comes first [@${fixture.key}].\n\n## Discussion\n\n${found}\n`;
    expect((await page.request.put(fixture.api + "/manuscript", { data: { markdown: clean, expectedVersion: current.version } })).ok()).toBe(true);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");

    // No warnings: the page has no Checks, but its sentence about the study is tinted and listed.
    await expect.poll(() => underlined(page, "study")).toEqual(["We found that risk rose1."]);
    await expect(page.getByRole("region", { name: "Checks" })).toHaveCount(0);
    await page.setViewportSize({ width: 760, height: 900 });
    await page.locator(".manuscript-study").screenshot({ path: info.outputPath("study-760.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator(".manuscript-study").screenshot({ path: info.outputPath("study-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    const about = page.getByRole("list", { name: "Sentences about your study" }).getByRole("listitem");
    await about.getByRole("button", { name: "About other papers" }).click();
    // Read as about other papers it is cited and has no number, so it has no warning; the choice stays where it can be taken back.
    await expect.poll(() => underlined(page, "study")).toEqual([]);
    await expect(page.getByRole("region", { name: "Checks" })).toHaveCount(0);
    const marked = page.getByRole("list", { name: "Marked as about other papers" }).getByRole("listitem");
    await expect(marked).toHaveCount(1);
    await page.locator(".manuscript-study").screenshot({ path: info.outputPath("marked-760.png") });
    await marked.getByRole("button", { name: "About my study" }).click();
    await expect.poll(() => underlined(page, "study")).toEqual(["We found that risk rose1."]);
    await expect(marked).toHaveCount(0);
  });
});

test("after Changed elsewhere, Reload shows the other text with its underlines", async ({ page }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect.poll(() => underlined(page, "check")).toHaveLength(4);

    // Another window saves the page with a new sentence that needs a citation.
    const current = manuscriptSchema.parse(await (await page.request.get(fixture.api + "/manuscript")).json());
    const elsewhere = "Saved in another window.";
    const markdown = current.markdown.replace("## Methods", `${elsewhere}\n\n## Methods`);
    expect((await page.request.put(fixture.api + "/manuscript", { data: { markdown, expectedVersion: current.version } })).ok()).toBe(true);

    await editor.locator(".cm-line", { hasText: "The HR was 1.40." }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Typed here.");
    const conflict = page.getByRole("alert").filter({ hasText: "Changed elsewhere" });
    await conflict.getByRole("button", { name: "Reload" }).click();
    await expect(conflict).toHaveCount(0);
    await expect(editor).toContainText(elsewhere);
    await expect.poll(() => underlined(page, "check")).toEqual([risk, elsewhere, `We used the 2021 CKD-EPI equation?.`, `${cohort}1.`, women]);
  });
});
