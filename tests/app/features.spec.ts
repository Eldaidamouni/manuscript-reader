import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { readerStorageSchema } from "../../src/shared/storage";
import { apiKey, startAnthropic } from "../e2e/anthropic-stand-in";
import { selectFixtureTitle } from "../e2e/paper-fixtures";
import { launchApp } from "./launch";
import { startNowhere, startPubMed, startZotero } from "./stand-ins";

// Every outside service points at a local stand-in, so the app never reaches the internet in these tests.
let root: string;
let app: ElectronApplication | undefined;
let nowhere: Awaited<ReturnType<typeof startNowhere>>;
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "reader-app-features-"));
  nowhere = await startNowhere();
});
test.afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = undefined;
  await nowhere.stop();
  await rm(root, { recursive: true, force: true });
});

const offline = () => ({
  CROSSREF_BASE_URL: nowhere.url, UNPAYWALL_BASE_URL: nowhere.url, PMC_BASE_URL: nowhere.url, NCBI_BASE_URL: nowhere.url,
});

async function importSample(page: Page, origin: string) {
  const buffer = await readFile("tests/fixtures/cardiology.pdf");
  const response = await page.request.post(origin + "/api/papers/import", {
    multipart: { file: { name: "cardiology.pdf", mimeType: "application/pdf", buffer } },
  });
  expect(response.status()).toBe(201);
  return paperSchema.parse(await response.json());
}

