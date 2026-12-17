import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { manuscriptSchema, manuscriptVersionSummarySchema, outlineNodeSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

async function addReference(request: APIRequestContext, url: string, metadata: Record<string, unknown>) {
  const response = await request.post(url + "/api/references", {
    data: { journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null, ...metadata },
  });
  expect(response.ok()).toBe(true);
  return paperSchema.parse(await response.json());
}

/** A project with two cited papers, their keys, and the address of its Write tab. */
async function setUp(request: APIRequestContext, url: string, name = "One page fixture") {
  const gamma = await addReference(request, url, { title: "Gamma trial", authors: ["Gamma, Gil"], journal: "Circulation", year: 2021 });
  const alpha = await addReference(request, url, { title: "Alpha cohort", authors: ["Alpha, Ann", "Beta, Bob"], journal: "JAHA", year: 2020 });
  const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name, cslStyle: "ama" } })).json());
  const api = url + "/api/projects/" + project.id;
  expect((await request.put(api + "/papers", { data: { paperIds: [gamma.id, alpha.id] } })).ok()).toBe(true);
  // The BibTeX export gives the project's papers their citation keys.
  expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
  const key = async (id: string) => paperSchema.parse(await (await request.get(url + "/api/papers/" + id)).json()).citekey as string;
  return { project, api, write: url + `/projects/${project.id}?tab=write`, gammaKey: await key(gamma.id), alphaKey: await key(alpha.id) };
}

const manuscript = async (request: APIRequestContext, api: string) => manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
const editorOf = (page: Page) => page.getByRole("textbox", { name: "Manuscript text" });
const savedOf = (page: Page) => page.getByRole("status").filter({ hasText: /^Saved$/u });
const saves = (page: Page, api: string) => page.waitForResponse((response) =>
  response.request().method() === "PUT" && response.url() === api + "/manuscript");

/** Put the cursor at the end of a heading's line. */
async function endOfHeading(page: Page, title: string) {
  await editorOf(page).locator(".cm-line", { hasText: title }).first().click();
  await page.keyboard.press("End");
}

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-m54-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("Write is one page: headings without marks, citations as numbers, and typing saves itself once", async ({ page }, info) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    // The four headings show as headings, without "##", and nothing of the old outline is left.
    for (const title of ["Introduction", "Methods", "Results", "Discussion"]) {
      await expect(editor.locator(".cm-md-heading", { hasText: title })).toBeVisible();
    }
    await expect(editor).not.toContainText("##");
    for (const gone of ["Add point", "Add section", "Save draft", "Draft paragraph", "Suggest placement", "Assign to point"]) {
      await expect(page.getByRole("button", { name: gone, exact: true })).toHaveCount(0);
    }
    // Claude drafts from ticked notes beside the page (M57); with nothing ticked there is nothing to draft from.
    await expect(page.getByRole("button", { name: "Draft a paragraph", exact: true })).toBeDisabled();
    await expect(page.getByRole("region", { name: "Outline" })).toHaveCount(0);
    expect((await manuscript(page.request, fixture.api)).version).toBe(1);

    await endOfHeading(page, "Introduction");
    const saved = saves(page, fixture.api);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type(`Risk rose [@${fixture.gammaKey}]. Both agree [@${fixture.alphaKey}; @${fixture.gammaKey}].`);
    expect((await saved).ok()).toBe(true);
    await expect(savedOf(page)).toBeVisible();
    const stored = await manuscript(page.request, fixture.api);
    expect(stored.markdown).toBe(`## Introduction\n\nRisk rose [@${fixture.gammaKey}]. Both agree [@${fixture.alphaKey}; @${fixture.gammaKey}].\n\n## Methods\n\n## Results\n\n## Discussion\n`);
    // One pause in typing is one save.
    expect(stored.version).toBe(2);

    await page.reload();
    // Citations show as the raised numbers Word prints for AMA, the space before them hidden.
    await expect(editor).toContainText("Risk rose1. Both agree1,2.");
    await expect(editor.locator(".cm-citation")).toHaveText(["1", "1,2"]);
    await expect(editor).not.toContainText("[@");
    await expect(editor).not.toContainText("##");
    // Opening the page saves nothing.
    expect((await manuscript(page.request, fixture.api)).version).toBe(2);
    // The References list under the page follows the saved text.
    const numbered = page.getByRole("region", { name: "Cited references" }).getByRole("list", { name: "Numbered references" }).getByRole("listitem");
    await expect(numbered).toHaveText([/^1\.\s*Gamma G\. Gamma trial/, /^2\.\s*Alpha A, Beta B\. Alpha cohort/]);
    await page.locator(".project-write").screenshot({ path: info.outputPath("one-page.png") });

    // Copy gives the text as stored, with its citation keys.
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    // Read what the editor puts on the clipboard as the copy event passes.
    const copied = await page.evaluate(() => {
      let text = "";
      document.addEventListener("copy", (event) => { text = event.clipboardData?.getData("text/plain") ?? ""; }, { once: true });
      document.execCommand("copy");
      return text;
    });
    expect(copied).toBe(stored.markdown);
  });
});

