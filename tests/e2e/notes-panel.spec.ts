import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, noteSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture, selectFixtureTitle } from "./paper-fixtures";

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-notes-panel-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("write a note in its card, change it in place, and undo a claim and a deletion", async ({ page }) => {
  test.setTimeout(90_000);
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    const notes = async () => noteSchema.array().parse(await (await page.request.get(`${url}/api/papers/${paper.id}/notes`)).json());
    const panel = page.getByRole("region", { name: "Notes", exact: true });
    const cards = panel.locator(".note-card");
    const body = panel.getByRole("textbox", { name: "Note text" });
    await page.goto(`${url}/paper/${paper.id}`);
    await expect(panel.getByText("Select text in the paper and choose Note")).toBeVisible();

    // The cursor is ready, the passage is shown, and nothing has to be saved by hand.
    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Note", exact: true }).click();
    await expect(body).toBeFocused();
    await expect(cards).toHaveCount(1);
    await expect(cards.locator("blockquote")).toHaveText("on long-term prognosis of elderly");
    await page.keyboard.type("Crude rate.");
    await expect(cards.getByText("Saved", { exact: true })).toBeVisible();
    await expect(body).toBeFocused();
    await page.keyboard.type(" Compare it.");
    await expect.poll(async () => (await notes()).map(({ bodyMd }) => bodyMd)).toEqual(["Crude rate. Compare it."]);
    const [first] = await notes();
    expect(first).toMatchObject({ noteType: "highlight", pageNumber: 1 });
    expect(first.highlightId).toBeTruthy();

    // Tags and section are optional.
    await cards.getByRole("button", { name: "Add tag" }).click();
    const tag = cards.getByRole("combobox", { name: "New tag" });
    await expect(tag).toBeFocused();
    await page.keyboard.type("mortality, crude,");
    await page.keyboard.press("Escape");
    await expect(tag).toHaveCount(0);
    // The cursor goes back to the text, so that Cmd+Z there never reaches the highlights.
    const marks = async () => libraryHighlightSchema.array().parse(await (await page.request.get(`${url}/api/papers/${paper.id}/highlights`)).json()).length;
    await expect(body).toBeFocused();
    await cards.getByRole("button", { name: "Remove tag crude" }).click();
    await expect(body).toBeFocused();
    await page.keyboard.type("?");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(body).toHaveText("Crude rate. Compare it.");
    expect(await marks()).toBe(1);
    await cards.getByRole("combobox", { name: "Manuscript section" }).selectOption("results");
    await expect.poll(async () => (await notes())[0]).toMatchObject({ id: first.id, tags: ["mortality"], sectionHint: "results" });

    // A click elsewhere finishes. A click on the text starts again at its end.
    await page.getByRole("heading", { level: 1 }).click();
    await expect(body).toHaveCount(0);
    await expect(cards).toContainText("Results");
    await cards.getByText("Crude rate. Compare it.").click();
    await expect(body).toBeFocused();
    await page.keyboard.type(" Again.");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(body).toHaveText("Crude rate. Compare it.");
    await page.keyboard.press("Escape");
    await expect(body).toHaveCount(0);
    await expect.poll(async () => (await notes())[0].bodyMd).toBe("Crude rate. Compare it.");

    // A started note that stays empty is not kept.
    await panel.getByRole("button", { name: "Note about the whole paper" }).click();
    await expect(body).toBeFocused();
    await expect(cards).toHaveCount(2);
    // One click leaves the empty note and opens the other one, although the cards move.
    await cards.filter({ hasText: "Crude rate" }).getByText("Crude rate. Compare it.").click();
    await expect(cards).toHaveCount(1);
    await expect(body).toHaveText("Crude rate. Compare it.");
    expect(await notes()).toHaveLength(1);

    await panel.getByRole("button", { name: "Note about the whole paper" }).click();
    await page.keyboard.type("Mostly men.");
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await notes()).length).toBe(2);
    const search = panel.getByRole("searchbox", { name: "Search these notes" });
    await search.fill("MORTALITY crude");
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText("Crude rate");
    await search.fill("nothing like this");
    await expect(panel.getByText("No notes match.")).toBeVisible();
    await search.fill("");
    await expect(cards).toHaveCount(2);

    const firstNow = async () => (await notes()).find(({ id }) => id === first.id);
    const menu = async (name: string) => {
      await cards.first().getByLabel("More actions for this note").click();
      await cards.first().getByRole("button", { name }).click();
    };
    const undo = panel.getByRole("button", { name: "Undo" });
    await menu("Turn into claim");
    await expect(cards.first()).toContainText("Claim");
    await expect.poll(firstNow).toMatchObject({ noteType: "claim", bodyMd: expect.stringMatching(/^> on long-term prognosis of elderly\n\nPage 1\n\nCrude rate\. Compare it\.$/) as unknown });
    await undo.click();
    await expect.poll(firstNow).toMatchObject({ noteType: "highlight", bodyMd: "Crude rate. Compare it." });

    await menu("Delete note");
    await expect(panel.getByText("Note deleted")).toBeVisible();
    await expect(cards).toHaveCount(1);
    await expect.poll(async () => (await notes()).length).toBe(1);
    await undo.click();
    await expect(cards).toHaveCount(2);
    await expect.poll(firstNow).toMatchObject({ highlightId: first.highlightId, tags: ["mortality"], sectionHint: "results", bodyMd: "Crude rate. Compare it." });

    // Emptying a note deletes it. Cmd+Z brings the text back as it was, and leaves the highlight alone.
    await cards.first().getByText("Crude rate. Compare it.").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Escape");
    await expect(panel.getByText("Note deleted")).toBeVisible();
    await expect.poll(async () => (await notes()).length).toBe(1);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await firstNow())?.bodyMd).toBe("Crude rate. Compare it.");
    expect(libraryHighlightSchema.array().parse(await (await page.request.get(`${url}/api/papers/${paper.id}/highlights`)).json())).toHaveLength(1);

    // The last card's menu can be reached.
    await page.setViewportSize({ width: 1100, height: 480 });
    await cards.last().getByLabel("More actions for this note").click();
    const last = cards.last().getByRole("button", { name: "Delete note" });
    await expect(last).toBeInViewport({ ratio: 0.99 });
  });
});

