// Takes the pictures for the GitHub page from the packaged app, with a temporary library that holds only the
// sample paper. Build a signed app first. The pictures go to screenshots/.
//   node scripts/screenshots.mjs
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron } from "@playwright/test";

const root = mkdtempSync(join(tmpdir(), "reader-screenshots-"));
const out = new URL("../screenshots/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const executable = process.env.READER_APP_PATH ?? join(homedir(),
  "Library/Caches/manuscript-reader-build/release/mac-arm64/Manuscript Reader.app/Contents/MacOS/Manuscript Reader");
const port = "4369";
const origin = `http://127.0.0.1:${port}`;

const app = await electron.launch({
  executablePath: executable,
  env: {
    HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? tmpdir(), PATH: "/usr/bin:/bin",
    READER_DATA_DIR: join(root, "library"), READER_APP_PORT: port, READER_APP_PROFILE: join(root, "profile"), READER_APP_NO_UPDATES: "1", READER_APP_NO_MOVE: "1",
    REFERENCES_PROVIDER: "fake",
  },
});
try {
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 900));
  const api = (path, data, method = "POST") => page.request.fetch(origin + path, { method, data });

  const imported = await page.request.post(origin + "/api/papers/import", {
    multipart: { file: { name: "cardiology.pdf", mimeType: "application/pdf", buffer: readFileSync("tests/fixtures/cardiology.pdf") } },
  });
  const paper = await imported.json();
  await api(`/api/papers/${paper.id}`, { readStatus: "reading" }, "PATCH");
  const project = await (await api("/api/projects", { name: "Blood pressure and outcomes", targetJournal: null, cslStyle: "ama" })).json();
  await api(`/api/projects/${project.id}/papers`, { paperIds: [paper.id] }, "PUT");

  // Highlight the title by selecting it, as a person does, and attach a note.
  await page.goto(`${origin}/paper/${paper.id}`);
  const title = page.locator('.page[data-page-number="1"] .textLayer').getByText("on long-term prognosis of elderly", { exact: true });
  await title.waitFor();
  const box = await title.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().toJSON();
  });
  const y = box.top + box.height / 2;
  await page.mouse.move(box.left + 0.5, y);
  await page.mouse.down();
  await page.mouse.move(box.right - 0.5, y, { steps: 16 });
  await page.mouse.up();
  await page.getByRole("button", { name: "Highlight yellow" }).click();
  await page.waitForTimeout(800);
  const [highlight] = await (await page.request.get(`${origin}/api/papers/${paper.id}/highlights`)).json();
  await api(`/api/papers/${paper.id}/notes`, {
    highlightId: highlight.id, bodyMd: "Orthostatic hypotension predicted long-term outcomes in older adults with stable CAD.",
    tags: ["prognosis"], noteType: "claim", sectionHint: "results",
  });

  await page.goto(origin + "/");
  await page.waitForTimeout(2500);
  await page.screenshot({ path: join(out, "home.png") });

  await page.goto(`${origin}/paper/${paper.id}`);
  await page.locator('.page[data-page-number="1"] .textLayer').first().waitFor();
  await page.waitForTimeout(2500);
  await page.screenshot({ path: join(out, "reading.png") });

  await page.goto(origin + "/library");
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(out, "library.png") });

  // For checking only, not for the page: the storage settings, in light and dark.
  if (process.env.READER_CHECK_DIR) {
    await page.goto(origin + "/settings");
    const storage = page.getByRole("region", { name: "Storage" });
    await storage.screenshot({ path: join(process.env.READER_CHECK_DIR, "storage-off.png") });
    // The Mac's folder picker answers at once with a folder in the temporary library.
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, join(root, "Reader Archives"));
    await storage.getByRole("button", { name: "Choose archive folder" }).click();
    await storage.getByText(/Last saved/).waitFor();
    for (const theme of ["Light", "Dark"]) {
      await page.getByRole("radiogroup", { name: "Theme" }).getByText(theme, { exact: true }).click();
      await page.mouse.move(5, 5);
      await page.waitForTimeout(1000);
      await storage.screenshot({ path: join(process.env.READER_CHECK_DIR, `storage-${theme.toLowerCase()}.png`) });
    }
  }
  console.log(`Saved to ${out}`);
} finally {
  await app.close();
  rmSync(root, { recursive: true, force: true });
}
