import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture, moreTool } from "./paper-fixtures";

interface ReaderTask {
  startTime: number;
  duration: number;
}

type ObservedWindow = Window & { readerLongTasks?: ReaderTask[] };

async function paintedPage(page: Page, pageNumber: number): Promise<number> {
  const paint = await page.waitForFunction((number) => {
    const pane = document.querySelector(".reader-pdf-frame .PdfHighlighter");
    const canvas = pane?.querySelector<HTMLCanvasElement>(
      `.page[data-page-number="${number}"] .canvasWrapper canvas:not([hidden])`,
    );
    if (!pane || !canvas || !canvas.width || !canvas.height) return false;
    const clip = pane.getBoundingClientRect();
    const paper = canvas.getBoundingClientRect();
    if (Math.min(clip.bottom, paper.bottom) - Math.max(clip.top, paper.top) < 25) return false;

    const context = canvas.getContext("2d");
    if (!context) return false;
    // The fixture draws a black line at y=700 on each 792-point white page.
    // A displayed but unpainted canvas cannot supply both colors at that line.
    const x = Math.floor(canvas.width / 2) - 12;
    const y = Math.floor(canvas.height * (1 - 700 / 792)) - 5;
    const patch = context.getImageData(x, y, 24, 11).data;
    let light = false;
    let dark = false;
    for (let offset = 0; offset < patch.length; offset += 4) {
      const red = patch[offset];
      const green = patch[offset + 1];
      const blue = patch[offset + 2];
      if (patch[offset + 3] < 250) continue;
      if (red < 96 && green < 96 && blue < 96) dark = true;
      if (red > 224 && green > 224 && blue > 224) light = true;
      if (light && dark) return performance.now();
    }
    return false;
  }, pageNumber, { timeout: 10_000 });
  const value = await paint.jsonValue();
  await paint.dispose();
  return Number(value);
}

test("a 300-page PDF paints under three seconds and remains responsive while scrolling and jumping", async ({ page }, info) => {
  test.setTimeout(45_000);
  const directory = await mkdtemp(join(tmpdir(), "reader-performance-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(directory);
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    await page.addInitScript(() => {
      const tasks: ReaderTask[] = [];
      (window as ObservedWindow).readerLongTasks = tasks;
      if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
        const observer = new PerformanceObserver((list) => {
          for (const { startTime, duration } of list.getEntries()) tasks.push({ startTime, duration });
        });
        observer.observe({ type: "longtask", buffered: true });
      }
    });
    const paper = await importPaperFixture(page.request, url, "300-pages.pdf");
    expect(paper.pageCount).toBe(300);
    await page.goto(url + "/paper/" + paper.id, { waitUntil: "commit" });
    const openMs = await paintedPage(page, 1);
    expect(openMs).toBeLessThan(3000);

    const frame = page.getByRole("region", { name: "Paper PDF" });
    const scroller = frame.locator(".PdfHighlighter");
    const zoom = page.getByRole("combobox", { name: "Zoom" });
    await expect(zoom).toHaveValue("page-width");
    const pageOne = frame.locator('.page[data-page-number="1"]');
    const firstHeight = await pageOne.evaluate((element) => element.getBoundingClientRect().height);
    await scroller.hover();
    const beforeWheel = await page.evaluate(() => performance.now());
    await page.mouse.wheel(0, Math.ceil(firstHeight));
    const nextPaint = await paintedPage(page, 2);
    const wheelToPaintMs = nextPaint - beforeWheel;
    expect(wheelToPaintMs).toBeLessThan(1500);
    expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(firstHeight / 2);

    const longestWheelTaskMs = await page.evaluate(async ({ start, stop }) => {
      await new Promise(requestAnimationFrame);
      const tasks = (window as ObservedWindow).readerLongTasks ?? [];
      return Math.max(0, ...tasks.filter(({ startTime, duration }) =>
        startTime <= stop && startTime + duration >= start).map(({ duration }) => duration));
    }, { start: beforeWheel, stop: nextPaint });
    const measurements = { openMs, wheelToPaintMs, longestWheelTaskMs };
    await info.attach("PDF paint measurements", { body: JSON.stringify(measurements), contentType: "application/json" });
    console.log(`300-page PDF: first paint ${openMs.toFixed(1)} ms, wheel to next painted page ${wheelToPaintMs.toFixed(1)} ms, longest wheel task ${longestWheelTaskMs.toFixed(1)} ms.`);

    const pageNumber = page.getByRole("textbox", { name: "Page number" });
    await pageNumber.fill("150");
    await pageNumber.press("Enter");
    await paintedPage(page, 150);

    await frame.press("End");
    await paintedPage(page, 300);
    await frame.press("Home");
    await paintedPage(page, 1);
    await frame.press("PageDown");
    await paintedPage(page, 2);
    await frame.press("PageUp");
    await paintedPage(page, 1);
    await frame.press("f");
    await expect(page.getByRole("searchbox", { name: "Find in PDF" })).toBeFocused();

    await zoom.selectOption("1.5");
    await expect(zoom).toHaveValue("1.5");
    await zoom.selectOption("page-width");
    await page.setViewportSize({ width: 620, height: 900 });
    await expect.poll(() => scroller.evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBeLessThanOrEqual(2);
    await expect(await moreTool(page, "Open PDF to print")).toHaveAttribute("href", `/api/papers/${paper.id}/pdf`);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("long lists draw in parts and still reach the last paper", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-long-list-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const total = 230;
    const paperIds: string[] = [];
    for (let index = 0; index < total; index += 1) {
      const response = await page.request.post(url + "/api/references", { headers: { Origin: url }, data: {
        title: `Cohort number ${String(index).padStart(3, "0")}`, authors: [`Author${String(index).padStart(3, "0")}`], journal: null, year: 2000, doi: null, pmid: null, pmcid: null, abstract: null,
      } });
      expect(response.ok()).toBe(true);
      paperIds.push((await response.json() as { id: string }).id);
    }
    const project = await (await page.request.post(url + "/api/projects", { headers: { Origin: url }, data: { name: "Long", targetJournal: null, cslStyle: "ama" } })).json() as { id: string };
    expect((await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers: { Origin: url }, data: { paperIds } })).ok()).toBe(true);
    await page.goto(url + "/library");
    const rows = page.locator(".paper-row");
    await expect(page.getByText(`${total} papers`)).toBeVisible();
    expect(await rows.count()).toBeLessThan(total);
    await expect(async () => {
      await page.mouse.move(700, 500);
      await page.mouse.wheel(0, 20_000);
      await expect(rows).toHaveCount(total, { timeout: 300 });
    }).toPass();
    // A new search starts from the top again, with every match.
    await page.getByRole("searchbox", { name: "Search library" }).fill("number 229");
    await expect(rows).toHaveCount(1);

    await page.goto(`${url}/projects/${project.id}?tab=evidence`);
    const studies = page.getByRole("rowheader");
    await expect(studies.first()).toBeVisible();
    expect(await studies.count()).toBeLessThan(total);
    await page.locator(".evidence-scroll").hover();
    await expect(async () => {
      await page.mouse.wheel(0, 20_000);
      await expect(studies).toHaveCount(total, { timeout: 300 });
    }).toPass();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
