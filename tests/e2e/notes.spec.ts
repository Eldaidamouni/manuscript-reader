import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema } from "../../src/shared/library";
import { noteEntrySchema } from "../../src/shared/notes";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("find every note in one list, edit it, open its highlight, and export what is shown", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-notes-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const headers = { Origin: url };
    const send = async (method: "post" | "put", path: string, data: object) => (await (await page.request[method](url + path, { headers, data })).json()) as unknown;
    const all = async () => noteEntrySchema.array().parse(await (await page.request.get(url + "/api/notes/all")).json());
    const paper = await importPaperFixture(page.request, url);
    const scanned = await importPaperFixture(page.request, url, "scanned.pdf");
    const highlight = libraryHighlightSchema.parse(await send("post", `/api/papers/${paper.id}/highlights`, {
      pageNumber: 5, kind: "text", quote: "a highlighted passage", color: "blue", rects: [{ left: 0.1, top: 0.5, right: 0.5, bottom: 0.52 }],
    }));
    await send("post", `/api/papers/${paper.id}/notes`, { bodyMd: "**Competing risks** used Fine-Gray.", noteType: "highlight", sectionHint: "methods", highlightId: highlight.id, tags: ["methods"] });
    await send("post", `/api/papers/${scanned.id}/notes`, { bodyMd: "Reference values differ.", noteType: "paper" });
    const project = await send("post", "/api/projects", { name: "Review", targetJournal: null, cslStyle: "ama" }) as { id: string };
    await send("put", `/api/projects/${project.id}/papers`, { paperIds: [paper.id] });

    await page.goto(url + "/library");
    await page.getByRole("link", { name: "Notes", exact: true }).click();
    const list = page.getByRole("list", { name: "All notes" });
    await expect(list.getByRole("button")).toHaveCount(2);

    // A new note is ready to write in, and saves itself.
    const body = page.getByRole("textbox", { name: "Note text" });
    const detail = page.getByRole("article", { name: "Note", exact: true });
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await expect(body).toBeFocused();
    await expect(list.getByRole("button")).toHaveCount(3);
    await page.keyboard.press("Escape");
    await expect(list.getByRole("button")).toHaveCount(2);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.keyboard.type("An idea for later");
    await expect(detail.getByText("Saved", { exact: true })).toBeVisible();
    await page.keyboard.type("!");
    await page.reload();
    await expect(list.getByRole("button")).toHaveCount(3);
    await expect(detail).toContainText("An idea for later!");
    await expect(detail).toContainText("No paper");
    expect((await all())[0]).toMatchObject({ bodyMd: "An idea for later!", paperId: null, noteType: "free" });

    await page.getByRole("combobox", { name: "Paper" }).selectOption("none");
    await expect(list.getByRole("button")).toHaveCount(1);
    await page.getByRole("button", { name: "Clear" }).click();
    await page.getByRole("combobox", { name: "Project" }).selectOption({ label: "Review" });
    await expect(list.getByRole("button")).toHaveCount(1);
    await page.getByRole("combobox", { name: "Project" }).selectOption("");
    const search = page.getByRole("searchbox", { name: "Search notes" });
    await search.fill("highlighted HU");
    await expect(list.getByRole("button")).toHaveCount(1);
    await expect(detail.locator("blockquote").first()).toHaveText("a highlighted passage");
    await expect(detail.locator("strong").first()).toHaveText("Competing risks");
    const downloading = page.waitForEvent("download");
    await page.getByRole("link", { name: "Export these" }).click();
    const exported = await readFile(await (await downloading).path(), "utf8");
    expect(exported).toContain("> a highlighted passage\n\n**Competing risks** used Fine-Gray.");
    expect(exported).not.toContain("Reference values");
    expect(exported).not.toContain("An idea for later");

    // The highlight opens in its paper, and Back returns to the same search.
    await detail.getByRole("link", { name: "Open page 5" }).click();
    await expect(page.getByTestId("paper-highlight").locator(".TextHighlight__part").first()).toBeInViewport();
    await page.goBack();
    await expect(search).toHaveValue("highlighted HU");
    await expect(detail).toContainText("Competing risks");

    // Writing in place. The note stays although the search no longer matches it.
    await detail.getByText("used Fine-Gray").click();
    await expect(body).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Death was a competing risk.");
    await search.fill("nothing like this");
    await expect(list.getByRole("button")).toHaveCount(1);
    await search.click();
    await expect(list.getByRole("button")).toHaveCount(0);
    await search.fill("");
    await list.getByRole("button").filter({ hasText: "Death was" }).click();
    await expect(detail).toContainText("Death was a competing risk.");
    const mine = async () => (await all()).find(({ highlightId }) => highlightId === highlight.id);
    await expect.poll(mine).toMatchObject({ bodyMd: "Death was a competing risk.", tags: ["methods"], sectionHint: "methods" });

    // The order of the list stays while a note is written, also when the list is read again.
    const order = async () => (await list.getByRole("button").allInnerTexts()).map((text) => text.split("\n")[0]);
    await page.reload();
    await expect(list.getByRole("button")).toHaveCount(3);
    const before = await order();
    expect(before[2]).toBe("Reference values differ.");
    await list.getByRole("button").nth(2).click();
    await detail.getByText("Reference values differ.").click();
    await page.keyboard.press("ControlOrMeta+ArrowLeft");
    await page.keyboard.type("Local ");
    await expect(detail.getByText("Saved", { exact: true })).toBeVisible();
    const read = page.waitForResponse((response) => response.url().endsWith("/api/notes/all"));
    await detail.getByRole("button", { name: "Add tag" }).click();
    await read;
    await page.keyboard.type("assay");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(body).toBeFocused();
    await detail.getByRole("combobox", { name: "Manuscript section" }).selectOption("discussion");
    await expect.poll(async () => (await all())[0]).toMatchObject({ paperId: scanned.id, tags: ["assay"], sectionHint: "discussion" });
    expect((await order()).slice(0, 2)).toEqual(before.slice(0, 2));

    // A claim and a deletion can be undone, and the note returns to its place.
    const menu = async (name: string) => {
      await detail.getByLabel("More actions for this note").click();
      await detail.getByRole("button", { name }).click();
    };
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await list.getByRole("button").filter({ hasText: "Death was" }).click();
    await menu("Turn into claim");
    await expect.poll(mine).toMatchObject({ noteType: "claim", bodyMd: "> a highlighted passage\n\nPage 5\n\nDeath was a competing risk." });
    await undo.click();
    await expect.poll(mine).toMatchObject({ noteType: "highlight", bodyMd: "Death was a competing risk." });
    const place = (await order()).indexOf("Death was a competing risk.");
    await menu("Delete note");
    await expect(page.getByText("Note deleted")).toBeVisible();
    await expect(list.getByRole("button")).toHaveCount(2);
    await expect.poll(mine).toBeUndefined();
    await undo.click();
    await expect(list.getByRole("button")).toHaveCount(3);
    expect((await order()).indexOf("Death was a competing risk.")).toBe(place);
    await expect(detail.locator("blockquote")).toHaveText("a highlighted passage");
    await expect(detail.getByRole("link", { name: "Open page 5" })).toBeVisible();
    await expect.poll(mine).toMatchObject({ highlightId: highlight.id, tags: ["methods"] });

    // Leaving an emptied note does not delete it, because nothing would offer Undo.
    await detail.getByText("Death was a competing risk.").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.goBack();
    await page.goForward();
    await expect(list.getByRole("button").filter({ hasText: "Death was" })).toHaveCount(1);
    expect(await mine()).toMatchObject({ bodyMd: "Death was a competing risk." });

    await page.setViewportSize({ width: 800, height: 700 });
    // A narrow window shows one side at a time: the chosen note, or the list.
    await expect(list).toBeHidden();
    await page.getByRole("button", { name: "All notes" }).click();
    await expect(detail).toBeHidden();
    await list.getByRole("button").first().click();
    await expect(detail).toBeVisible();
    await expect(list).toBeHidden();
    await page.getByRole("button", { name: "All notes" }).click();
    await expect(list).toBeVisible();
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await expect(body).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(list).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("both screens share what is not saved yet", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-notes-both-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    // The first note of an empty library.
    await page.goto(`${url}/notes`);
    await expect(page.getByText("No notes yet")).toBeVisible();
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await expect(page.getByText("No notes yet")).toHaveCount(0);
    await page.keyboard.type("The very first");
    await expect(page.getByRole("article", { name: "Note", exact: true }).getByText("Saved", { exact: true })).toBeVisible();
    // Escape closes an open menu first, and then the note.
    const text = page.getByRole("textbox", { name: "Note text" });
    await page.locator(".note-menu").evaluate((element) => { (element as HTMLDetailsElement).open = true; });
    await page.keyboard.press("Escape");
    await expect(page.locator(".note-menu[open]")).toHaveCount(0);
    await expect(text).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(text).toHaveCount(0);
    await page.getByLabel("More actions for this note").click();
    await page.getByRole("button", { name: "Delete note" }).click();
    await expect(page.getByText("No notes yet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();

    const paper = await importPaperFixture(page.request, url);
    const all = async () => noteEntrySchema.array().parse(await (await page.request.get(url + "/api/notes/all")).json());
    const detail = page.getByRole("article", { name: "Note", exact: true });
    await page.goto(`${url}/paper/${paper.id}`);
    await page.getByRole("button", { name: "Note about the whole paper" }).click();
    // The server does not answer while the note is written.
    await page.route("**/api/papers/*/notes", (route) => route.request().method() === "POST" ? route.abort() : route.fallback());
    await page.keyboard.type("Typed beside the paper");
    await expect(page.locator(".note-card").getByRole("alert")).toContainText("Not saved");
    await page.getByRole("link", { name: "Notes", exact: true }).click();
    await expect(detail).toContainText("Typed beside the paper");
    await expect(detail.getByRole("alert")).toContainText("Not saved");
    // The same after the page is opened again.
    await page.reload();
    await expect(detail.getByRole("alert")).toContainText("Not saved");
    await page.unroute("**/api/papers/*/notes");
    const sent: string[] = [];
    page.on("request", (request) => { if (request.method() !== "GET") sent.push(request.method()); });
    await detail.getByRole("button", { name: "Try again" }).click();
    await expect.poll(async () => (await all()).map(({ bodyMd, paperId }) => [bodyMd, paperId])).toEqual([["Typed beside the paper", paper.id]]);
    await expect(detail.getByRole("alert")).toHaveCount(0);
    await expect(detail.getByRole("link", { name: "Open paper" })).toBeVisible();
    expect(sent).toEqual(["POST"]);

    // Text that the earlier editor left unsaved waits for a choice.
    await page.evaluate(() => localStorage.setItem("reader-unsaved:notes:standalone", JSON.stringify({
      new: { body: "A forgotten idea", tags: "", noteType: "free", sectionHint: "", changedAt: 1 },
    })));
    await page.reload();
    const index = page.getByRole("list", { name: "All notes" }).getByRole("button");
    await index.filter({ hasText: "A forgotten idea" }).click();
    await detail.getByRole("button", { name: "Keep" }).click();
    await expect.poll(async () => (await all()).length).toBe(2);
    await expect(index).toHaveCount(2);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("choose, change, and remove the paper of a note", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-notes-paper-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    const scanned = await importPaperFixture(page.request, url, "scanned.pdf");
    const all = async () => noteEntrySchema.array().parse(await (await page.request.get(url + "/api/notes/all")).json());
    const detail = page.getByRole("article", { name: "Note", exact: true });
    const body = page.getByRole("textbox", { name: "Note text" });
    const picker = page.getByRole("dialog", { name: "Choose a paper" });
    const index = page.getByRole("list", { name: "All notes" }).getByRole("button");

    // Before the first word is written.
    await page.goto(`${url}/notes`);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await detail.getByRole("button", { name: "Choose paper" }).click();
    await expect(picker.getByRole("searchbox", { name: "Search papers" })).toBeFocused();
    await page.keyboard.type("orthostatic");
    await expect(picker.getByRole("button", { name: paper.title })).toBeVisible();
    await expect(picker.getByRole("button", { name: scanned.title })).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(detail.getByRole("heading", { name: paper.title })).toBeVisible();
    await expect(body).toBeFocused();
    await page.keyboard.type("Compare the follow-up.");
    await expect.poll(async () => (await all()).map(({ bodyMd, paperId, noteType }) => [bodyMd, paperId, noteType])).toEqual([["Compare the follow-up.", paper.id, "paper"]]);
    await expect(index).toContainText("Hu et al. 2024");

    // While it is written, and without opening it.
    await detail.getByLabel("More actions for this note").click();
    await detail.getByRole("button", { name: "Change paper" }).click();
    await picker.getByRole("button", { name: scanned.title }).click();
    await expect(body).toBeFocused();
    await expect.poll(async () => (await all())[0]).toMatchObject({ paperId: scanned.id, bodyMd: "Compare the follow-up." });
    await page.keyboard.press("Escape");
    await expect(body).toHaveCount(0);
    await detail.getByLabel("More actions for this note").click();
    await detail.getByRole("button", { name: "Change paper" }).click();
    await picker.getByRole("button", { name: "No paper" }).click();
    await expect.poll(async () => (await all())[0]).toMatchObject({ paperId: null, noteType: "free" });
    await expect(detail.getByRole("heading", { name: "No paper" })).toBeVisible();
    await expect(body).toHaveCount(0);
    await detail.getByRole("button", { name: "Choose paper" }).click();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await detail.getByRole("button", { name: "Choose paper" }).click();
    await picker.getByRole("button", { name: paper.title }).click();
    await detail.getByRole("link", { name: "Open paper" }).click();
    await expect(page.locator(".note-card")).toContainText("Compare the follow-up.");
    expect(await all()).toHaveLength(1);

    // A note about a passage stays with its paper.
    const headers = { Origin: url };
    const highlight = libraryHighlightSchema.parse(await (await page.request.post(`${url}/api/papers/${paper.id}/highlights`, { headers, data: {
      pageNumber: 5, kind: "text", quote: "a passage", color: "blue", rects: [{ left: 0.1, top: 0.5, right: 0.5, bottom: 0.52 }],
    } })).json());
    const marked = await (await page.request.post(`${url}/api/papers/${paper.id}/notes`, { headers, data: { noteType: "highlight", highlightId: highlight.id, bodyMd: "About it" } })).json() as { id: string };
    await page.goto(`${url}/notes?note=${marked.id}`);
    await detail.getByLabel("More actions for this note").click();
    await expect(detail.getByRole("button", { name: "Delete note" })).toBeVisible();
    await expect(detail.getByRole("button", { name: "Change paper" })).toHaveCount(0);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
