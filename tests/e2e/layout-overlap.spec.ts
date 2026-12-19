import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

/**
 * M85: no control or label sits on top of another, on any screen, at a laptop's width, a small window's and a wide one,
 * nor in the paper beside a review at its narrowest. The owner found the reader's toolbar overlapping there.
 */

/** Pairs of visible controls and labels that cover each other by more than a sliver, described for the report. */
const overlaps = (page: Page) => page.evaluate(() => {
  const seen = (element: Element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    // checkVisibility knows what is not drawn: inside a closed <details> menu, display none, visibility hidden, transparent.
    return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })
      && box.width > 1 && box.height > 1 && style.visibility !== "hidden" && Number(style.opacity) > 0.05
      && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  };
  const items = [...document.querySelectorAll([
    "button", "a", "input", "select", "textarea", "[role=button]", "[role=tab]", "label", "h1", "h2", "h3", ".status-label",
    ":is(header, nav, [role=toolbar], [class*=toolbar]) :is(span, small, strong, b, p):not(:has(*))",
  ].join(", "))].filter(seen);
  const name = (element: Element) => {
    const text = (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    return `${element.tagName.toLowerCase()}${element.className && typeof element.className === "string" ? "." + element.className.split(" ")[0] : ""} “${text}”`;
  };
  const found: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const [a, b] = [items[i], items[j]];
      if (a.contains(b) || b.contains(a)) continue;
      // A label and the control it names, or a button inside a label, are one thing.
      if (a.closest("label") === b.closest("label") && a.closest("label")) continue;
      const [x, y] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
      const width = Math.min(x.right, y.right) - Math.max(x.left, y.left);
      const height = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
      if (width > 2 && height > 2) found.push(`${name(a)} × ${name(b)} (${Math.round(width)}×${Math.round(height)})`);
    }
  }
  // Cut off: a control that runs past the edge of a box that hides what overflows (not one that scrolls), or the window.
  const scrolls = (element: Element) => {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth) return true;
    }
    return false;
  };
  for (const element of items) {
    const box = element.getBoundingClientRect();
    if (scrolls(element)) continue;
    if (box.left < -1 || box.right > innerWidth + 1) {
      found.push(`${name(element)} runs past the window's edge`);
      continue;
    }
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (!/hidden|clip/.test(style.overflowX)) continue;
      const edge = parent.getBoundingClientRect();
      if (box.left < edge.left - 2 || box.right > edge.right + 2) found.push(`${name(element)} is cut off by ${name(parent)}`);
      break;
    }
  }
  return found;
});

test("no control covers another on any screen, at 760, 1024 and 1440 px, nor beside a review (M85)", async ({ page }, info) => {
  test.setTimeout(240_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-overlap-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake", LITERATURE_PROVIDER: "fake", REFERENCES_PROVIDER: "fake" });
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
    await page.request.put(`${url}/api/projects/${project.id}/review/question`, { headers, data: { question: "Does the marker predict outcomes?" } });

    const screens = [
      "/", "/library", `/paper/${paper.id}`, "/literature", "/projects", "/notes", "/usage", "/settings", "/settings?tab=literature", "/settings?tab=data", "/settings?tab=keys",
      ...["papers", "evidence", "review", "write", "ask"].map((tab) => `/projects/${project.id}?tab=${tab}`),
    ];
    const report: string[] = [];
    for (const width of [760, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const screen of screens) {
        await page.goto(url + screen);
        await page.waitForTimeout(700);
        for (const pair of await overlaps(page)) report.push(`${width} ${screen.replace(project.id, "P").replace(paper.id, "X")}: ${pair}`);
        await writeFile(info.outputPath("overlaps.txt"), report.join("\n"));
      }
    }

    // States inside screens: the three ways to find articles, and a paper with its notes panel and outline open.
    const states: [string, () => Promise<void>][] = [
      ...(["Search a topic", "Find these papers", "Follow citations"] as const).map((mode): [string, () => Promise<void>] => [`find articles: ${mode}`, async () => {
        await page.goto(`${url}/projects/${project.id}?tab=papers`);
        await page.getByRole("button", { name: "Find articles" }).click();
        await page.getByRole("radio", { name: mode }).check();
      }]),
      ["paper with its panels", async () => {
        await page.goto(`${url}/paper/${paper.id}`);
        await page.getByRole("button", { name: "Contents" }).click();
      }],
    ];
    for (const width of [760, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [label, open] of states) {
        await open();
        await page.mouse.move(5, 5);
        await page.waitForTimeout(600);
        for (const pair of await overlaps(page)) report.push(`${width} ${label}: ${pair}`);
      }
    }

    // The paper beside the review, at its narrowest and at its default share, on a laptop's width.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${url}/projects/${project.id}?tab=review`);
    const write = page.getByRole("button", { name: /^Write review \(up to / });
    await write.click();
    const article = page.getByRole("article", { name: "Literature review" });
    await expect(article).toBeVisible({ timeout: 90_000 });
    // The paper with a PDF, so its toolbar shows.
    await article.locator(".review-cite", { hasText: "Hu" }).first().click();
    await expect(page.getByRole("region", { name: "Cited paper" })).toBeVisible();
    const pane = page.getByRole("region", { name: "Cited paper" });
    // Jump to another page, so the reader's "Page 1" return button shows, as in the owner's screenshot.
    const pageField = pane.getByRole("textbox", { name: "Page number" });
    await pageField.fill("5");
    await pageField.press("Enter");
    await expect(pane.getByRole("button", { name: "Back to where you were" })).toBeVisible();
    const divider = page.getByRole("separator", { name: "Resize the paper" });
    await divider.focus();
    for (let press = 0; press < 5; press += 1) await page.keyboard.press("ArrowLeft");
    // From three quarters of the width down to a quarter, five points at a time.
    for (let share = 75; share >= 25; share -= 5) {
      await expect(divider).toHaveAttribute("aria-valuenow", String(share));
      // The mouse is moved off the paper: a list that opens on hover (the outline) covers its own edge by design.
      await page.mouse.move(5, 5);
      await page.waitForTimeout(300);
      for (const pair of await overlaps(page)) report.push(`1440 review+paper ${share}%: ${pair}`);
      if (share % 25 === 0) await page.screenshot({ path: info.outputPath(`review-paper-${share}.png`) });
      if (share > 25) await page.keyboard.press("ArrowRight");
    }

    // Check mode, with a sentence's note open under it, at a laptop's width and a small window's.
    await page.getByRole("radio", { name: "Check" }).check();
    for (const width of [1440, 760]) {
      await page.setViewportSize({ width, height: 900 });
      await page.getByRole("button", { name: "Next sentence to check" }).click();
      await page.mouse.move(5, 5);
      await page.waitForTimeout(400);
      for (const pair of await overlaps(page)) report.push(`${width} review check: ${pair}`);
      await page.screenshot({ path: info.outputPath(`review-check-${width}.png`) });
    }

    await writeFile(info.outputPath("overlaps.txt"), report.join("\n"));
    expect(report, report.join("\n")).toEqual([]);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