test("typed text survives leaving, closing, and a server that does not answer", async ({ page }) => {
  test.setTimeout(90_000);
  await withReader(async (url) => {
    const paper = await importPaperFixture(page.request, url);
    const address = `${url}/paper/${paper.id}`;
    const bodies = async () => noteSchema.array().parse(await (await page.request.get(`${url}/api/papers/${paper.id}/notes`)).json()).map(({ bodyMd }) => bodyMd);
    const panel = page.getByRole("region", { name: "Notes", exact: true });
    const cards = panel.locator(".note-card");
    const body = panel.getByRole("textbox", { name: "Note text" });
    const start = panel.getByRole("button", { name: "Note about the whole paper" });

    await page.goto(address);
    await start.click();
    await page.keyboard.type("Left in the middle");
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await expect.poll(bodies).toEqual(["Left in the middle"]);
    await page.goto(address);
    await cards.getByText("Left in the middle").click();
    await page.keyboard.type(" of a word");
    await page.reload();
    await expect.poll(bodies).toEqual(["Left in the middle of a word"]);
    await expect(cards).toHaveCount(1);

    // The text stays on the card while it cannot be saved, and after the page is opened again.
    await page.route("**/api/notes/**", (route) => route.abort());
    await cards.getByText("of a word").click();
    await page.keyboard.type(" again");
    await page.keyboard.press("Escape");
    await expect(cards.getByRole("alert")).toContainText("Not saved");
    await expect(cards).toContainText("of a word again");
    await page.reload();
    await expect(cards.getByRole("alert")).toContainText("Not saved");
    await page.unroute("**/api/notes/**");
    await cards.getByRole("button", { name: "Try again" }).click();
    await expect(cards.getByRole("alert")).toHaveCount(0);
    await expect.poll(bodies).toEqual(["Left in the middle of a word again"]);

    // A note deleted in another window comes back with what was typed.
    const [{ id }] = noteSchema.array().parse(await (await page.request.get(`${url}/api/papers/${paper.id}/notes`)).json());
    await cards.getByText("again").click();
    await page.request.delete(`${url}/api/notes/${id}`, { headers: { Origin: url } });
    await page.keyboard.type("!");
    await expect.poll(bodies).toEqual(["Left in the middle of a word again!"]);
    await page.keyboard.press("Escape");
    await expect(body).toHaveCount(0);

    // Text that the earlier editor left unsaved is shown with a choice, and never saved without asking.
    await page.evaluate(([key, noteId]) => localStorage.setItem(`reader-unsaved:notes:${key}`, JSON.stringify({
      [noteId]: { noteId, body: "An older edit", tags: "", noteType: "paper", sectionHint: "", changedAt: 1 },
      new: { body: "A forgotten note", tags: "old", noteType: "paper", sectionHint: "", changedAt: 2 },
    })), [paper.id, id] as const);
    await page.reload();
    await expect(cards).toHaveCount(2);
    await expect(cards.getByText("This text was not saved.")).toHaveCount(2);
    await page.waitForTimeout(1_000);
    expect(await bodies()).toEqual(["Left in the middle of a word again!"]);
    await cards.filter({ hasText: "An older edit" }).getByRole("button", { name: "Discard" }).click();
    await expect(cards.filter({ hasText: "of a word again!" })).toHaveCount(1);
    await cards.filter({ hasText: "A forgotten note" }).getByRole("button", { name: "Keep" }).click();
    await expect.poll(bodies).toEqual(["Left in the middle of a word again!", "A forgotten note"]);
    await page.reload();
    await expect(cards).toHaveCount(2);
    await expect(cards.getByText("This text was not saved.")).toHaveCount(0);
  });
});