test("text typed while a save is slow is kept, and a click right after typing is not lost", async ({ page }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    const fixture = await setUp(page.request, url, "Slow saves");
    let delayed = 0;
    await page.route("**/*", async (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== url) return route.abort();
      if (request.method() === "PUT" && request.url() === fixture.api + "/manuscript" && delayed++ === 0) {
        // The first save reaches Reader 2.5 seconds late.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
      }
      return route.continue();
    });
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await endOfHeading(page, "Introduction");
    const first = saves(page, fixture.api);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("First sentence.");
    // Wait until the slow save has left, then keep typing while it is under way.
    await expect.poll(() => delayed).toBe(1);
    await page.keyboard.type(" Second sentence.");
    await expect(page.getByRole("status").filter({ hasText: "Saving" })).toBeVisible();
    // Nothing is turned off while saving.
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(page.getByRole("button", { name: "History" })).toBeEnabled();
    expect((await first).ok()).toBe(true);
    await expect(editor).toContainText("First sentence. Second sentence.");
    await expect(savedOf(page)).toBeVisible();
    expect((await manuscript(page.request, fixture.api)).markdown).toContain("First sentence. Second sentence.");

    // Typing, then leaving for another tab at once, keeps the text.
    await page.keyboard.type(" Third.");
    await page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: /^Papers/ }).click();
    await expect(page.getByRole("region", { name: "Project papers" })).toBeVisible();
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toContain("Second sentence. Third.");
    await page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: "Write" }).click();
    await expect(editor).toContainText("Second sentence. Third.");

    // A click right after typing reaches its button.
    await endOfHeading(page, "Methods");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("We enrolled 5,000 participants.");
    await page.getByRole("button", { name: "History" }).click();
    await expect(page.getByRole("dialog", { name: "History" })).toBeVisible();
    await page.getByRole("dialog", { name: "History" }).getByRole("button", { name: "Close" }).click();
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toContain("## Methods\n\nWe enrolled 5,000 participants.");

    // Text typed just before a reload comes back and is saved.
    await editor.locator(".cm-line", { hasText: "We enrolled" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" More.");
    await page.reload();
    await expect(editor).toContainText("We enrolled 5,000 participants. More.");
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toContain("participants. More.");
  });
});

test("two windows: the second save says Changed elsewhere, and Keep mine keeps a copy of the other text", async ({ page, context }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    const fixture = await setUp(page.request, url, "Two windows");
    const other = await context.newPage();
    for (const each of [page, other]) {
      await each.goto(fixture.write);
      await expect(editorOf(each)).toHaveAttribute("contenteditable", "true");
    }

    await endOfHeading(page, "Results");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Written in the first window.");
    await expect(savedOf(page)).toBeVisible();
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toContain("first window");

    await endOfHeading(other, "Discussion");
    await other.keyboard.press("Enter");
    await other.keyboard.press("Enter");
    await other.keyboard.type("Written in the second window.");
    const conflict = other.getByRole("alert").filter({ hasText: "Changed elsewhere" });
    await expect(conflict).toBeVisible();
    // The other window's text is still on the server, and this window's text is still on screen.
    expect((await manuscript(page.request, fixture.api)).markdown).not.toContain("second window");
    await expect(editorOf(other)).toContainText("Written in the second window.");

    await conflict.getByRole("button", { name: "Keep mine" }).click();
    await expect(conflict).toHaveCount(0);
    await expect(savedOf(other)).toBeVisible();
    const kept = await manuscript(page.request, fixture.api);
    expect(kept.markdown).toContain("Written in the second window.");
    expect(kept.markdown).not.toContain("first window");
    const history = manuscriptVersionSummarySchema.array().parse(await (await page.request.get(fixture.api + "/manuscript/versions")).json());
    expect(history[0].reason).toBe("before-replace");
    const copy = await (await page.request.get(fixture.api + "/manuscript/versions/" + history[0].id)).json() as { markdown: string };
    expect(copy.markdown).toContain("Written in the first window.");

    // The first window is now behind: its next change asks, and Reload shows the kept text.
    await page.keyboard.type(" Again.");
    const behind = page.getByRole("alert").filter({ hasText: "Changed elsewhere" });
    await expect(behind).toBeVisible();
    await behind.getByRole("button", { name: "Reload" }).click();
    await expect(behind).toHaveCount(0);
    await expect(editorOf(page)).toContainText("Written in the second window.");
    await expect(editorOf(page)).not.toContainText("Again.");
    await other.close();
  });
});