test("Claude, PubMed, and the theme work in the app", async () => {
  const anthropic = await startAnthropic();
  const pubmed = await startPubMed();
  try {
    const launched = await launchApp(root, { env: { ...offline(), READER_ANTHROPIC_URL: anthropic.url, NCBI_BASE_URL: pubmed.url } });
    app = launched.app;
    const { page, origin } = launched;

    await page.goto(origin + "/settings");
    const claude = page.getByRole("region", { name: "Claude" });
    await claude.getByLabel("Anthropic API key").fill(apiKey);
    await claude.getByRole("button", { name: "Test connection" }).click();
    await expect(claude.getByRole("status")).toContainText("The key works");
    await claude.getByRole("button", { name: "Save", exact: true }).click();
    await expect(claude.getByText("Connected", { exact: true })).toBeVisible();
    const pubmedSettings = page.getByRole("region", { name: "PubMed and free PDFs" });
    await pubmedSettings.getByLabel("Your email").fill("reader@example.test");
    await pubmedSettings.getByRole("button", { name: "Save email" }).click();
    await expect(pubmedSettings.getByText("Saved. You can search PubMed.")).toBeVisible();

    await page.getByRole("radiogroup", { name: "Theme" }).getByText("Dark", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    // PubMed through the stand-in.
    await page.goto(origin + "/literature");
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("orthostatic hypotension elderly");
    await page.getByRole("button", { name: "Search these words as typed" }).click();
    await expect(page.getByRole("list", { name: "Articles" }).getByRole("listitem")).toHaveCount(20);
    expect(pubmed.requests.some((request) => request.includes("esearch.fcgi"))).toBe(true);

    // Ask Claude about a paper.
    const paper = await importSample(page, origin);
    await page.goto(`${origin}/paper/${paper.id}`);
    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    const chat = page.getByRole("region", { name: "Ask AI", exact: true });
    await chat.getByRole("button", { name: "Allow Claude for this paper" }).click();
    await chat.getByRole("textbox", { name: "Question" }).fill("How long was follow-up?");
    await chat.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(chat.getByRole("article")).toContainText("6.2 years");
    await expect(chat.getByRole("article")).toContainText("$0.060");
    expect(anthropic.questions).toHaveLength(1);
    // The key never reaches the page.
    expect(await page.content()).not.toContain(apiKey);
  } finally {
    await anthropic.stop();
    await pubmed.stop();
  }
});

test("drop, copy, evidence exports, the weekly archive, and restore work in the app", async () => {
  const launched = await launchApp(root, { env: offline() });
  app = launched.app;
  const { page, origin } = launched;

  // Drop a PDF on the window.
  await page.goto(origin + "/library");
  const bytes = (await readFile("tests/fixtures/cardiology.pdf")).toString("base64");
  const transfer = await page.evaluateHandle((data) => {
    const binary = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    const dropped = new DataTransfer();
    dropped.items.add(new File([binary], "dropped.pdf", { type: "application/pdf" }));
    return dropped;
  }, bytes);
  const imported = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/papers/import");
  await page.locator("main").dispatchEvent("dragenter", { dataTransfer: transfer });
  await page.locator("main").dispatchEvent("dragover", { dataTransfer: transfer });
  await page.locator("main").dispatchEvent("drop", { dataTransfer: transfer });
  await page.getByRole("dialog").getByRole("button", { name: /^Import/ }).click();
  const paper = paperSchema.parse(await (await imported).json());
  await expect(page).toHaveURL(`${origin}/paper/${paper.id}`);

  // Copy a passage with its citation. The Mac's clipboard is put back afterwards.
  const before = await app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Copy with citation" }).first().click();
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toMatch(/on long-term prognosis of elderly[\s\S]*Hu/);
  } finally {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), before);
  }

  // The evidence table exports to Excel and Word.
  await page.goto(origin + "/evidence");
  const exports = page.getByRole("navigation", { name: "Export evidence table" });
  for (const format of ["Excel", "Word"]) {
    if (!await exports.isVisible()) await page.locator("summary", { hasText: /^Export/ }).click();
    await exports.getByRole("link", { name: format }).click();
  }
  await expect.poll(async () => (await readdir(join(root, "downloads")).catch(() => [])).sort())
    .toEqual([expect.stringMatching(/\.docx$/), expect.stringMatching(/\.xlsx$/)]);
  for (const name of await readdir(join(root, "downloads"))) {
    expect((await readFile(join(root, "downloads", name))).subarray(0, 2).toString()).toBe("PK");
  }

  // The weekly archive folder comes from the Mac's own folder picker.
  const folder = join(root, "Synced", "Reader Archives");
  await app.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
  }, folder);
  await page.goto(origin + "/settings");
  const storage = page.getByRole("region", { name: "Storage" });
  await storage.getByRole("button", { name: "Choose archive folder" }).click();
  await expect(storage.getByText("Archive folder saved.")).toBeVisible();
  await expect(storage.getByText(/Last saved/)).toBeVisible();
  expect((await readdir(folder)).filter((name) => name.endsWith(".reader.gz"))).toHaveLength(1);

  // Download the whole library, then restore it into another one.
  await storage.getByRole("link", { name: "Download library archive" }).click();
  await expect.poll(async () => (await readdir(join(root, "downloads"))).filter((name) => name.endsWith(".reader.gz"))).toHaveLength(1);
  const [archiveName] = (await readdir(join(root, "downloads"))).filter((name) => name.endsWith(".reader.gz"));
  const archivePath = join(root, "downloads", archiveName);
  expect((await stat(archivePath)).size).toBeGreaterThan(1_000_000);
  await app.close();

  const second = await launchApp(root, { library: "restored", env: offline() });
  app = second.app;
  await second.page.goto(second.origin + "/settings");
  const restoreStorage = second.page.getByRole("region", { name: "Storage" });
  await restoreStorage.getByLabel("Library archive", { exact: true }).setInputFiles(archivePath);
  await second.page.getByRole("dialog", { name: "Restore library archive" }).getByRole("button", { name: "Confirm restore" }).click();
  await expect(restoreStorage.getByText("Library restored.")).toBeVisible();
  const papers = paperSchema.array().parse(await (await second.page.request.get(second.origin + "/api/papers")).json());
  expect(papers.map(({ id }) => id)).toEqual([paper.id]);
  const pdf = await second.page.request.get(`${second.origin}/api/papers/${paper.id}/pdf`);
  expect((await pdf.body()).equals(await readFile("tests/fixtures/cardiology.pdf"))).toBe(true);
  expect(readerStorageSchema.parse(await (await second.page.request.get(second.origin + "/api/storage")).json()).restoreAvailable).toBe(false);
});

test("Zotero import works in the app without any setting", async () => {
  const zotero = await startZotero();
  try {
    const launched = await launchApp(root, { env: offline() });
    app = launched.app;
    const { page, origin } = launched;
    await page.goto(origin + "/library");
    await page.getByRole("button", { name: "Add paper", exact: true }).click();
    await page.getByRole("button", { name: "Import from Zotero" }).click();
    await page.getByLabel("Zotero collection").selectOption("CARDIO01");
    const done = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/references/zotero/import");
    await page.getByRole("button", { name: "Import collection" }).click();
    expect((await done).status()).toBe(200);
    const papers = paperSchema.array().parse(await (await page.request.get(origin + "/api/papers")).json());
    expect(papers.length).toBeGreaterThan(0);
    expect(papers.some(({ fileSha256 }) => fileSha256 !== null)).toBe(true);
  } finally {
    await zotero.stop();
  }
});
