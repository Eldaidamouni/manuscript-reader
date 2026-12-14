import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, noteSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture, moreTool, selectFixtureTitle } from "./paper-fixtures";

test("undo a new highlight, remove a saved one, restore it with its note, and delete the note", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-highlights-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const paper = await importPaperFixture(page.request, reader.url);
    const api = `${reader.url}/api/papers/${paper.id}`;
    const highlights = async () => libraryHighlightSchema.array().parse(await (await page.request.get(api + "/highlights")).json());
    const notes = async () => noteSchema.array().parse(await (await page.request.get(api + "/notes")).json());
    await page.goto(`${reader.url}/paper/${paper.id}`);
    const mark = page.getByTestId("paper-highlight").locator(".TextHighlight__part").first();
    const undo = page.getByRole("button", { name: "Undo", exact: true });

    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Highlight green" }).click();
    await expect(mark).toBeVisible();
    await undo.click();
    await expect(mark).toHaveCount(0);
    expect(await highlights()).toHaveLength(0);
    await expect(undo).toHaveCount(0);

    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Note", exact: true }).click();
    await page.getByRole("textbox", { name: "Note text" }).fill("Keep this thought.");
    await expect.poll(async () => (await notes()).map(({ bodyMd }) => bodyMd)).toEqual(["Keep this thought."]);
    await page.getByRole("textbox", { name: "Note text" }).press("Escape");
    await expect(page.getByRole("region", { name: "Notes", exact: true }).getByRole("paragraph").filter({ hasText: "Keep this thought." })).toBeVisible();
    const [saved] = await highlights();

    const menu = page.getByRole("toolbar", { name: "Highlight actions" });
    await mark.click({ force: true });
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await mark.click({ force: true });
    await menu.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("Highlight removed. Its note was kept.")).toBeVisible();
    await expect(mark).toHaveCount(0);
    expect(await notes()).toMatchObject([{ highlightId: null, bodyMd: "Keep this thought." }]);

    await page.keyboard.press("ControlOrMeta+z");
    await expect(mark).toBeVisible();
    expect(await highlights()).toEqual([saved]);
    expect(await notes()).toMatchObject([{ highlightId: saved.id }]);

    await page.getByRole("button", { name: "Highlights and bookmarks" }).click();
    await page.getByRole("button", { name: "Remove highlight on page 1" }).click();
    await expect(page.getByText("No highlights yet.")).toBeVisible();
    await page.getByLabel("More actions for this note").click();
    await page.getByRole("button", { name: "Delete note" }).click();
    await expect(page.getByText("Note deleted")).toBeVisible();
    await expect.poll(notes).toEqual([]);

    // The permanent buttons step through every change, even after a visit to another screen.
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await page.goBack();
    const undoChange = () => moreTool(page, "Undo highlight change");
    const redoChange = () => moreTool(page, "Redo highlight change");
    await expect(await redoChange()).toBeDisabled();
    await (await undoChange()).click();
    await expect(mark).toBeVisible();
    expect(await highlights()).toEqual([saved]);
    await (await undoChange()).click();
    await expect(mark).toHaveCount(0);
    expect(await highlights()).toEqual([]);
    await expect(await undoChange()).toBeDisabled();
    await (await redoChange()).click();
    await expect(mark).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(mark).toHaveCount(0);
    await expect(await redoChange()).toBeDisabled();

    // A new highlight after an undo starts a new line of changes.
    await (await undoChange()).click();
    await expect(mark).toBeVisible();
    await page.request.delete(`${api}/highlights/${saved.id}`);
    await (await undoChange()).click();
    await expect(page.getByText(/could not find this item/)).toBeVisible();
    await expect(mark).toHaveCount(0);
    await expect(await undoChange()).toBeDisabled();
    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Highlight blue" }).click();
    await expect(mark).toBeVisible();
    await expect(await redoChange()).toBeDisabled();
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