test("History lists whole-page copies and restores one after keeping the current page; Undo takes it back", async ({ page }, info) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    const fixture = await setUp(page.request, url, "History fixture");
    // An old outline with a written point, folded the first time Write opens.
    const section = outlineNodeSchema.parse(await (await page.request.post(fixture.api + "/outline", { data: { title: "Introduction" } })).json());
    const point = outlineNodeSchema.parse(await (await page.request.post(fixture.api + "/outline", { data: { title: "Background", parentId: section.id } })).json());
    expect((await page.request.patch(fixture.api + "/outline/" + point.id, { data: { draftMd: "The old paragraph." } })).ok()).toBe(true);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toContainText("The old paragraph.");
    await expect(editor).not.toContainText("Background");

    await editor.locator(".cm-line", { hasText: "The old paragraph." }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Edited today.");
    await expect(savedOf(page)).toBeVisible();

    await page.getByRole("button", { name: "History" }).click();
    const dialog = page.getByRole("dialog", { name: "History" });
    const copies = dialog.getByRole("list", { name: "Copies of the page" }).getByRole("listitem");
    await expect(copies).toHaveCount(2);
    await expect(copies.nth(0)).toContainText("Copy while writing");
    await expect(copies.nth(1)).toContainText("From the old outline");
    await copies.nth(1).getByRole("button", { name: /^Show/ }).click();
    // The copy reads as a page: the old point's title is a heading, without its marks.
    await expect(copies.nth(1).locator(".history-heading", { hasText: "Background" })).toBeVisible();
    await expect(copies.nth(1)).not.toContainText("##");
    await dialog.screenshot({ path: info.outputPath("history.png") });
    const restored = page.waitForResponse((response) => response.request().method() === "POST" && response.url() === fixture.api + "/manuscript/restore");
    await copies.nth(1).getByRole("button", { name: "Restore this copy" }).click();
    expect((await restored).ok()).toBe(true);
    await expect(dialog).toHaveCount(0);
    await expect(editor.locator(".cm-md-heading", { hasText: "Background" })).toBeVisible();
    await expect(editor).not.toContainText("Edited today.");
    const after = await manuscript(page.request, fixture.api);
    expect(after.markdown).toContain("### Background");
    const listed = manuscriptVersionSummarySchema.array().parse(await (await page.request.get(fixture.api + "/manuscript/versions")).json());
    expect(listed[0].reason).toBe("before-restore");

    // Undo takes the restore back, and that is saved too.
    await editor.click();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor).toContainText("Edited today.");
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toContain("Edited today.");
  });
});

