import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { manuscriptSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

/** M84: Back and Forward through screens and project tabs, each project's last tab, and a swipe in the app. */

async function addReference(request: APIRequestContext, url: string, title: string) {
  const response = await request.post(url + "/api/references", {
    data: { title, authors: ["Example, Ann"], journal: null, year: 2020, doi: null, pmid: null, pmcid: null, abstract: null },
  });
  expect(response.ok()).toBe(true);
  return paperSchema.parse(await response.json());
}

async function addProject(request: APIRequestContext, url: string, name: string, paperIds: string[] = []) {
  const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name, cslStyle: "ama" } })).json());
  if (paperIds.length) expect((await request.put(`${url}/api/projects/${project.id}/papers`, { data: { paperIds } })).ok()).toBe(true);
  return project;
}

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-back-forward-"));
  const reader = await startReader(dir);
  try {
    await run(reader.url);
  } finally {
    await reader.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

const back = (page: Page) => page.getByRole("button", { name: "Back", exact: true });
const forward = (page: Page) => page.getByRole("button", { name: "Forward", exact: true });
const projectTab = (page: Page, name: string) => page.getByRole("navigation", { name: "Project" }).getByRole("link", { name, exact: true });

test("Back and Forward move through screens and project tabs, and return to the scroll positions", async ({ page }, info) => {
  await withReader(async (url) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const papers = [];
    for (let index = 0; index < 40; index += 1) papers.push(await addReference(page.request, url, `Cohort ${index}`));
    const project = await addProject(page.request, url, "Navigation fixture", papers.map(({ id }) => id));
    const projectPapers = page.getByRole("region", { name: "Project papers" });

    await page.goto(url + "/library");
    await expect(page.getByRole("link", { name: "Cohort 39", exact: true })).toBeVisible();
    // Nowhere to go yet.
    await expect(back(page)).toBeDisabled();
    await expect(forward(page)).toBeDisabled();
    await page.screenshot({ path: info.outputPath("header-1440.png"), clip: { x: 0, y: 0, width: 1440, height: 160 } });

    await page.evaluate(() => window.scrollTo(0, 900));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(800);
    const scrolled = await page.evaluate(() => window.scrollY);

    await page.getByRole("navigation", { name: "Your projects" }).getByRole("link", { name: "Navigation fixture" }).click();
    // A project with papers opens at Write, and its address names the tab so that Back returns to it.
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=write`);
    await expect(back(page)).toBeEnabled();
    await expect(forward(page)).toBeDisabled();
    // The project's list of papers scrolls on its own.
    await page.getByRole("navigation", { name: "Project" }).getByRole("link", { name: /^Papers/ }).click();
    await expect(projectPapers.getByText("Cohort 39")).toBeVisible();
    await projectPapers.evaluate((element) => element.scrollTo(0, 700));
    await expect.poll(() => projectPapers.evaluate((element) => element.scrollTop)).toBeGreaterThan(600);
    const listScrolled = await projectPapers.evaluate((element) => element.scrollTop);
    await projectTab(page, "Review").click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=review`);
    await projectTab(page, "Evidence table").click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=evidence`);

    await back(page).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=review`);
    await expect(projectTab(page, "Review")).toHaveAttribute("aria-current", "page");
    await expect(forward(page)).toBeEnabled();
    await back(page).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=papers`);
    await expect.poll(() => projectPapers.evaluate((element) => element.scrollTop)).toBeGreaterThan(listScrolled - 5);
    await back(page).click();
    await expect(projectTab(page, "Write")).toHaveAttribute("aria-current", "page");
    await back(page).click();
    await expect(page).toHaveURL(url + "/library");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrolled - 5);
    await expect(back(page)).toBeDisabled();

    await forward(page).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=write`);
    await forward(page).click();
    await forward(page).click();
    await forward(page).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=evidence`);
    await expect(forward(page)).toBeDisabled();

    // The keyboard does the same.
    await page.keyboard.press("ControlOrMeta+BracketLeft");
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=review`);
    await page.keyboard.press("ControlOrMeta+BracketRight");
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=evidence`);

    // Opening the screen already shown adds no step to go back through.
    await projectTab(page, "Evidence table").click();
    await back(page).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=review`);

    // A narrow window keeps the arrows under the sidebar button.
    await page.setViewportSize({ width: 760, height: 700 });
    await expect(back(page)).toBeVisible();
    await expect(forward(page)).toBeVisible();
    await page.screenshot({ path: info.outputPath("header-760.png"), clip: { x: 0, y: 0, width: 760, height: 260 } });
  });
});

test("a project opens at the tab used last, unless the link names one", async ({ page }) => {
  await withReader(async (url) => {
    const paper = await addReference(page.request, url, "Alpha trial");
    const project = await addProject(page.request, url, "Tabs fixture", [paper.id]);
    const list = page.getByRole("list", { name: "Manuscript projects" }).getByRole("link", { name: "Tabs fixture" });

    await page.goto(url + "/projects");
    await list.click();
    await expect(projectTab(page, "Write")).toHaveAttribute("aria-current", "page");
    await projectTab(page, "Review").click();
    await expect(projectTab(page, "Review")).toHaveAttribute("aria-current", "page");

    // From the Projects list, from Home, from the sidebar, and after the app opens again.
    await page.goto(url + "/projects");
    await list.click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=review`);
    await page.goto(url + "/");
    await page.getByRole("region", { name: "Projects" }).getByRole("link", { name: /Tabs fixture/ }).click();
    await expect(projectTab(page, "Review")).toHaveAttribute("aria-current", "page");
    await page.goto(url + "/library");
    await page.getByRole("navigation", { name: "Your projects" }).getByRole("link", { name: "Tabs fixture" }).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=review`);
    await page.goto(`${url}/projects/${project.id}`);
    await expect(projectTab(page, "Review")).toHaveAttribute("aria-current", "page");

    // A link to a particular tab wins, and that tab is then the one remembered.
    await page.goto(`${url}/projects/${project.id}?tab=papers`);
    await expect(page.getByRole("navigation", { name: "Project" }).getByRole("link", { name: /^Papers/ })).toHaveAttribute("aria-current", "page");
    await page.goto(`${url}/projects/${project.id}`);
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=papers`);

    // The project's own sidebar entry, clicked while in it, stays on the tab chosen since it opened.
    await projectTab(page, "Write").click();
    await page.getByRole("navigation", { name: "Your projects" }).getByRole("link", { name: "Tabs fixture" }).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=write`);
    await expect(projectTab(page, "Write")).toHaveAttribute("aria-current", "page");
  });
});

