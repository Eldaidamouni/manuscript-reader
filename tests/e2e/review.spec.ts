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

test("Review: write a review, see what Reader flags, and open each cited passage beside it (M78)", async ({ page }) => {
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

    // What Reader flags is shown, not hidden.
    await expect(article).toContainText("987654");
    await expect(article.locator('.review-sentence[data-state="issue"]')).toHaveCount(sentences.filter(({ issues }) => issues.length).length + [...view.review!.bottomLine, ...view.review!.gaps].filter(({ issues }) => issues.length).length);
    await expect(article.getByRole("region", { name: "Where the evidence is thin" })).toBeVisible();
    await expect(article.getByRole("region", { name: "Bottom line" })).toBeVisible();
    // Each section names its papers by how much of each was read.
    const sources = article.locator(".review-section .review-sources").first();
    await expect(sources).toContainText(/(Read in full|Shortened): [^·]*Hu et al\. 2024/);
    await expect(sources).toContainText("Zed 2020");
    await expect(article).not.toContainText("This review answers an earlier question");
    await expect(article).toContainText(/sentences? needs? a look/);

    // A flagged sentence's card says why.
    const missingText = missing!.text.split("[@")[0].trim();
    await article.locator(".review-sentence", { hasText: missingText }).getByRole("button", { name: "Problems with this sentence" }).click();
    const card = page.getByRole("region", { name: "This sentence" });
    await expect(card).toContainText("Not found in the paper");
    await expect(card).toContainText("Quote not found in the paper");

    // A citation opens its paper beside the review, at the quoted passage.
    const cleanText = clean!.text.split("[@")[0].trim();
    await article.locator(".review-sentence", { hasText: cleanText }).getByRole("button", { name: "Hu et al. 2024: open the cited passage" }).first().click();
    const pane = page.getByRole("region", { name: "Cited paper" });
    await expect(pane.getByRole("heading", { name: "Hu et al. 2024" })).toBeVisible();
    await expect(page.locator(".project-review")).toHaveAttribute("data-aside", "paper");
    await expect(card).toContainText(`Page ${clean!.cites[0].quotes.find(({ pageNumber }) => pageNumber)!.pageNumber}`);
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

    // The next citation switches the paper.
    await article.locator(".review-sentence", { hasText: missingText }).getByRole("button", { name: "Zed 2020: open the cited passage" }).click();
    await expect(pane.getByRole("heading", { name: "Zed 2020" })).toBeVisible();
    await expect(pane).toContainText("No PDF attached.");

    // Close returns the review to full width.
    await pane.getByRole("button", { name: "Close paper" }).click();
    await expect(pane).toHaveCount(0);
    await card.getByRole("button", { name: "Close sentence" }).click();
    await expect(page.locator(".project-review")).not.toHaveAttribute("data-aside", /./);

    // Opening the paper beside the review left where reading stopped as it was.
    expect(paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).readingPosition).toBe(before);

    // After a reload the review and its question are still there.
    await page.reload();
    await expect(article).toBeVisible();
    await expect(question).toHaveValue("Does the marker predict outcomes in older adults?");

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
