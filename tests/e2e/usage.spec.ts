import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { AiUsage } from "../../src/shared/ai";
import { startReader } from "./local-server";

// A busy month, like the owner's: 33 papers and 50 recent requests made the page about nine screens long (M74).
function busyMonth(month: string): AiUsage {
  const totals = (cost: number) => ({ requests: 2, inputTokens: 1000, outputTokens: 200, costMicros: cost, unknownCostRequests: 0 });
  return {
    month, estimated: false, ...totals(3_300_000),
    days: [{ key: `${month}-02`, label: "", ...totals(3_300_000) }],
    features: [{ key: "summary", label: "Paper summaries", ...totals(3_300_000) }],
    models: [{ key: "model", label: "Example model", ...totals(3_300_000) }],
    papers: Array.from({ length: 33 }, (_, n) => ({ key: `paper-${n + 1}`, label: `Example paper ${n + 1}`, ...totals(100_000 * (33 - n)) })),
    recent: Array.from({ length: 50 }, (_, n) => ({
      id: `request-${n + 1}`, createdAt: new Date(Date.UTC(2026, 0, 2, 12, 59 - n)).toISOString(), feature: "Paper summaries",
      paperId: "paper-1", paperTitle: `Request title ${n + 1}`, model: "model", inputTokens: 1000, outputTokens: 200, costMicros: 60_000, estimated: false,
    })),
  };
}

test("Usage shows the costliest papers and latest requests first, with limits near the top", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-usage-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    await page.route(/\/api\/usage\?month=/, (route) => route.fulfill({ json: busyMonth(new URL(route.request().url()).searchParams.get("month")!) }));
    await page.setViewportSize({ width: 1280, height: 800 });
    // The old address opens Settings' "AI and usage" tab with the details shown (M86).
    await page.goto(`${reader.url}/usage`);
    await expect(page).toHaveURL(`${reader.url}/settings?tab=ai&usage=details`);
    const region = (name: string) => page.getByRole("region", { name, exact: true });

    // Limits come right after the month's total, before the long lists.
    await expect(region("Monthly limits")).toBeVisible();
    await expect(region("Cost by day")).toBeVisible();
    const top = async (name: string) => (await region(name).boundingBox())!.y;
    expect(await top("Monthly limits")).toBeLessThan(await top("Cost by day"));

    const papers = region("By paper");
    await expect(papers.getByRole("listitem")).toHaveCount(5);
    await expect(papers.getByRole("listitem").first()).toContainText("Example paper 1");
    const requests = region("Recent requests");
    await expect(requests.locator("tbody tr")).toHaveCount(10);
    await expect(requests.locator("tbody tr").first()).toContainText("Request title 1");

    // Usage is about two screens until the owner asks for more (inside Settings since M86, so its own part is measured).
    expect((await region("Usage").boundingBox())!.height).toBeLessThan(800 * 2.6);

    await papers.getByRole("button", { name: "Show all 33 papers" }).click();
    await expect(papers.getByRole("listitem")).toHaveCount(33);
    await papers.getByRole("button", { name: "Show fewer" }).click();
    await expect(papers.getByRole("listitem")).toHaveCount(5);
    await requests.getByRole("button", { name: "Show all 50 requests" }).click();
    await expect(requests.locator("tbody tr")).toHaveCount(50);

    // A month with few papers shows no button.
    await page.unroute(/\/api\/usage\?month=/);
    await page.route(/\/api\/usage\?month=/, (route) => {
      const month = busyMonth(new URL(route.request().url()).searchParams.get("month")!);
      return route.fulfill({ json: { ...month, papers: month.papers.slice(0, 5), recent: month.recent.slice(0, 10) } });
    });
    await page.getByRole("button", { name: "Previous month" }).click();
    await expect(region("By paper").getByRole("listitem")).toHaveCount(5);
    await expect(page.getByRole("button", { name: /^Show all/ })).toHaveCount(0);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
