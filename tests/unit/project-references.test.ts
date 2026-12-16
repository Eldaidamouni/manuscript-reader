import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectReferencesSchema } from "../../src/shared/citations";
import { draftVersionSchema, manuscriptSchema, outlineNodeSchema, projectSchema } from "../../src/shared/projects";
import { createProjectPandoc } from "../../src/server/adapters/pandoc/draft";
import type { LlmProvider } from "../../src/server/adapters/llm";
import { createApp } from "../../src/server/app";
import { openDatabase, type ReaderDatabase } from "../../src/server/database";
import { saveNote } from "../../src/server/library-store";
import { outlineNodes, papers } from "../../src/server/schema";
import { savePaperSummary } from "../../src/server/summary-store";

type TestApp = ReturnType<typeof createApp>;
const origin = "http://127.0.0.1";
const privateSentence = "Private manuscript sentence that must stay out of logs";

type AppDatabase = ReturnType<typeof openDatabase>["db"];

async function withReader(run: (db: AppDatabase, directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "reader-m51-"));
  const database = openDatabase(directory);
  try {
    await run(database.db, directory);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function request(app: TestApp, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { "Content-Type": "application/json", Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
}

function addPaper(db: ReaderDatabase, citekey: string | null, title: string, extra: Partial<typeof papers.$inferInsert> = {}) {
  const id = ulid();
  const now = new Date();
  db.insert(papers).values({
    id, title, authors: ["Alpha, Ann", "Beta, Bob"], journal: "Journal of the American Heart Association", year: 2020,
    citekey, readStatus: "queued", aiPolicy: "local_only", hasTextLayer: false, pageCount: 0, createdAt: now, updatedAt: now,
    abstract: "An abstract that the references preview never needs.", ...extra,
  }).run();
  return id;
}

async function setup(app: TestApp, paperIds: string[], cslStyle: "ama" | "vancouver" = "ama") {
  const project = projectSchema.parse(await (await request(app, "POST", "/api/projects", { name: "Citations", cslStyle })).json());
  const route = "/api/projects/" + project.id;
  expect((await request(app, "PUT", route + "/papers", { paperIds })).ok).toBe(true);
  const section = outlineNodeSchema.parse(await (await request(app, "POST", route + "/outline", { title: "Introduction" })).json());
  const point = outlineNodeSchema.parse(await (await request(app, "POST", route + "/outline", { title: "Background", parentId: section.id })).json());
  async function write(draftMd: string, node = point) {
    const response = await request(app, "PATCH", `${route}/outline/${node.id}`, { draftMd });
    if (response.status === 410) {
      // Reading References folds the outline into the one manuscript (M53); later writes go to the manuscript.
      const opened = manuscriptSchema.parse(await (await request(app, "GET", route + "/manuscript")).json());
      const saved = await request(app, "PUT", route + "/manuscript", { markdown: `## Introduction\n\n${draftMd}\n`, expectedVersion: opened.version });
      expect(saved.ok).toBe(true);
      return;
    }
    expect(response.ok).toBe(true);
  }
  async function references() {
    const response = await request(app, "GET", route + "/references");
    expect(response.status).toBe(200);
    return projectReferencesSchema.parse(await response.json());
  }
  return { project, route, section, point, write, references };
}

const text = (runs: { text: string }[]) => runs.map(({ text: part }) => part).join("");

afterEach(() => { vi.restoreAllMocks(); });

describe("GET /api/projects/:id/references", () => {
  it("lists cited papers in first-appearance order with Pandoc's AMA text and how often each is cited", async () => {
    await withReader(async (db, directory) => {
      const alpha = addPaper(db, "alpha2020alpha", "Alpha cohort and blood pressure", { doi: "10.1161/jaha.119.014567", pmid: "123" });
      const gamma = addPaper(db, "gamma2021gamma", "Gamma trial", { authors: ["Gamma, Gil"], journal: "Circulation", year: 2021 });
      const unused = addPaper(db, "unused2019unused", "Unused cohort");
      const app = createApp(db, directory);
      const { write, references } = await setup(app, [alpha, gamma, unused]);
      await write("Risk rose [@gamma2021gamma]. Both agree [@alpha2020alpha; @gamma2021gamma]. Missing [@zz2000none].");

      const listed = await references();
      expect(listed).toMatchObject({ style: "ama", formatter: "pandoc" });
      expect(listed.entries.map(({ number, citekey, paperId, citedCount }) => ({ number, citekey, paperId, citedCount }))).toEqual([
        { number: 1, citekey: "gamma2021gamma", paperId: gamma, citedCount: 2 },
        { number: 2, citekey: "alpha2020alpha", paperId: alpha, citedCount: 1 },
        { number: null, citekey: "zz2000none", paperId: null, citedCount: 1 },
      ]);
      expect(text(listed.entries[0].runs)).toBe("Gamma G. Gamma trial. Circulation. Published online 2021.");
      expect(text(listed.entries[1].runs)).toContain("Alpha A, Beta B. Alpha cohort and blood pressure.");
      expect(text(listed.entries[1].runs)).toContain("doi:10.1161/jaha.119.014567");
      expect(listed.entries[1].runs).toContainEqual({ text: "Journal of the American Heart Association", italic: true });
      expect(listed.entries[2].runs).toEqual([]);
      expect(JSON.stringify(listed)).not.toContain("Unused cohort");
      expect(JSON.stringify(listed)).not.toContain("<");
    });
  });

  it("renumbers when the first citation is deleted, and follows a change to Vancouver", async () => {
    await withReader(async (db, directory) => {
      const alpha = addPaper(db, "alpha2020alpha", "Alpha cohort");
      const gamma = addPaper(db, "gamma2021gamma", "Gamma trial");
      const app = createApp(db, directory);
      const { route, write, references } = await setup(app, [alpha, gamma]);
      await write("First [@gamma2021gamma]. Second [@alpha2020alpha].");
      expect((await references()).entries.map(({ citekey, number }) => [citekey, number]))
        .toEqual([["gamma2021gamma", 1], ["alpha2020alpha", 2]]);

      await write("Second [@alpha2020alpha].");
      expect((await references()).entries.map(({ citekey, number }) => [citekey, number])).toEqual([["alpha2020alpha", 1]]);

      expect((await request(app, "PATCH", route, { cslStyle: "vancouver" })).ok).toBe(true);
      const vancouver = await references();
      expect(vancouver.style).toBe("vancouver");
      expect(text(vancouver.entries[0].runs)).not.toContain("Published online");
    });
  });

  it("orders sections as the export does, not by the order they were written", async () => {
    await withReader(async (db, directory) => {
      const alpha = addPaper(db, "alpha2020alpha", "Alpha cohort");
      const gamma = addPaper(db, "gamma2021gamma", "Gamma trial");
      const app = createApp(db, directory);
      const { route, section, point, write, references } = await setup(app, [alpha, gamma]);
      const later = outlineNodeSchema.parse(await (await request(app, "POST", route + "/outline", { title: "Later", parentId: section.id })).json());
      await write("Written first, but placed second [@alpha2020alpha].", later);
      await write("Placed first [@gamma2021gamma].", point);
      expect((await references()).entries.map(({ citekey }) => citekey)).toEqual(["gamma2021gamma", "alpha2020alpha"]);
    });
  });

  it("falls back to a plain list in the same order when Pandoc is missing", async () => {
    await withReader(async (db, directory) => {
      const alpha = addPaper(db, "alpha2020alpha", "Alpha cohort");
      const gamma = addPaper(db, "gamma2021gamma", "Gamma trial", { authors: ["Gamma, Gil"], journal: "Circulation", year: 2021 });
      const app = createApp(db, directory, { getPandoc: () => createProjectPandoc(join(directory, "missing-pandoc")) });
      const { write, references } = await setup(app, [alpha, gamma]);
      await write("First [@gamma2021gamma]. Second [@alpha2020alpha].");
      const listed = await references();
      expect(listed.formatter).toBe("plain");
      expect(listed.entries.map(({ citekey, number }) => [citekey, number])).toEqual([["gamma2021gamma", 1], ["alpha2020alpha", 2]]);
      expect(text(listed.entries[0].runs)).toBe("Gamma G. Gamma trial. Circulation. 2021.");
    });
  });

  it("says a cited paper is in Recently deleted rather than not in the project, and numbers it again once restored", async () => {
    await withReader(async (db, directory) => {
      const alpha = addPaper(db, "alpha2020alpha", "Alpha cohort");
      const gamma = addPaper(db, "gamma2021gamma", "Gamma trial");
      const app = createApp(db, directory);
      const { write, references } = await setup(app, [alpha, gamma]);
      await write("First [@gamma2021gamma]. Second [@alpha2020alpha]. Missing [@zz2000none].");
      expect((await request(app, "DELETE", "/api/papers/" + gamma)).ok).toBe(true);

      const listed = await references();
      expect(listed.entries.map(({ number, citekey, paperId, deleted }) => ({ number, citekey, paperId, deleted }))).toEqual([
        { number: 1, citekey: "alpha2020alpha", paperId: alpha, deleted: false },
        { number: null, citekey: "gamma2021gamma", paperId: gamma, deleted: true },
        { number: null, citekey: "zz2000none", paperId: null, deleted: false },
      ]);
      expect(JSON.stringify(listed)).not.toContain("Gamma trial");

      expect((await request(app, "POST", "/api/deleted/papers/restore", { paperIds: [gamma] })).ok).toBe(true);
      expect((await references()).entries.map(({ citekey, number, deleted }) => [citekey, number, deleted])).toEqual([
        ["gamma2021gamma", 1, false], ["alpha2020alpha", 2, false], ["zz2000none", null, false],
      ]);
    });
  });

  it("returns an empty list when nothing is cited, and 404 for an unknown project", async () => {
    await withReader(async (db, directory) => {
      const app = createApp(db, directory);
      const { references } = await setup(app, [addPaper(db, "alpha2020alpha", "Alpha cohort")]);
      expect((await references()).entries).toEqual([]);
      expect((await request(app, "GET", `/api/projects/${ulid()}/references`)).status).toBe(404);
      expect((await request(app, "GET", "/api/projects/not-an-id/references")).status).toBe(404);
    });
  });

  it("keeps the manuscript out of logs and leaves no files behind", async () => {
    await withReader(async (db, directory) => {
      const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
      const before = new Set(await readdir(tmpdir()));
      const app = createApp(db, directory);
      const { write, references } = await setup(app, [addPaper(db, "alpha2020alpha", "Alpha cohort")]);
      await write(`${privateSentence} [@alpha2020alpha]. Unknown [@zz2000none].`);
      expect((await references()).entries).toHaveLength(2);
      for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(privateSentence);
      // Other test files share the temporary folder and may be formatting a list at this moment; their folders go
      // within moments, while one left behind by this request would stay.
      const leftover = async () => (await readdir(tmpdir())).filter((name) => !before.has(name) && name.startsWith("reader-references-"));
      await expect.poll(leftover, { timeout: 5_000 }).toEqual([]);
      expect(await readdir(directory)).not.toContain("exports");
    });
  });

  it("serves a repeated request from its cache without running Pandoc again", async () => {
    await withReader(async (db, directory) => {
      const real = createProjectPandoc();
      const formatReferences = vi.fn(real.formatReferences);
      const app = createApp(db, directory, { getPandoc: () => ({ ...real, formatReferences }) });
      const { write, references } = await setup(app, [addPaper(db, "alpha2020alpha", "Alpha cohort")]);
      await write("Cited [@alpha2020alpha].");
      const first = await references();
      expect(await references()).toEqual(first);
      expect(formatReferences).toHaveBeenCalledTimes(1);
      await write("Cited again [@alpha2020alpha]. And again [@alpha2020alpha].");
      expect((await references()).entries[0].citedCount).toBe(2);
      expect(formatReferences).toHaveBeenCalledTimes(1);
      const [keys, bibtex] = formatReferences.mock.calls[0];
      expect(keys).toEqual(["alpha2020alpha"]);
      expect(bibtex).not.toContain("abstract");
    });
  });

  it("shows the owner's paragraph as one reference and changes nothing it reads", async () => {
    await withReader(async (db, directory) => {
      const paperId = addPaper(db, "estrella2023serum", "Serum marker and outcomes");
      const app = createApp(db, directory);
      const { route, point, write, references } = await setup(app, [paperId]);
      for (let version = 1; version <= 8; version += 1) await write(`Earlier wording ${version} [@estrella2023serum].`);
      const paragraph = [1, 2, 3, 4].map((n) => `Finding ${n} was reported [@estrella2023serum].`).join(" ");
      await write(paragraph);
      const versions = draftVersionSchema.array().parse(await (await request(app, "GET", `${route}/outline/${point.id}/versions`)).json());
      expect(versions.length).toBeGreaterThanOrEqual(8);

      const rowBefore = db.select().from(outlineNodes).where(eq(outlineNodes.id, point.id)).get();
      const keysBefore = db.select({ id: papers.id, citekey: papers.citekey, updatedAt: papers.updatedAt }).from(papers).all();
      const listed = await references();
      expect(listed.entries).toHaveLength(1);
      expect(listed.entries[0]).toMatchObject({ number: 1, citekey: "estrella2023serum", citedCount: 4 });
      expect(db.select().from(outlineNodes).where(eq(outlineNodes.id, point.id)).get()).toEqual(rowBefore);
      expect(rowBefore?.draftMd).toBe(paragraph);
      expect(db.select({ id: papers.id, citekey: papers.citekey, updatedAt: papers.updatedAt }).from(papers).all()).toEqual(keysBefore);
    });
  });

  it("never assigns or changes a citation key, even for papers that have none", async () => {
    await withReader(async (db, directory) => {
      const keyed = addPaper(db, "alpha2020alpha", "Alpha cohort");
      const unkeyed = addPaper(db, null, "No key yet");
      const stream = vi.fn<LlmProvider["stream"]>(async function* () {
        yield { type: "text", text: "They analyzed 84 patients [@alpha2020alpha]." };
        yield { type: "usage", inputTokens: 13, outputTokens: 8 };
      });
      const app = createApp(db, directory, { getProvider: () => ({ name: "fake", model: "fixture", baseUrl: null, stream }) });
      const { route, write, references, point } = await setup(app, [keyed, unkeyed]);
      // A draft gives its source papers keys, and never changes one that exists.
      savePaperSummary(db, keyed, 1, { sampleSize: { text: "Exactly 84 patients.", pageNumber: 1, status: "confirmed" } });
      const note = saveNote(db, keyed, { noteType: "paper", bodyMd: "Sample size.", highlightId: null });
      expect((await request(app, "PUT", `${route}/outline/${point.id}/notes`, { noteIds: [note?.id] })).ok).toBe(true);
      expect((await request(app, "POST", `${route}/outline/${point.id}/draft`, {})).status).toBe(200);
      expect(stream).toHaveBeenCalledTimes(1);
      expect(db.select({ citekey: papers.citekey }).from(papers).where(eq(papers.id, keyed)).get()?.citekey).toBe("alpha2020alpha");
      await write("Cited [@alpha2020alpha].");
      await references();
      expect(db.select({ citekey: papers.citekey }).from(papers).where(eq(papers.id, unkeyed)).get()?.citekey).toBeNull();
      expect(db.select({ citekey: papers.citekey }).from(papers).where(eq(papers.id, keyed)).get()?.citekey).toBe("alpha2020alpha");
      // Export may give the unkeyed paper a key, but never changes one that exists; the list then still reads the same.
      expect((await request(app, "POST", route + "/export")).status).toBe(201);
      expect(db.select({ citekey: papers.citekey }).from(papers).where(eq(papers.id, keyed)).get()?.citekey).toBe("alpha2020alpha");
      expect((await references()).entries.map(({ citekey }) => citekey)).toEqual(["alpha2020alpha"]);
    });
  });
});
