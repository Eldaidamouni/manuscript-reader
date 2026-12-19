import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { readerStorageSchema } from "../../src/shared/storage";
import { apiKey, startAnthropic } from "../e2e/anthropic-stand-in";
import { selectFixtureTitle } from "../e2e/paper-fixtures";
import { launchApp } from "./launch";
import { startLocalModel, startNowhere, startPubMed, startZotero } from "./stand-ins";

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
  const pubmed = await startPubMed({ total: 45 });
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
    // Settings is in tabs since M86.
    await page.goto(origin + "/settings?tab=literature");
    const pubmedSettings = page.getByRole("region", { name: "Your email" });
    await pubmedSettings.getByLabel("Email for PubMed and free PDFs").fill("reader@example.test");
    await pubmedSettings.getByRole("button", { name: "Save email" }).click();
    await expect(pubmedSettings.getByText("Saved. You can search PubMed.")).toBeVisible();

    await page.goto(origin + "/settings?tab=keys");
    await page.getByRole("radiogroup", { name: "Theme" }).getByText("Dark", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    // PubMed through the stand-in.
    await page.goto(origin + "/literature");
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("orthostatic hypotension elderly");
    await page.getByRole("button", { name: "Search these words as typed" }).click();
    const articles = page.getByRole("list", { name: "Articles" }).locator(":scope > li:not(.load-more)");
    await expect(articles).toHaveCount(20);
    expect(pubmed.requests.some((request) => request.includes("esearch.fcgi"))).toBe(true);
    const results = page.getByRole("region", { name: "PubMed results" });
    await expect(results.getByRole("status")).toHaveText("Showing 20 of 45");
    await results.getByRole("button", { name: "Load 20 more" }).click();
    await expect(articles).toHaveCount(40);
    await expect(results.getByRole("status")).toHaveText("Showing 40 of 45");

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

test("an NCBI key, a Crossref email, and a local model are set in the app's Settings", async () => {
  const pubmed = await startPubMed();
  const crossref = await startNowhere();
  const model = await startLocalModel();
  const ncbiKey = "0123456789abcdef0123456789abcdef0a1b";
  try {
    const launched = await launchApp(root, { env: { ...offline(), NCBI_BASE_URL: pubmed.url, CROSSREF_BASE_URL: crossref.url } });
    app = launched.app;
    const { page, origin } = launched;

    // Settings is in tabs since M86; one email goes to Crossref too when its box is ticked.
    await page.goto(origin + "/settings?tab=literature");
    const pubmedSettings = page.getByRole("region", { name: "Your email" });
    await pubmedSettings.getByLabel("Email for PubMed and free PDFs").fill("reader@example.test");
    await pubmedSettings.getByRole("checkbox", { name: /Give it to Crossref too/ }).check();
    await pubmedSettings.getByRole("button", { name: "Save email" }).click();
    await expect(pubmedSettings.getByText("Saved. You can search PubMed.")).toBeVisible();
    const ncbiSettings = page.getByRole("region", { name: "NCBI key" });
    await ncbiSettings.getByLabel("NCBI API key (optional)").fill(ncbiKey);
    await ncbiSettings.getByRole("button", { name: "Save key" }).click();
    await expect(ncbiSettings.getByText(/Key saved/)).toBeVisible();
    await page.goto(origin + "/settings?tab=ai");
    const local = page.getByRole("region", { name: "Local AI model" });
    await local.getByLabel("Address").fill(model.url + "v1");
    await local.getByRole("button", { name: "Find models" }).click();
    await expect(local.getByText(/Found 1 model/)).toBeVisible();
    await local.getByRole("button", { name: "Use this model" }).click();
    await expect(local.getByText("In use", { exact: true })).toBeVisible();
    expect(await page.content()).not.toContain(ncbiKey);

    // The key goes to PubMed with a search, and the email to Crossref with a DOI lookup.
    await page.goto(origin + "/literature");
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("orthostatic hypotension elderly");
    await page.getByRole("button", { name: "Search these words as typed" }).click();
    await expect(page.getByRole("list", { name: "Articles" }).getByRole("listitem")).toHaveCount(20);
    const searches = pubmed.bodies.filter(Boolean);
    expect(searches.length).toBeGreaterThan(0);
    expect(searches.every((body) => new URLSearchParams(body).get("api_key") === ncbiKey)).toBe(true);
    await page.request.post(origin + "/api/references/resolve", { data: { source: "doi", identifier: "10.1000/example" } });
    expect(crossref.requests.some((request) => request.includes("mailto=reader%40example.test"))).toBe(true);

    // A paper kept to local AI is answered by the model on this computer.
    const paper = await importSample(page, origin);
    expect(paper.aiPolicy).toBe("local_only");
    await page.goto(`${origin}/paper/${paper.id}`);
    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    const chat = page.getByRole("region", { name: "Ask AI", exact: true });
    await chat.getByRole("textbox", { name: "Question" }).fill("How long was follow-up?");
    await chat.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(chat.getByRole("article")).toContainText("6.2 years");
    expect(model.requests).toContain("/v1/chat/completions");
  } finally {
    await pubmed.stop();
    await crossref.stop();
    await model.stop();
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

  // A project's evidence table exports to Excel and Word.
  const project = await (await page.request.post(origin + "/api/projects", { data: { name: "Exports", targetJournal: null, cslStyle: "ama" } })).json() as { id: string };
  expect((await page.request.put(`${origin}/api/projects/${project.id}/papers`, { data: { paperIds: [paper.id] } })).ok()).toBe(true);
  await page.goto(`${origin}/projects/${project.id}?tab=evidence`);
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
  await page.goto(origin + "/settings?tab=data");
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
  await second.page.goto(second.origin + "/settings?tab=data");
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
