import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { noteSchema, paperSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { selectFixtureTitle } from "./paper-fixtures";

const cardiologyPath = fileURLToPath(new URL("../fixtures/cardiology.pdf", import.meta.url));
const scannedPath = fileURLToPath(new URL("../fixtures/scanned.pdf", import.meta.url));
const noteText = "Check saffronmeridian as the reviewer keyword.";

test("import, real PDF selection, attached notes, search, and restart persistence", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m1-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  let allowedOrigin: string;
  await page.route("**/*", (route) => new URL(route.request().url()).origin === allowedOrigin
    ? route.continue()
    : route.abort());
  try {
    reader = await startReader(dir);
    allowedOrigin = reader.url;
    await page.goto(reader.url + "/library");
    async function importPdf(path: string, status: number) {
      await page.getByRole("button", { name: "Add paper", exact: true }).click();
      await page.getByLabel("PDF or Word file").setInputFiles(path);
      const saved = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/papers/import");
      await page.getByRole("button", { name: "Import PDF", exact: true }).click();
      const response = await saved;
      expect(response.status()).toBe(status);
      const imported = paperSchema.parse(await response.json());
      await expect(page.getByRole("dialog", { name: "Import PDF" })).toBeHidden();
      await expect(page).toHaveURL(new RegExp(`/paper/${imported.id}$`));
      await page.getByRole("link", { name: "Library", exact: true }).click();
      return imported;
    }

    const paper = await importPdf(cardiologyPath, 201);
    expect(paper.hasTextLayer).toBe(true);
    expect(paper.pageCount).toBeGreaterThan(2);
    const link = page.locator(`a[href="/paper/${paper.id}"]`);
    await expect(link).toBeVisible();
    const duplicate = await importPdf(cardiologyPath, 200);
    expect(duplicate.id).toBe(paper.id);
    await expect(link).toHaveCount(1);
    const scan = await importPdf(scannedPath, 201);
    expect(scan.hasTextLayer).toBe(false);
    await expect(page.getByText("Scanned", { exact: true })).toBeVisible();
    await expect(page.getByText("2 papers", { exact: true })).toBeVisible();

    await link.click();
    await selectFixtureTitle(page);
    const menu = page.getByRole("toolbar", { name: "Selection actions" });
    await expect(menu).toBeVisible();
    const frame = page.getByRole("region", { name: "Paper PDF" });
    const [menuBox, frameBox] = [await menu.boundingBox(), await frame.boundingBox()];
    if (!menuBox || !frameBox) throw new Error("The selection menu or PDF is missing.");
    expect(menuBox.y).toBeGreaterThanOrEqual(frameBox.y);
    expect(frameBox.width * frameBox.height).toBeGreaterThan(0.55 * 1440 * 1000);
    await page.getByRole("button", { name: "Note", exact: true }).click();

    const editor = page.getByRole("textbox", { name: "Note text" });
    await editor.fill(noteText);
    const noteResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/notes"));
    const response = await noteResponse;
    expect(response.status()).toBe(201);
    const note = noteSchema.parse(await response.json());
    expect(note.bodyMd).toBe(noteText);
    expect(note.highlightId).toBeTruthy();
    expect(note.pageNumber).toBe(1);
    await expect(page.getByTestId("paper-highlight").locator(".TextHighlight__part").first()).toBeVisible();

    const articlePath = new URL(page.url()).pathname;
    await page.goto("about:blank");
    await reader.stop();
    reader = await startReader(dir);
    allowedOrigin = reader.url;
    await page.goto(reader.url + articlePath);
    await expect(page.getByTestId("paper-highlight").locator(".TextHighlight__part").first()).toBeVisible();
    await expect(page.getByText(noteText, { exact: true })).toBeVisible();
    const attached = await page.request.get(reader.url + `/api/papers/${paper.id}/notes`);
    expect(noteSchema.array().parse(await attached.json())).toContainEqual(note);
    const exported = await page.request.get(reader.url + `/api/papers/${paper.id}/notes.md`);
    expect(await exported.text()).toContain(noteText);

    await page.goto(reader.url + "/library");
    const search = page.getByRole("searchbox", { name: "Search library" });
    for (const term of ["Kaplan", "saffronmeridian"]) {
      const searched = page.waitForResponse((result) => {
        const url = new URL(result.url());
        return url.pathname === "/api/papers" && url.searchParams.get("q") === term;
      });
      await search.fill(term);
      const result = await searched;
      expect(paperSchema.array().parse(await result.json()).map(({ id }) => id)).toEqual([paper.id]);
      await expect(page.locator(`a[href="/paper/${paper.id}"]`)).toBeVisible();
      await expect(page.locator(`a[href="/paper/${scan.id}"]`)).toHaveCount(0);
    }
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
