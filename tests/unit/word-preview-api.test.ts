import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convertWordToMarkdown } from "../../src/server/adapters/word/markdown";
import { createApp } from "../../src/server/app";
import { openDatabase } from "../../src/server/database";
import { projectSchema } from "../../src/shared/projects";
import { wordPreviewSchema } from "../../src/shared/word-upload";

const origin = "http://127.0.0.1";
let directory: string;
let database: ReturnType<typeof openDatabase>;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "reader-word-preview-"));
  database = openDatabase(directory);
  app = createApp(database.db, directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  database.close();
  await rm(directory, { recursive: true, force: true });
});

async function createProject(target = app) {
  const response = await target.request(origin + "/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ name: "Placeholder manuscript", targetJournal: null, cslStyle: "ama" }),
  });
  return projectSchema.parse(await response.json());
}

function upload(projectId: string, bytes: Buffer, filename: string, target = app) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], filename));
  return target.request(`${origin}/api/projects/${projectId}/word-preview`, {
    method: "POST", headers: { Origin: origin }, body: form,
  });
}

const fixture = (name: string) => readFile(new URL(`../fixtures/word/${name}`, import.meta.url));

/** The number of rows in every table, so a test can show that a preview stores nothing. */
function rowCounts() {
  const sqlite = database.db.$client;
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all() as string[];
  return Object.fromEntries(tables.map((table) => [table, sqlite.prepare(`SELECT count(*) FROM "${table}"`).pluck().get()]));
}

it("returns the parts of a Word file and stores nothing", async () => {
  const project = await createProject();
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
  const rowsBefore = rowCounts();
  const filesBefore = (await readdir(directory, { recursive: true })).sort();

  const response = await upload(project.id, await fixture("sections.docx"), "Placeholder methods.docx");
  expect(response.status).toBe(200);
  const preview = wordPreviewSchema.parse(await response.json());
  expect(preview.sections.map((part) => part.heading)).toEqual(["Methods", "Results", "Tables"]);
  expect(preview.references).toHaveLength(2);
  expect(preview.imageCount).toBe(1);
  expect(preview.unlinkedReferences.map(({ marker }) => marker)).toEqual(["(12)", "^3^", "(3,4)", "^1-3^"]);

  expect(rowCounts()).toEqual(rowsBefore);
  expect(rowsBefore.papers).toBe(0);
  expect((await readdir(directory, { recursive: true })).sort()).toEqual(filesBefore);
  // The file's text and name never reach the log.
  for (const log of logs) {
    for (const call of log.mock.calls) expect(JSON.stringify(call)).not.toMatch(/placeholder|Placeholder methods/i);
  }
});

it("answers 503 with install words when Pandoc is missing", async () => {
  const missing = createApp(database.db, directory, {
    convertWord: (bytes, signal) => convertWordToMarkdown(bytes, { command: join(directory, "no-pandoc-here"), signal }),
  });
  const project = await createProject(missing);
  const response = await upload(project.id, await fixture("title.docx"), "file.docx", missing);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: expect.stringContaining("Install Pandoc") });
});

it("refuses files that are not Word documents, without naming them", async () => {
  const project = await createProject();
  const pdf = await readFile(new URL("../fixtures/cardiology.pdf", import.meta.url));
  const notWord = await upload(project.id, pdf, "secret-name.docx");
  expect(notWord.status).toBe(415);
  expect(JSON.stringify(await notWord.json())).not.toContain("secret-name");

  const legacy = await upload(project.id, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]), "old.doc");
  expect(legacy.status).toBe(415);
  expect(await legacy.json()).toEqual({ error: expect.stringContaining(".docx") });

  const broken = Buffer.concat([Buffer.from("PK\u0003\u0004", "latin1"), Buffer.from("word/document.xml is not here")]);
  const unreadable = await upload(project.id, broken, "secret-name.docx");
  expect(unreadable.status).toBe(422);
  expect(JSON.stringify(await unreadable.json())).not.toContain("secret-name");

  const empty = await upload(project.id, Buffer.alloc(0), "empty.docx");
  expect(empty.status).toBe(400);
});

it("answers 404 for a project that does not exist", async () => {
  const response = await upload("01J0000000000000000000000Z", await fixture("title.docx"), "file.docx");
  expect(response.status).toBe(404);
});
