import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { projectSchema } from "../../src/shared/projects";
import { reviewViewSchema } from "../../src/shared/review";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

/** The passage marked in the paper beside the review: its words, and whether it is inside that pane. */
const marked = (page: import("@playwright/test").Page) => page.evaluate(() => {
  const ranges = [...(CSS.highlights.get("reader-passage") ?? [])] as Range[];
  const first = ranges[0]?.startContainer;
  const element = first instanceof Element ? first : first?.parentElement;
  return { text: ranges.map(String).join("|"), inPane: !!element?.closest(".review-paper") };
});

test("Review: write a review, see what Reader flags, and open each cited passage beside it (M78)", async ({ page }, info) => {
  test.setTimeout(150_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-review-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    const reference = paperSchema.parse(await (await page.request.post(url + "/api/references", { headers, data: {
      title: "A cardiac marker and outcomes", authors: ["Ann Zed"], journal: null, year: 2020, doi: null, pmid: null, pmcid: null,
      abstract: "Background: A cardiac marker may predict heart failure. Methods: This retrospective cohort study followed 120 adults.",
    } })).json());
    for (const id of [paper.id, reference.id]) {
      expect((await page.request.post(`${url}/api/papers/${id}/summary/suggest`, { headers })).ok()).toBe(true);
    }
    const project = projectSchema.parse(await (await page.request.post(url + "/api/projects", { headers, data: { name: "Markers", targetJournal: null, cslStyle: "ama" } })).json());
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id, reference.id] } });
    const before = paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).readingPosition;

    // The Evidence table no longer carries the old panel.
    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    await expect(page.getByRole("table").getByRole("rowheader")).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Across these papers" })).toHaveCount(0);

    const tabs = page.getByRole("navigation", { name: "Project", exact: true });
    await expect(tabs.getByRole("link")).toHaveText(["Papers2", "Evidence table", "Review", "Write", "Ask AI"]);
    await tabs.getByRole("link", { name: "Review" }).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=review`);
    const review = page.getByRole("region", { name: "Review", exact: true });

    // The question is kept.
    const question = review.getByLabel("Review question");
    const saved = page.waitForResponse((response) => response.url().endsWith("/review/question") && response.request().method() === "PUT");
    await question.fill("Does the marker predict outcomes in older adults?");
    await question.blur();
    expect((await saved).ok()).toBe(true);

    await expect(review).toContainText("The table’s values for 2 papers will be sent, with the text of the papers each theme relies on most.");
    await expect(review).toContainText("The review says for each section which papers were read in full.");
    await review.getByRole("button", { name: /^Write review \(up to \$/ }).click();
    const article = review.getByRole("article", { name: "Literature review" });
    await expect(article).toBeVisible({ timeout: 90_000 });

    const view = reviewViewSchema.parse(await (await page.request.get(`${url}/api/projects/${project.id}/review`)).json());
    expect(view.question).toBe("Does the marker predict outcomes in older adults?");
    const sentences = view.review!.sections.flatMap(({ paragraphs }) => paragraphs.flat());
    const clean = sentences.find(({ issues, cites }) => !issues.length && cites[0]?.paperId === paper.id && cites[0].quotes.some(({ found, pageNumber }) => found && pageNumber));
    const missing = sentences.find(({ issues }) => issues.some(({ code }) => code === "quote-not-found"));
    expect(clean, JSON.stringify(sentences)).toBeTruthy();
    expect(missing).toBeTruthy();
    expect(sentences.some(({ issues }) => issues.some(({ code }) => code === "number-not-found"))).toBe(true);
    expect(sentences.some(({ issues }) => issues.some(({ code }) => code === "causal-wording"))).toBe(true);

    const flagged = [...view.review!.bottomLine, ...sentences, ...view.review!.gaps].filter(({ issues, concerns }) => issues.length || concerns.length);
    const missingText = missing!.text.split("[@")[0].trim();
    const cleanText = clean!.text.split("[@")[0].trim();

    // Read (M83): the review alone, with no underline, warning mark or grey line about how papers were read.
    await expect(review.getByRole("radio", { name: "Read" })).toBeChecked();
    await expect(article).toContainText("987654");
    await expect(article.locator(".review-sentence[data-state]")).toHaveCount(0);
    await expect(article.getByRole("button", { name: "Problems with this sentence" })).toHaveCount(0);
    await expect(article).not.toContainText("Read in full:");
    await expect(article.getByRole("region", { name: "Where the evidence is thin" })).toBeVisible();
    await expect(article.getByRole("region", { name: "Bottom line" })).toBeVisible();
    await expect(article).not.toContainText("This review answers an earlier question");
    // The evidence label's reason shows on hover.
    await expect(article.locator(".review-strength").first()).toHaveAttribute("title", "The studies differ in design and population.");
    // Clicking a sentence in Read mode opens nothing.
    await article.locator(".review-sentence", { hasText: missingText }).click();
    await expect(article.getByRole("note", { name: "About this sentence" })).toHaveCount(0);

    await page.screenshot({ path: info.outputPath("review-read-wide.png") });
    // A citation opens its paper beside the review, at the quoted passage.
    await article.locator(".review-sentence", { hasText: cleanText }).getByRole("button", { name: "Hu et al. 2024: open the cited passage" }).first().click();
    const pane = page.getByRole("region", { name: "Cited paper" });
    await expect(pane.getByRole("heading", { name: "Hu et al. 2024" })).toBeVisible();
    await expect(page.locator(".project-review")).toHaveAttribute("data-aside", "paper");
    const quoted = clean!.cites[0].quotes.find(({ found }) => found)!.text;
    const digits = /\d+(?:\.\d+)?/.exec(quoted)?.[0] ?? "";
    await expect.poll(() => marked(page), { timeout: 20_000 }).toMatchObject({ inPane: true });
    // The whole sentence is marked, across the PDF's line breaks: its first and last words and its number.
    const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const words = quoted.split(/\s+/u);
    const shownText = letters((await marked(page)).text);
    expect(shownText).toContain(letters(digits));
    expect(shownText).toContain(letters(words.slice(0, 3).join(" ")));
    expect(shownText).toContain(letters(words.slice(-3).join(" ")));
    expect(await page.evaluate(() => {
      const ranges = [...(CSS.highlights.get("reader-passage") ?? [])] as Range[];
      return new Set(ranges.flatMap((range) => [...range.getClientRects()].map(({ top }) => Math.round(top)))).size;
    }), "the marked passage runs over more than one line").toBeGreaterThan(1);

    // The divider moves the paper's edge with the keyboard (and by dragging), and keeps its place.
    const divider = page.getByRole("separator", { name: "Resize the paper" });
    await expect(divider).toHaveAttribute("aria-valuenow", "50");
    await divider.focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await expect(divider).toHaveAttribute("aria-valuenow", "60");
    const box = (await divider.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    expect(Number(await divider.getAttribute("aria-valuenow"))).toBeLessThan(60);
    await page.keyboard.press("ArrowRight");
    const kept = await divider.getAttribute("aria-valuenow");

    // Check: the sentences that need a look are underlined, counted, and stepped through.
    await review.getByRole("radio", { name: "Check" }).check();
    await expect(article.locator(".review-sentence[data-state]")).toHaveCount(flagged.length);
    const stepper = review.locator(".review-stepper");
    await expect(stepper).toContainText(`${flagged.length} sentences to check`);
    await review.getByRole("button", { name: "Next sentence to check" }).click();
    await expect(stepper).toContainText(`1 of ${flagged.length} to check`);
    const note = article.getByRole("note", { name: "About this sentence" });
    await expect(note).toHaveCount(1);
    await expect(article.locator(".review-sentence[data-selected]")).toHaveAttribute("data-sentence", flagged[0].id);
    await review.getByRole("button", { name: "Next sentence to check" }).click();
    await expect(stepper).toContainText(`2 of ${flagged.length} to check`);
    await review.getByRole("button", { name: "Previous sentence to check" }).click();
    await expect(stepper).toContainText(`1 of ${flagged.length} to check`);

    // A flagged sentence's note says why, gives each quote's page, says how Claude read the paper, and opens that paper.
    await article.locator(".review-sentence", { hasText: missingText }).getByRole("button", { name: "Problems with this sentence" }).click();
    await expect(note).toContainText("Quote not found in the paper");
    await expect(note).toContainText("Not found in the paper");
    await expect(note).toContainText(/Claude (read this paper in full|read a shortened text|saw only this paper’s table values)/);
    await expect(pane.getByRole("heading")).toBeVisible();
    await note.getByRole("button", { name: "Zed 2020" }).click();
    await expect(pane.getByRole("heading", { name: "Zed 2020" })).toBeVisible();
    await expect(pane).toContainText("No PDF attached.");
    await page.screenshot({ path: info.outputPath("review-check-wide.png") });
    await page.setViewportSize({ width: 760, height: 900 });
    await page.screenshot({ path: info.outputPath("review-check-760.png"), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    // A clean sentence opens its note too, with its quote's page.
    await article.locator(".review-sentence", { hasText: cleanText }).locator("span").first().click();
    await expect(note).toContainText(`Page ${clean!.cites[0].quotes.find(({ pageNumber }) => pageNumber)!.pageNumber}`);

    // Close returns the review to full width.
    await note.getByRole("button", { name: "Close note" }).click();
    await expect(note).toHaveCount(0);
    await pane.getByRole("button", { name: "Close paper" }).click();
    await expect(pane).toHaveCount(0);
    await expect(page.locator(".project-review")).not.toHaveAttribute("data-aside", /./);

    // Opening the paper beside the review left where reading stopped as it was.
    expect(paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).readingPosition).toBe(before);

    // After a reload the review and its question are still there, in Check mode, and the paper keeps its width.
    await page.reload();
    await expect(article).toBeVisible();
    await expect(question).toHaveValue("Does the marker predict outcomes in older adults?");
    await expect(review.getByRole("radio", { name: "Check" })).toBeChecked();
    await article.locator(".review-sentence", { hasText: cleanText }).getByRole("button", { name: "Hu et al. 2024: open the cited passage" }).first().click();
    await expect(page.getByRole("separator", { name: "Resize the paper" })).toHaveAttribute("aria-valuenow", kept!);
    await page.getByRole("region", { name: "Cited paper" }).getByRole("button", { name: "Close paper" }).click();

    // A new question: the review says it answers the earlier one.
    const changed = page.waitForResponse((response) => response.url().endsWith("/review/question") && response.request().method() === "PUT");
    await question.fill("Does the marker predict outcomes in younger adults?");
    await question.blur();
    expect((await changed).ok()).toBe(true);
    await expect(article).toContainText("This review answers an earlier question: “Does the marker predict outcomes in older adults?”. Write it again to answer the new one.");

    // The review can be deleted, keeping the question.
    await review.getByRole("button", { name: "Delete review" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await expect(article).toHaveCount(0);
    await expect(review.getByRole("button", { name: /^Write review/ })).toBeVisible();
    await expect(question).toHaveValue("Does the marker predict outcomes in younger adults?");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
