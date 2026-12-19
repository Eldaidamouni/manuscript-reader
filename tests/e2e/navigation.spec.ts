import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("move by section, page, and match, and between the papers of a list", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-navigation-"));
  const reader = await startReader(dir);
  const { url } = reader;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const paper = await importPaperFixture(page.request, url, "cardiology.pdf");
    const other = await importPaperFixture(page.request, url, "scanned.pdf");
    await page.goto(url + "/library");
    await page.getByRole("link", { name: paper.title }).click();
    const papers = page.getByRole("navigation", { name: "Papers", exact: true });
    await expect(papers).toContainText(/[12] of 2/);
    const field = page.getByRole("textbox", { name: "Page number" });
    await expect(page.locator(".page[data-page-number='1'] .textLayer span[role='presentation']").first()).toBeVisible();

    await page.getByRole("button", { name: "Next page" }).click();
    await expect(field).toHaveValue("2");
    await page.getByRole("button", { name: "Previous page" }).click();
    await expect(field).toHaveValue("1");
    await expect(page.getByRole("button", { name: "Previous page" })).toBeDisabled();

    await page.getByRole("button", { name: "Contents" }).click();
    const contents = page.getByRole("complementary", { name: "Contents" });
    const discussion = contents.getByRole("button", { name: /Discussion/i });
    await discussion.click();
    await expect(discussion).toHaveAttribute("aria-current", "true");
    await expect(field).not.toHaveValue("1");
    await page.getByRole("button", { name: "Back to where you were" }).click();
    await expect(field).toHaveValue("1");

    // The keyboard shortcut opens Reader's search, which covers pages that are not drawn yet.
    await page.keyboard.press("ControlOrMeta+f");
    const find = page.getByRole("searchbox", { name: "Find in PDF" });
    await expect(find).toBeFocused();
    await find.fill("mortality");
    const matches = page.locator(".reader-matches");
    await expect(matches).toContainText(/\d+ matches/);
    const total = Number(/\d+/.exec(await matches.innerText())?.[0]);
    expect(total).toBeGreaterThan(5);
    await find.press("Enter");
    await expect(matches).toContainText(`1 of ${total}`);
    await find.press("Shift+Enter");
    await expect(matches).toContainText(`${total} of ${total}`);
    // The last match is on a later page and is scrolled into view.
    await expect.poll(() => page.evaluate(() => {
      const range = [...CSS.highlights.get("reader-find-current") ?? []][0] as Range | undefined;
      const frame = document.querySelector(".PdfHighlighter, .reader-pdf-frame")?.getBoundingClientRect();
      const box = range?.getBoundingClientRect();
      return !!box && !!frame && box.top > frame.top && box.bottom < frame.bottom && range?.toString().toLowerCase();
    })).toBe("mortality");
    await page.getByRole("button", { name: "Next match" }).click();
    await expect(matches).toContainText(`1 of ${total}`);
    await find.press("Escape");
    await expect(find).toHaveValue("");
    await expect(matches).toHaveCount(0);

    await papers.getByRole("link", { name: /^(?:Next|Previous) paper$/ }).click();
    await expect(page).toHaveURL(`${url}/paper/${other.id}`);
    await expect(page.getByRole("heading", { name: other.title })).toBeVisible();
    await papers.getByRole("link", { name: "Back to Library" }).click();
    await expect(page).toHaveURL(url + "/library");
  } finally {
    await reader.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the sidebar returns to the open paper and to the last place in each section", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-return-"));
  const reader = await startReader(dir);
  const { url } = reader;
  try {
    await page.setViewportSize({ width: 1440, height: 700 });
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url, "cardiology.pdf");
    for (const text of ["First idea", "Second idea"]) await page.request.post(`${url}/api/papers/${paper.id}/notes`, { headers, data: { bodyMd: text, noteType: "paper" } });
    for (let index = 0; index < 30; index += 1) await page.request.post(url + "/api/references", { headers, data: { title: `Cohort ${index}`, authors: [], journal: null, year: 2020, doi: null, pmid: null, pmcid: null, abstract: null } });
    const project = await (await page.request.post(url + "/api/projects", { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json() as { id: string };
    const screen = (name: string) => page.getByRole("navigation", { name: "Screens" }).getByRole("link", { name, exact: true });
    const field = page.getByRole("textbox", { name: "Page number" });

    await page.goto(url + "/library");
    await page.getByRole("searchbox", { name: "Search library" }).fill("hypotension");
    await page.getByRole("link", { name: paper.title }).click();
    await expect(page.locator(".page[data-page-number='1'] .textLayer span[role='presentation']").first()).toBeVisible();
    for (let turn = 0; turn < 3; turn += 1) await page.getByRole("button", { name: "Next page" }).click();
    await expect(field).toHaveValue("4");
    await page.getByRole("button", { name: "Contents" }).click();
    await page.getByRole("tab", { name: "Summary" }).click();

    // To Notes and back: the same paper, page, side list, and tab.
    await screen("Notes").click();
    await page.getByRole("button", { name: /First idea/ }).click();
    await screen("Library").click();
    await expect(page).toHaveURL(`${url}/paper/${paper.id}`);
    await expect(field).toHaveValue("4");
    await expect(page.getByRole("complementary", { name: "Contents" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Summary" })).toHaveAttribute("aria-selected", "true");
    // Notes returns to the same note.
    await screen("Notes").click();
    await expect(page.getByRole("article", { name: "Note" })).toContainText("First idea");
    await screen("Library").click();
    // Inside the paper, Library shows the list with its search.
    await screen("Library").click();
    await expect(page.getByRole("searchbox", { name: "Search library" })).toHaveValue("hypotension");
    await expect(page.getByRole("link", { name: paper.title })).toBeVisible();
    // The list was the last place, so another screen leads back to the list and not to the paper.
    await screen("Find papers").click();
    await screen("Library").click();
    await expect(page.getByRole("searchbox", { name: "Search library" })).toHaveValue("hypotension");
    await screen("Library").click();
    await expect(page.getByRole("searchbox", { name: "Search library" })).toHaveValue("");

    // A list keeps its scroll position.
    await page.getByRole("link", { name: "Cohort 0", exact: true }).scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => window.scrollY);
    expect(before).toBeGreaterThan(300);
    await screen("Settings").click();
    await screen("Library").click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(before - 5);

    // A project returns to its tab, and a deleted project is not offered again.
    await page.goto(`${url}/projects/${project.id}?tab=ask`);
    await screen("Notes").click();
    await screen("Projects").click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=ask`);
    await page.getByRole("button", { name: "Edit project" }).click();
    await page.getByRole("button", { name: "Delete project" }).click();
    await expect(page).toHaveURL(`${url}/projects`);
    // A deleted paper is not offered again either.
    await page.goto(`${url}/paper/${paper.id}`);
    await screen("Find papers").click();
    await screen("Library").click();
    await page.getByRole("button", { name: "Paper details", exact: true }).click();
    await page.getByRole("button", { name: "Delete paper" }).click();
    await screen("Find papers").click();
    await screen("Library").click();
    await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  } finally {
    await reader.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
