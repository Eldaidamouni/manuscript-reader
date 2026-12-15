import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startPubMed } from "../app/stand-ins";
import { startReader } from "./local-server";

test("Find papers shows PubMed's total, loads more, and keeps them with the past search", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-m40-e2e-"));
  const pubmed = await startPubMed({ total: 45 });
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    // The real PubMed adapter, pointed at a stand-in on this computer.
    reader = await startReader(dir, {
      LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "live", NCBI_EMAIL: "reader@example.test", NCBI_BASE_URL: pubmed.url,
    });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    await page.goto(url + "/literature");
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("orthostatic hypotension elderly");
    await page.getByRole("button", { name: "Search these words as typed" }).click();

    const region = page.getByRole("region", { name: "PubMed results" });
    const list = region.getByRole("list", { name: "Articles" });
    const items = list.locator(":scope > li:not(.load-more)");
    await expect(items).toHaveCount(20);
    await expect(region.getByRole("status")).toHaveText("Showing 20 of 45");

    await region.getByRole("button", { name: "Load 20 more" }).click();
    await expect(items).toHaveCount(40);
    await expect(region.getByRole("status")).toHaveText("Showing 40 of 45");
    // More are added below, in PubMed's best-match order.
    await expect(items.nth(20)).toContainText("Stand-in article 21");
    await expect(items.nth(39)).toContainText("Stand-in article 40");

    // Newest first sorts only what is loaded, and says so while PubMed has more.
    await region.getByRole("combobox", { name: "Order" }).selectOption("newest");
    await expect(region.getByText("Newest first sorts only these 40.")).toBeVisible();
    await region.getByRole("combobox", { name: "Order" }).selectOption("relevance");
    await expect(region.getByText(/Newest first sorts only/)).toHaveCount(0);

    // At narrow widths the button is still at the end of the list.
    await page.setViewportSize({ width: 700, height: 800 });
    const button = region.getByRole("button", { name: "Load 5 more" });
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport();
    await button.click();
    await expect(items).toHaveCount(45);
    await expect(region.getByRole("status")).toHaveText("45 articles");
    await expect(region.getByRole("button", { name: /^Load \d+ more$/ })).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 1000 });

    const searches = pubmed.requests.filter((request) => request.includes("esearch.fcgi"));
    expect(searches).toHaveLength(3);

    // Reopened from Past searches, the search keeps its 45 articles and the total.
    await page.getByRole("button", { name: "New search" }).click();
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("orthostatic hypotension falls");
    await page.getByRole("button", { name: "Search these words as typed" }).click();
    await expect(region.getByRole("status")).toHaveText("Showing 20 of 45");
    await page.getByText("Past searches").click();
    await page.getByRole("list", { name: "Past searches" }).getByRole("button", { name: /orthostatic hypotension elderly/ }).click();
    await expect(items).toHaveCount(45);
    await expect(region.getByRole("status")).toHaveText("45 articles");
    await page.reload();
    await expect(items).toHaveCount(45);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await pubmed.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a summary says when more articles were loaded after it", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-m40-summary-e2e-"));
  const pubmed = await startPubMed({ total: 45 });
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, {
      LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "live", NCBI_EMAIL: "reader@example.test", NCBI_BASE_URL: pubmed.url,
    });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    await page.goto(url + "/literature");
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("orthostatic hypotension elderly");
    await page.getByRole("button", { name: "Search these words as typed" }).click();
    const region = page.getByRole("region", { name: "PubMed results" });
    await region.getByRole("button", { name: "Summarize abstracts" }).click();
    const summary = region.getByRole("region", { name: "Summary from abstracts only" });
    await expect(summary).toBeVisible();
    await expect(summary.getByText(/This summary read the first/)).toHaveCount(0);
    const uncited = await summary.getByRole("list", { name: "Articles not cited" }).getByRole("listitem").count();

    await region.getByRole("button", { name: "Load 20 more" }).click();
    await expect(region.getByRole("status")).toHaveText("Showing 40 of 45");
    await region.getByRole("button", { name: "Summary of these abstracts" }).click();
    await expect(summary.getByText("This summary read the first 20 articles. Summarize again to include all 40.")).toBeVisible();
    // The new articles are not called uncited: the summary never read them.
    await expect(summary.getByRole("list", { name: "Articles not cited" }).getByRole("listitem")).toHaveCount(uncited);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await pubmed.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a broad search stops at 100 articles and says how to see others", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-m40-ceiling-e2e-"));
  const pubmed = await startPubMed({ total: 1234 });
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, {
      LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "live", NCBI_EMAIL: "reader@example.test", NCBI_BASE_URL: pubmed.url,
    });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    await page.goto(url + "/literature");
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("orthostatic hypotension");
    await page.getByRole("button", { name: "Search these words as typed" }).click();
    const region = page.getByRole("region", { name: "PubMed results" });
    const items = region.getByRole("list", { name: "Articles" }).locator(":scope > li:not(.load-more)");
    for (const shown of [40, 60, 80, 100]) {
      await region.getByRole("button", { name: "Load 20 more" }).click();
      await expect(items).toHaveCount(shown);
    }
    await expect(region.getByRole("status")).toHaveText("Showing 100 of 1,234");
    await expect(region.getByText("Reader shows the first 100. Narrow the search to see others.")).toBeVisible();
    await expect(region.getByRole("button", { name: /^Load \d+ more$/ })).toHaveCount(0);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await pubmed.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