test("a card shows its passage, and editing it brings the passage into view", async ({ page }) => {
  await withReader(async (url) => {
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    const api = `${url}/api/papers/${paper.id}`;
    const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP0sAAAAASUVORK5CYII=";
    const add = async (highlight: object, note: object) => {
      const saved = libraryHighlightSchema.parse(await (await page.request.post(`${api}/highlights`, { headers, data: { rects: [{ left: 0.1, top: 0.5, right: 0.4, bottom: 0.52 }], ...highlight } })).json());
      await page.request.post(`${api}/notes`, { headers, data: { noteType: "highlight", highlightId: saved.id, ...note } });
      return saved;
    };
    await add({ kind: "text", color: "green", quote: "a passage on page five", pageNumber: 5 }, { bodyMd: "About five" });
    await add({ kind: "area", color: "pink", imageDataUrl: image, pageNumber: 3 }, { bodyMd: "About a figure" });
    const removed = await add({ kind: "text", color: "blue", quote: "gone", pageNumber: 7 }, { bodyMd: "Its highlight was removed" });
    await page.request.delete(`${api}/highlights/${removed.id}`, { headers });
    await page.request.post(`${api}/notes`, { headers, data: { noteType: "question", bodyMd: Array.from({ length: 30 }, (_, index) => `Line ${index}`).join("\n\n") } });

    await page.goto(`${url}/paper/${paper.id}`);
    const cards = page.getByRole("region", { name: "Notes", exact: true }).locator(".note-card");
    await expect(cards).toHaveCount(4);
    await expect(cards.nth(0).getByRole("img")).toBeVisible();
    await expect(cards.nth(1).locator("blockquote")).toHaveText("a passage on page five");
    await expect(cards.nth(2)).toContainText("Page 7");
    await expect(cards.nth(2).locator("blockquote")).toHaveCount(0);
    await expect(cards.nth(3)).toContainText("Question");
    await cards.nth(3).getByRole("button", { name: "Show more" }).click();
    await expect(page.getByRole("textbox", { name: "Note text" })).toHaveCount(0);
    await cards.nth(3).getByRole("button", { name: "Show less" }).click();

    // A note that is brought back returns to its place between the others.
    await page.request.post(`${api}/notes`, { headers, data: { noteType: "paper", bodyMd: "The last one" } });
    await page.reload();
    await expect(cards).toHaveCount(5);
    await cards.nth(3).getByLabel("More actions for this note").click();
    await cards.nth(3).getByRole("button", { name: "Delete note" }).click();
    await expect(cards).toHaveCount(4);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(cards).toHaveCount(5);
    await expect(cards.nth(3)).toContainText("Question");
    await expect(cards.nth(4)).toContainText("The last one");

    const field = page.getByRole("textbox", { name: "Page number" });
    await expect(page.locator(".page[data-page-number='1'] .textLayer span[role='presentation']").first()).toBeVisible();
    await cards.nth(1).getByText("About five").click();
    await expect(page.getByTestId("paper-highlight").locator(".TextHighlight__part").first()).toBeInViewport();
    await expect(field).toHaveValue("5");
    await expect(page.getByRole("textbox", { name: "Note text" })).toBeFocused();
    await cards.nth(0).getByRole("button", { name: "Page 3" }).click();
    await expect(field).toHaveValue("3");
  });
});
