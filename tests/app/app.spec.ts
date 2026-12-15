import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type ElectronApplication } from "@playwright/test";
import { pandocCommand } from "../../src/server/adapters/pandoc";
import { noteSchema, paperSchema } from "../../src/shared/library";
import { selectFixtureTitle } from "../e2e/paper-fixtures";
import { executable, launchApp } from "./launch";

const port = "4329";
const origin = `http://127.0.0.1:${port}`;

let root: string;
let app: ElectronApplication | undefined;
test.beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "reader-app-e2e-")); });
test.afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = undefined;
  await rm(root, { recursive: true, force: true });
});

async function launch() {
  const launched = await launchApp(root, { port, env: { REFERENCES_PROVIDER: "fake" } });
  app = launched.app;
  return launched.page;
}

async function wordFile() {
  const markdown = join(root, "draft.md");
  await writeFile(markdown, "---\ntitle: A Word manuscript printed by the app\n---\n\nWe enrolled zephyrine participants.\n\n| Group | Count |\n|---|---|\n| Exposed | 60 |\n");
  const docx = join(root, "draft.docx");
  execFileSync(pandocCommand(), [markdown, "-o", docx]);
  return docx;
}

test("the packaged app imports, highlights, takes notes, exports, and keeps links outside", async () => {
  const page = await launch();
  await expect(page).toHaveURL(origin + "/");
  await expect(page.getByRole("link", { name: "Library", exact: true })).toBeVisible();

  async function addFile(path: string) {
    await page.getByRole("button", { name: "Add paper", exact: true }).click();
    await page.getByLabel("PDF or Word file").setInputFiles(path);
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/papers/import");
    await page.getByRole("button", { name: /^Import/ }).click();
    const response = await saved;
    expect(response.status()).toBe(201);
    return paperSchema.parse(await response.json());
  }

  const paper = await addFile(join(process.cwd(), "tests/fixtures/cardiology.pdf"));
  await expect(page).toHaveURL(`${origin}/paper/${paper.id}`);
  await selectFixtureTitle(page);
  await page.getByRole("button", { name: "Note", exact: true }).click();
  await page.getByRole("textbox", { name: "Note text" }).fill("Written in the Mac app.");
  const notes = async () => noteSchema.array().parse(await (await page.request.get(`${origin}/api/papers/${paper.id}/notes`)).json());
  await expect.poll(async () => (await notes()).map(({ bodyMd }) => bodyMd)).toEqual(["Written in the Mac app."]);
  await expect(page.getByTestId("paper-highlight").locator(".TextHighlight__part").first()).toBeVisible();

  // Word goes through the bundled Pandoc and the app's own browser.
  await page.getByRole("link", { name: "Library", exact: true }).click();
  const word = await addFile(await wordFile());
  expect(word).toMatchObject({ title: "A Word manuscript printed by the app", sourceFormat: "docx", hasTextLayer: true });
  const text = JSON.stringify(await (await page.request.get(`${origin}/api/papers/${word.id}/pages`)).json());
  expect(text).toMatch(/zephyrine participants/);
  if (process.env.READER_APP_SAVE_PDF) await writeFile(process.env.READER_APP_SAVE_PDF, await (await page.request.get(`${origin}/api/papers/${word.id}/pdf`)).body());

  // Word export of a project runs the bundled Pandoc with the citation style shipped in the app.
  for (const cslStyle of ["ama", "vancouver"]) {
    const project = await (await page.request.post(`${origin}/api/projects`, { data: { name: `Export ${cslStyle}`, targetJournal: null, cslStyle } })).json() as { id: string };
    await page.request.put(`${origin}/api/projects/${project.id}/papers`, { data: { paperIds: [paper.id] } });
    const exported = await page.request.post(`${origin}/api/projects/${project.id}/export`);
    expect(exported.status()).toBe(201);
    expect(await exported.json()).toMatchObject({ files: ["draft.md", "references.bib", "draft.docx"], warning: null });
  }

  // Exports are saved as files.
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await page.getByText("Export", { exact: true }).click();
  await page.getByRole("link", { name: "BibTeX", exact: true }).click();
  await expect.poll(async () => (await readdir(join(root, "downloads")).catch(() => [])).filter((name) => name.endsWith(".bib"))).toHaveLength(1);
  const [bib] = (await readdir(join(root, "downloads"))).filter((name) => name.endsWith(".bib"));
  expect(await readFile(join(root, "downloads", bib), "utf8")).toMatch(/orthostatic hypotension/i);

  // Links to other sites open in the Mac's browser, and the window stays on Reader.
  await app!.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { opened?: string[] }).opened = opened;
    shell.openExternal = async (url: string) => { opened.push(url); };
  });
  await page.goto(origin + "/settings");
  await page.getByRole("link", { name: /Anthropic Console|Claude Console|console/i }).first().click();
  await expect.poll(() => app!.evaluate(() => (globalThis as { opened?: string[] }).opened)).toEqual([expect.stringMatching(/^https:\/\/platform\.claude\.com\//)]);
  expect(app!.windows()).toHaveLength(1);
  await expect(page).toHaveURL(origin + "/settings");
});

test("quitting the app frees the library for another Reader", async () => {
  await launch();
  await app!.close();
  app = undefined;
  const server = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
    env: { ...process.env, READER_DATA_DIR: join(root, "library"), READER_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  server.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  server.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const exited = once(server, "exit");
  await expect.poll(() => output, { timeout: 20_000 }).toMatch(/Reader is available at|Another Reader/);
  server.kill();
  await exited;
  expect(output).toMatch(/Reader is available at/);
});

test("the app quits when the system asks it to", async () => {
  // Started without Playwright: the system's request to quit then arrives with no script running, as ⌘Q's does.
  const started = spawn(executable, [], {
    env: {
      HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? tmpdir(), PATH: "/usr/bin:/bin",
      READER_DATA_DIR: join(root, "library"), READER_APP_PORT: port, READER_APP_PROFILE: join(root, "profile"),
      READER_APP_NO_UPDATES: "1", READER_APP_NO_MOVE: "1",
    },
    stdio: "ignore",
  });
  const exited = once(started, "exit");
  try {
    await expect.poll(async () => (await fetch(origin + "/api/health").catch(() => undefined))?.ok ?? false, { timeout: 60_000 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    started.kill("SIGTERM");
    const result = await Promise.race([exited.then(() => "quit"), new Promise((resolve) => setTimeout(() => resolve("still running"), 15_000))]);
    expect(result).toBe("quit");
  } finally {
    if (started.exitCode === null && started.signalCode === null) started.kill("SIGKILL");
  }
});
