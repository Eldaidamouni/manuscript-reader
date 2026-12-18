import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, paperSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("Home leads back to reading, notes, projects, and what is left to finish", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-home-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const headers = { Origin: url };
    const errors: string[] = [];
    page.on("pageerror", ({ message }) => {
      // PDF.js reports this now and then in WebKit when a paper is closed while it loads. It did so before Home too.
      if (!/^UnknownErrorException: null is not an object \(evaluating '\w+\.getPage'\)$/.test(message)) errors.push(message);
    });
    const region = (name: string) => page.getByRole("region", { name, exact: true });
    const screen = (name: string) => page.getByRole("navigation", { name: "Screens" }).getByRole("link", { name, exact: true });

    // Reloading the window while a picture is drawn ends its request with an error, so the test waits for the pictures.
    const drawn = () => page.waitForFunction(() => [...document.querySelectorAll<HTMLCanvasElement>(".home-page canvas")].every(({ width }) => width === 800));
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "Your library is empty" })).toBeVisible();
    await expect(screen("Home")).toHaveAttribute("aria-current", "page");
    await expect(region("To finish")).toHaveCount(0);

    const paper = await importPaperFixture(page.request, url);
    const scanned = await importPaperFixture(page.request, url, "scanned.pdf");
    await page.reload();
    await expect(region("Start reading").getByRole("link")).toHaveCount(2);
    await drawn();

    const put = (id: string, path: string, data?: object) => page.request.put(`${url}/api/papers/${id}/${path}`, { headers, data });
    await put(scanned.id, "opened");
    await put(paper.id, "position", { position: 5.2 });
    await put(paper.id, "opened");
    const highlight = libraryHighlightSchema.parse(await (await page.request.post(`${url}/api/papers/${paper.id}/highlights`, { headers, data: {
      pageNumber: 5, kind: "text", quote: "a passage", color: "green", rects: [{ left: 0.1, top: 0.5, right: 0.5, bottom: 0.52 }],
    } })).json());
    for (const bodyMd of ["Oldest", "Second", "Third"]) await page.request.post(`${url}/api/notes`, { headers, data: { noteType: "free", bodyMd } });
    await page.request.post(`${url}/api/papers/${paper.id}/notes`, { headers, data: { noteType: "highlight", highlightId: highlight.id, bodyMd: "**Newest** of all" } });
    const reference = paperSchema.parse(await (await page.request.post(`${url}/api/references`, { headers, data: { title: "Only a reference", authors: [], journal: null, year: 2020, doi: null, pmid: null, pmcid: null, abstract: null } })).json());
    const project = await (await page.request.post(`${url}/api/projects`, { headers, data: { name: "Review", targetJournal: "JAMA", cslStyle: "ama" } })).json() as { id: string };

    // A cold start: no paper has been opened in this window, so nothing else has prepared PDF.js.
    await page.goto(url);
    const reading = region("Continue reading").getByRole("link");
    await expect(reading).toHaveCount(2);
    await expect(reading.nth(0)).toContainText(paper.title);
    await expect(reading.nth(0)).toContainText("Page 5 of 11");
    await expect(reading.nth(1)).toContainText("Page 1 of 1");
    const ink = () => reading.nth(0).locator("canvas").evaluate((canvas) => {
      const { width, height } = canvas as HTMLCanvasElement;
      const data = (canvas as HTMLCanvasElement).getContext("2d")!.getImageData(0, 0, width, height).data;
      let dark = 0;
      for (let index = 0; index < data.length; index += 4) if (data[index + 3] > 200 && data[index] < 120) dark += 1;
      return width > 300 && dark > 500;
    });
    await expect.poll(ink).toBe(true);
    await drawn();

    const notes = region("Recent notes");
    await expect(notes.getByRole("listitem")).toHaveCount(3);
    await expect(notes.getByRole("listitem").first()).toContainText("Newest of all");
    await expect(notes).not.toContainText("Oldest");
    await expect(region("Projects").getByRole("link", { name: /Review/ })).toContainText("for JAMA");
    await expect(region("To finish").getByRole("link")).toHaveCount(1);
    await region("To finish").getByRole("link", { name: /1 paper without a PDF/ }).click();
    await expect(page).toHaveURL(`${url}/library?status=no-pdf`);
    await expect(page.getByRole("link", { name: reference.title })).toBeVisible();
    await expect(page.getByRole("link", { name: paper.title })).toHaveCount(0);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await expect(page.getByRole("button", { name: "Select all 1" })).toBeVisible();

    // To a note and to a new one.
    await screen("Home").click();
    await notes.getByRole("link", { name: /Second/ }).click();
    await expect(page.getByRole("article", { name: "Note", exact: true })).toContainText("Second");
    await page.goBack();
    await notes.getByRole("link", { name: "New note" }).click();
    await expect(page.getByRole("textbox", { name: "Note text" })).toBeFocused();
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Note text" })).toHaveCount(0);

    // Opening a paper puts it first, at once, and its Back link leads Home.
    await screen("Home").click();
    await reading.nth(1).click();
    await expect(page).toHaveURL(`${url}/paper/${scanned.id}`);
    await expect(page.locator(".page[data-page-number='1'] canvas").first()).toBeVisible();
    await page.getByRole("link", { name: "Back to Home" }).click();
    await expect(page).toHaveURL(`${url}/`);
    await expect(reading.first()).toContainText(scanned.title);
    await reading.nth(1).click();
    await expect(page.getByRole("textbox", { name: "Page number" })).toHaveValue("5");
    // Done papers leave the list.
    await page.getByRole("combobox", { name: "Read status" }).selectOption("done");
    await expect.poll(async () => paperSchema.parse(await (await page.request.get(`${url}/api/papers/${paper.id}`)).json()).readStatus).toBe("done");
    await screen("Home").click();
    await expect(reading).toHaveCount(1);
    await drawn();
    await region("Projects").getByRole("link", { name: /Review/ }).click();
    // The project opens at its first tab, which its address then names.
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}\\?tab=(papers|write)$`));
    // Leaving while a screen still loads is an error in WebKit, so wait for it.
    await expect(page.getByRole("heading", { name: "Review" }).first()).toBeVisible();

    // Addresses from before Home existed.
    await page.goto(`${url}/?q=hypotension`);
    await expect(page).toHaveURL(`${url}/library?q=hypotension`);
    await expect(page.getByRole("searchbox", { name: "Search library" })).toHaveValue("hypotension");
    await page.evaluate((id) => {
      sessionStorage.setItem("reader-places", JSON.stringify({ "/": `/paper/${id}`, list: "/?q=old" }));
      sessionStorage.setItem("reader-opened-from", JSON.stringify({ label: "Library", href: "/?q=old", papers: [{ id, title: "x" }] }));
    }, paper.id);
    await page.goto(`${url}/usage`);
    await expect(screen("Home")).toHaveAttribute("href", "/");
    await screen("Library").click();
    await expect(page).toHaveURL(`${url}/paper/${paper.id}`);
    await page.getByRole("link", { name: "Back to Library" }).click();
    await expect(page).toHaveURL(`${url}/library?q=old`);
    expect(errors).toEqual([]);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