test("Back onto a paper returns to where reading stopped, and the editor keeps its own shortcut", async ({ page }, info) => {
  await withReader(async (url) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const paper = await importPaperFixture(page.request, url, "cardiology.pdf");
    const project = await addProject(page.request, url, "Editor fixture", [paper.id]);
    const api = `${url}/api/projects/${project.id}`;
    const opened = manuscriptSchema.parse(await (await page.request.get(api + "/manuscript")).json());
    expect((await page.request.put(api + "/manuscript", { data: { markdown: "## Introduction\n\nFirst line.\n", expectedVersion: opened.version } })).ok()).toBe(true);

    // The link asks for page 2; reading then moves on to page 6.
    await page.goto(`${url}/paper/${paper.id}?page=2`);
    const field = page.getByRole("textbox", { name: "Page number" });
    await expect(field).toHaveValue("2");
    await field.fill("6");
    await field.press("Enter");
    await expect(field).toHaveValue("6");
    await expect.poll(async () => paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).readingPosition ?? 0)
      .toBeGreaterThanOrEqual(6);
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    await page.getByRole("list", { name: "Manuscript projects" }).getByRole("link", { name: "Editor fixture" }).click();
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=write`);

    // ⌘] in the editor indents the line. It does not move to another screen.
    const editor = page.getByRole("textbox", { name: "Manuscript text" });
    await editor.getByText("First line.").click();
    await page.keyboard.press("ControlOrMeta+BracketRight");
    await page.keyboard.press("ControlOrMeta+BracketLeft");
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=write`);

    await back(page).click();
    await expect(page).toHaveURL(`${url}/projects`);
    await back(page).click();
    await expect(page).toHaveURL(`${url}/paper/${paper.id}?page=2`);
    await expect(field).toHaveValue("6");
    // While reading, the sidebar is narrow and the arrows sit under its button.
    await expect(forward(page)).toBeEnabled();
    await page.screenshot({ path: info.outputPath("paper-header-1440.png"), clip: { x: 0, y: 0, width: 1440, height: 260 } });
  });
});

test("in the app, the Go menu and a two-finger swipe move back and forward", async ({ page }) => {
  // The app's window gives the page a way to hear its menu. This stands in for it.
  await page.addInitScript(() => {
    const app = window as unknown as { readerApp: object; readerGo?: (direction: string, by: string) => void };
    app.readerApp = {
      chooseFolder: () => Promise.resolve(null),
      onGo: (listener: (direction: string, by: string) => void) => { app.readerGo = listener; },
    };
  });
  const go = (direction: string, by: string) => page.evaluate(([where, how]) => {
    (window as unknown as { readerGo: (direction: string, by: string) => void }).readerGo(where, how);
  }, [direction, by]);
  // The fingers keep moving, and then glide, after the screen has changed.
  const swipe = async (deltaX: number) => {
    await page.mouse.move(900, 400);
    for (let step = 0; step < 30; step += 1) {
      await page.mouse.wheel(deltaX / 30, 0);
      await page.waitForTimeout(16);
    }
    // The swipe ends when the wheel is quiet.
    await page.waitForTimeout(400);
  };
  await withReader(async (url) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    const paper = await addReference(page.request, url, "Alpha trial");
    for (let index = 0; index < 30; index += 1) await addReference(page.request, url, `Cohort ${index}`);
    const project = await addProject(page.request, url, "Menu fixture", [paper.id]);
    await page.goto(url + "/library");
    await expect(page.getByRole("link", { name: "Cohort 29", exact: true })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 700));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(600);
    const scrolled = await page.evaluate(() => window.scrollY);
    await page.getByRole("link", { name: "Notes", exact: true }).click();
    await expect(page).toHaveURL(url + "/notes");

    await swipe(-300);
    await expect(page).toHaveURL(url + "/library");
    // The rest of the swipe does not stop the list from returning to where it was.
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrolled - 5);
    await swipe(300);
    await expect(page).toHaveURL(url + "/notes");
    // Scrolling down is not a swipe.
    await page.mouse.wheel(40, 400);
    await page.waitForTimeout(400);
    await expect(page).toHaveURL(url + "/notes");

    await go("back", "menu");
    await expect(page).toHaveURL(url + "/library");
    await go("forward", "key");
    await expect(page).toHaveURL(url + "/notes");

    // ⌘[ works from a search field, but belongs to the manuscript editor when it has the focus.
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await expect(page).toHaveURL(url + "/library");
    await page.getByRole("searchbox", { name: "Search library" }).focus();
    await go("back", "key");
    await expect(page).toHaveURL(url + "/notes");
    await page.goto(`${url}/projects/${project.id}?tab=write`);
    await page.getByRole("textbox", { name: "Manuscript text" }).click();
    await go("back", "key");
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(`${url}/projects/${project.id}?tab=write`);
    await go("back", "menu");
    await expect(page).toHaveURL(url + "/notes");
  });
});