test("Export counts the checks still open, even from another tab, and takes text typed a moment ago", async ({ page }) => {
  test.setTimeout(60_000);
  await withReader(async (url) => {
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const fixture = await setUp(page.request, url, "Export fixture");
    const current = await manuscript(page.request, fixture.api);
    const uncited = "Atrial function declines with age.";
    expect((await page.request.put(fixture.api + "/manuscript", {
      data: { markdown: current.markdown.replace("## Introduction\n", `## Introduction\n\n${uncited}\n`), expectedVersion: current.version },
    })).ok()).toBe(true);

    // Opened from the Papers tab, before Write has been opened in this window.
    await page.goto(url + `/projects/${fixture.project.id}?tab=papers`);
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export" });
    await expect(dialog.getByText("1 check to review in Write.")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();

    // Typing and exporting at once: the export has the new text.
    await page.getByRole("navigation", { name: "Project", exact: true }).getByRole("link", { name: "Write" }).click();
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await editor.locator(".cm-line", { hasText: uncited }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(` It falls faster in diabetes [@${fixture.gammaKey}].`);
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const exported = page.waitForResponse((response) => response.request().method() === "POST" && response.url() === fixture.api + "/export");
    await dialog.getByRole("button", { name: "Export draft" }).click();
    const bundle = (await (await exported).json()) as { id: string };
    const markdown = await (await page.request.get(fixture.api + `/exports/${bundle.id}/draft.md`)).text();
    expect(markdown).toContain("It falls faster in diabetes");
    expect((await manuscript(page.request, fixture.api)).markdown).toContain(`It falls faster in diabetes [@${fixture.gammaKey}].`);
  });
});

test("the Write bar stays inside the page and shows Saved at the narrowest window and wider", async ({ page }) => {
  await withReader(async (url) => {
    const { write } = await setUp(page.request, url, "Bar fixture");
    // 760 is the app window's smallest width; 1440 shows the Notes panel beside the page.
    for (const width of [760, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(write);
      const bar = page.locator(".manuscript-bar");
      await expect(bar.getByRole("button", { name: "History" })).toBeVisible();
      const box = (await bar.boundingBox())!;
      for (const control of await bar.locator("button, label, [role=status]").all()) {
        const inner = (await control.boundingBox())!;
        expect(inner.x, `${width}px: ${await control.textContent()}`).toBeGreaterThanOrEqual(box.x - 1);
        expect(inner.x + inner.width, `${width}px: ${await control.textContent()}`).toBeLessThanOrEqual(box.x + box.width + 1);
      }
      // "Show citation keys" stays on one line.
      const keys = (await bar.locator(".manuscript-keys").boundingBox())!;
      expect(keys.height, `${width}px`).toBeLessThan(30);
    }
  });
});

test("the page fills the window, and full screen keeps the page and its tools with the notes one click away (M71)", async ({ page }) => {
  await withReader(async (url) => {
    const { write } = await setUp(page.request, url, "Full screen fixture");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(write);
    const sheet = page.getByRole("region", { name: "Manuscript" });
    await expect(sheet).toBeVisible();
    // Even a short page reaches near the bottom of the window.
    const bottom = async () => { const box = (await sheet.locator(".cm-editor").boundingBox())!; return box.y + box.height; };
    expect(await bottom()).toBeGreaterThan(900 - 140);

    const sidebar = page.getByRole("complementary", { name: "Reader" });
    const tabs = page.getByRole("navigation", { name: "Project", exact: true });
    const notes = page.locator(".project-note-tray");
    await expect(sidebar).toBeVisible();
    await expect(notes).toBeVisible();
    await page.getByRole("button", { name: "Full screen", exact: true }).click();
    await expect(sidebar).toBeHidden();
    await expect(tabs).toBeHidden();
    await expect(page.getByRole("heading", { name: "Full screen fixture" })).toBeHidden();
    await expect(notes).toBeHidden();
    // The tools stay at hand.
    const bar = page.locator(".manuscript-bar");
    for (const name of ["Cite", "History", "Add from Word", "Notes", "Leave full screen"]) await expect(bar.getByRole("button", { name })).toBeVisible();
    // The page keeps a reading width, centered, and fills the height.
    const box = (await sheet.boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(48 * 16 + 2);
    expect(Math.abs(box.x + box.width / 2 - 640)).toBeLessThan(20);
    expect(await bottom()).toBeGreaterThan(900 - 80);
    // Notes come and go beside the page.
    await bar.getByRole("button", { name: "Notes" }).click();
    await expect(notes).toBeVisible();
    await expect(bar.getByRole("button", { name: "Notes" })).toHaveAttribute("aria-pressed", "true");
    await bar.getByRole("button", { name: "Notes" }).click();
    await expect(notes).toBeHidden();
    // Typing still saves, and Esc leaves.
    await sheet.locator(".cm-content").click();
    await page.keyboard.type("Written in full screen.");
    await expect(page.locator(".manuscript-status")).toHaveText("Saved");
    await page.keyboard.press("Escape");
    await expect(sidebar).toBeVisible();
    await expect(tabs).toBeVisible();
    await expect(notes).toBeVisible();
    await expect(page.getByRole("button", { name: "Full screen", exact: true })).toBeVisible();
  });
});

test("in a narrow window, full screen opens the notes over the page's right edge, in view (M71)", async ({ page }) => {
  await withReader(async (url) => {
    const { write } = await setUp(page.request, url, "Narrow full screen fixture");
    await page.setViewportSize({ width: 760, height: 900 });
    await page.goto(write);
    await page.getByRole("button", { name: "Full screen", exact: true }).click();
    const bar = page.locator(".manuscript-bar");
    const notes = page.locator(".project-note-tray");
    await expect(notes).toBeHidden();
    await bar.getByRole("button", { name: "Notes" }).click();
    await expect(notes).toBeVisible();
    const tray = (await notes.boundingBox())!;
    expect(tray.y).toBeLessThan(10);
    expect(tray.x + tray.width).toBeLessThanOrEqual(761);
    expect(tray.x).toBeGreaterThan(300);
    // They cover the bar's Notes button, so they close with their own.
    await page.getByRole("button", { name: "Hide notes" }).click();
    await expect(notes).toBeHidden();
    await expect(bar.getByRole("button", { name: "Notes" })).toHaveAttribute("aria-pressed", "false");
  });
});
