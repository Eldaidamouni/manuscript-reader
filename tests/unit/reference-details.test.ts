import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompletionReport } from "../../src/client/ProjectReferences";
import { projectReferencesSchema } from "../../src/shared/citations";
import { paperSchema, type Paper } from "../../src/shared/library";
import { literatureResultSchema } from "../../src/shared/literature";
import { outlineNodeSchema, projectSchema, type ProjectDetails } from "../../src/shared/projects";
import { referenceCompletionSchema } from "../../src/shared/references";
import { getCrossrefProvider, parseCrossrefWork, type CrossrefProvider } from "../../src/server/adapters/crossref";
import { createProjectPandoc } from "../../src/server/adapters/pandoc/draft";
import { getPubMedProvider, type PubMedProvider } from "../../src/server/adapters/pubmed";
import { parsePubMedRecords } from "../../src/server/adapters/pubmed/xml";
import { createApp } from "../../src/server/app";
import { migrationsFolder, openDatabase, type ReaderDatabase } from "../../src/server/database";
import { renderReferences } from "../../src/server/reference-export";
import { papers } from "../../src/server/schema";

type TestApp = ReturnType<typeof createApp>;
const origin = "http://127.0.0.1";
const fixtures = new URL("../fixtures/", import.meta.url);
const betaDoi = "10.5555/reader.fixture.beta";

afterEach(() => { vi.restoreAllMocks(); });

async function withReader(run: (db: ReturnType<typeof openDatabase>["db"], directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "reader-m52-"));
  const database = openDatabase(directory);
  try {
    await run(database.db, directory);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function request(app: TestApp, method: "GET" | "POST" | "PATCH" | "PUT", path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { "Content-Type": "application/json", Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
}

const before = new Date(1_700_000_000_000);

function addPaper(db: ReaderDatabase, title: string, extra: Partial<typeof papers.$inferInsert> = {}) {
  const id = ulid();
  db.insert(papers).values({
    id, title, authors: ["Alpha, Ann", "Beta, Bob"], journal: "Journal of the American Heart Association", year: 2020,
    readStatus: "queued", aiPolicy: "local_only", hasTextLayer: false, pageCount: 0, createdAt: before, updatedAt: before, ...extra,
  }).run();
  return id;
}

const row = (db: ReaderDatabase, id: string) => db.select().from(papers).where(eq(papers.id, id)).get()!;
const text = (runs: { text: string }[]) => runs.map(({ text: part }) => part).join("");

async function project(app: TestApp, paperIds: string[]) {
  const created = projectSchema.parse(await (await request(app, "POST", "/api/projects", { name: "Details", cslStyle: "ama" })).json());
  const route = "/api/projects/" + created.id;
  expect((await request(app, "PUT", route + "/papers", { paperIds })).ok).toBe(true);
  return route;
}

const fakePubMed = () => getPubMedProvider({ LITERATURE_PROVIDER: "fake" })!;
const fakeCrossref = () => getCrossrefProvider({ REFERENCES_PROVIDER: "fake" });

describe("PubMed and Crossref read volume, issue, pages and the journal abbreviation", () => {
  it("parses the four details from EFetch, keeping the full journal title", async () => {
    const records = parsePubMedRecords(await readFile(new URL("literature/efetch.xml", fixtures), "utf8"));
    const byPmid = new Map(records.map((record) => [record.pmid, record]));
    expect(byPmid.get("900000000001")).toMatchObject({
      journal: "Offline fixture journal", volume: "9", issue: "3", pages: "e014567", journalAbbrev: "Offline Fixture J",
    });
    // MedlineTA stands in for a missing ISOAbbreviation; an article number given only as a pii counts as the pages.
    expect(byPmid.get("900000000002")).toMatchObject({ volume: "12", issue: null, pages: "e000002", journalAbbrev: "Offline Fixture J" });
    // StartPage and EndPage without MedlinePgn; a publisher pii is not a page number.
    expect(byPmid.get("900000000003")).toMatchObject({ pages: "1180-1189", volume: null, journalAbbrev: null });
    // Ahead of print (no volume yet), a numeric pii may be the publisher's own id, so it is not read as pages.
    expect(byPmid.get("900000000004")).toMatchObject({ volume: null, pages: null });
    // A DOI given as an ELocationID is never read as pages.
    expect(byPmid.get("38682102")).toMatchObject({
      journal: "Frontiers in Cardiovascular Medicine", journalAbbrev: "Front Cardiovasc Med", volume: null, issue: null, pages: null,
    });
  });

  it("parses Crossref's volume, issue, page and short container title", async () => {
    const work = parseCrossrefWork(await readFile(new URL("references/crossref-work-details.json", fixtures), "utf8"), betaDoi);
    expect(work).toMatchObject({
      journal: "Offline Fixture Circulation", journalAbbrev: "Offline Fixture Circ", volume: "143", issue: "12", pages: "1180-1189",
    });
    const plain = parseCrossrefWork(await readFile(new URL("references/crossref-work.json", fixtures), "utf8"), "10.3389/fcvm.2024.1342379");
    expect(plain).toMatchObject({ volume: null, issue: null, pages: null, journalAbbrev: null });
  });

  it("still reads search results saved before these details existed", () => {
    const saved = {
      pmid: "900000000001", title: "Saved before M52", authors: [], journal: null, year: 2020, abstract: null, doi: null, pmcid: null,
      rank: 1, addedPaperId: null, reason: null,
    };
    expect(literatureResultSchema.safeParse(saved).success).toBe(true);
  });
});

describe("Reference files carry the details", () => {
  const paper = (changes: Partial<Paper>): Paper => paperSchema.parse({
    id: ulid(), title: "Alpha cohort", authors: ["Alpha, Ann"], journal: "Journal of the American Heart Association", year: 2020,
    doi: "10.1161/jaha.119.014567", pmid: null, pmcid: null, abstract: null, citekey: "alpha2020alpha", readStatus: "queued",
    aiPolicy: "local_only", fileSha256: null, hasTextLayer: false, pageCount: 0, sourceFormat: null, readingPosition: null,
    lastReadAt: null, bookmarks: [], openAccess: null, tags: [], volume: null, issue: null, pages: null, journalAbbrev: null, ...changes,
  });
  const full = { volume: "9", issue: "3", pages: "e014567", journalAbbrev: "J Am Heart Assoc" };

  it("writes BibTeX volume, number, pages and shortjournal", () => {
    const bib = renderReferences([paper(full)], "bibtex");
    expect(bib).toContain("  volume = {9},\n");
    expect(bib).toContain("  number = {3},\n");
    expect(bib).toContain("  pages = {e014567},\n");
    expect(bib).toContain("  shortjournal = {J Am Heart Assoc},\n");
  });

  it("writes RIS VL, IS and SP, and CSL-JSON volume, issue, page and container-title-short", () => {
    const ris = renderReferences([paper(full)], "ris");
    expect(ris).toContain("VL  - 9\n");
    expect(ris).toContain("IS  - 3\n");
    expect(ris).toContain("SP  - e014567\n");
    const [csl] = JSON.parse(renderReferences([paper(full)], "csl-json")) as Record<string, unknown>[];
    expect(csl).toMatchObject({ volume: "9", issue: "3", page: "e014567", "container-title-short": "J Am Heart Assoc" });
  });

  it("leaves the files as they were for a paper without the details", () => {
    const empty = paper({});
    expect(renderReferences([empty], "bibtex")).not.toMatch(/volume|number|pages|shortjournal/);
    expect(renderReferences([empty], "ris")).not.toMatch(/^(VL|IS|SP) /m);
    expect(Object.keys(JSON.parse(renderReferences([empty], "csl-json"))[0])).not.toContain("volume");
  });

  it("gives the AMA entry its volume, issue and pages, with no Published online, in Pandoc and in the plain list", async () => {
    await withReader(async (db, directory) => {
      const alpha = addPaper(db, "Alpha cohort and blood pressure", { citekey: "alpha2020alpha", doi: "10.1161/jaha.119.014567", ...full });
      for (const getPandoc of [undefined, () => createProjectPandoc(join(directory, "missing-pandoc"))]) {
        const app = createApp(db, directory, getPandoc ? { getPandoc } : {});
        const route = await project(app, [alpha]);
        const section = outlineNodeSchema.parse(await (await request(app, "POST", route + "/outline", { title: "Introduction" })).json());
        expect((await request(app, "PATCH", `${route}/outline/${section.id}`, { draftMd: "Risk rose [@alpha2020alpha]." })).ok).toBe(true);
        const listed = projectReferencesSchema.parse(await (await request(app, "GET", route + "/references")).json());
        // The plain list prints the same entry, so check which one wrote it: a Pandoc error must not pass as Pandoc.
        expect(listed.formatter).toBe(getPandoc ? "plain" : "pandoc");
        const entry = text(listed.entries[0].runs);
        expect(entry).toContain("Alpha A, Beta B. Alpha cohort and blood pressure. J Am Heart Assoc. 2020;9(3):e014567.");
        expect(entry).not.toContain("Published online");
        expect(listed.entries[0].runs).toContainEqual({ text: "J Am Heart Assoc", italic: true });
      }
    });
  });
});

describe("New imports fill the details", () => {
  it("fills them when a PMID is added, and a later edit without them keeps them", async () => {
    await withReader(async (db, directory) => {
      const app = createApp(db, directory, { getPubMed: fakePubMed });
      const added = await request(app, "POST", "/api/references/resolve", { source: "pmid", identifier: "900000000001" });
      expect(added.status).toBe(201);
      const paper = paperSchema.parse(await added.json());
      expect(paper).toMatchObject({ volume: "9", issue: "3", pages: "e014567", journalAbbrev: "Offline Fixture J" });

      const edited = await request(app, "PATCH", "/api/references/" + paper.id, {
        title: "Edited title", authors: paper.authors, journal: paper.journal, year: paper.year,
        doi: paper.doi, pmid: paper.pmid, pmcid: paper.pmcid, abstract: paper.abstract,
      });
      expect(edited.ok).toBe(true);
      expect(paperSchema.parse(await edited.json())).toMatchObject({ title: "Edited title", volume: "9", issue: "3", pages: "e014567" });
    });
  });

  it("fills them when a DOI is added through Crossref", async () => {
    await withReader(async (db, directory) => {
      const app = createApp(db, directory, { getCrossref: fakeCrossref });
      const added = await request(app, "POST", "/api/references/resolve", { source: "doi", identifier: betaDoi });
      expect(added.status).toBe(201);
      expect(paperSchema.parse(await added.json())).toMatchObject({ volume: "143", issue: "12", pages: "1180-1189", journalAbbrev: "Offline Fixture Circ" });
    });
  });
});

describe("POST /api/projects/:id/references/complete", () => {
  it("fills only empty details, lists what it filled, and leaves everything else byte-identical", async () => {
    await withReader(async (db, directory) => {
      const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
      const byPmid = vi.fn(fakePubMed().byPmid);
      const byDoi = vi.fn(fakeCrossref().byDoi);
      const pubMed = { ...fakePubMed(), byPmid } satisfies PubMedProvider;
      const app = createApp(db, directory, { getPubMed: () => pubMed, getCrossref: () => ({ byDoi }) });
      const viaPmid = addPaper(db, "Offline fixture record 01 with inline markup & escaped text", { pmid: "900000000001", citekey: "fixture2023offline" });
      const viaDoi = addPaper(db, "Beta fixture trial of blood pressure targets", { doi: betaDoi, citekey: "beta2021beta" });
      const partly = addPaper(db, "Offline fixture record 02", { pmid: "900000000002", volume: "99", citekey: "fixture2023offline-2" });
      const complete = addPaper(db, "Already complete", { pmid: "900000000003", volume: "1", issue: "2", pages: "3-4", journalAbbrev: "J" });
      const wrongTitle = addPaper(db, "A different paper altogether", { pmid: "900000000004" });
      const noIdentifier = addPaper(db, "No identifier");
      const route = await project(app, [viaPmid, viaDoi, partly, complete, wrongTitle, noIdentifier]);
      const beforeRows = new Map([viaPmid, viaDoi, partly, complete, wrongTitle, noIdentifier].map((id) => [id, row(db, id)]));

      const response = await request(app, "POST", route + "/references/complete");
      expect(response.status).toBe(200);
      const result = referenceCompletionSchema.parse(await response.json());
      const byPaper = new Map(result.results.map((entry) => [entry.paperId, entry]));
      expect(byPaper.get(viaPmid)).toMatchObject({ filled: ["volume", "issue", "pages", "journalAbbrev"], problem: null });
      expect(byPaper.get(viaDoi)).toMatchObject({ filled: ["volume", "issue", "pages", "journalAbbrev"], problem: null });
      expect(byPaper.get(partly)).toMatchObject({ filled: ["pages", "journalAbbrev"], problem: null });
      expect(byPaper.has(complete)).toBe(false);
      expect(byPaper.get(wrongTitle)).toMatchObject({ filled: [], problem: "different" });
      expect(byPaper.get(noIdentifier)).toMatchObject({ filled: [], problem: "no_identifier" });
      expect(byPmid).not.toHaveBeenCalledWith("900000000003", expect.anything());
      // Only an identifier is sent: PubMed for a PMID, Crossref for a paper with only a DOI.
      expect(byDoi.mock.calls.map(([doi]) => doi)).toEqual([betaDoi]);

      expect(row(db, viaPmid)).toMatchObject({ volume: "9", issue: "3", pages: "e014567", journalAbbrev: "Offline Fixture J" });
      expect(row(db, viaDoi)).toMatchObject({ volume: "143", issue: "12", pages: "1180-1189", journalAbbrev: "Offline Fixture Circ" });
      expect(row(db, partly)).toMatchObject({ volume: "99", issue: null, pages: "e000002", journalAbbrev: "Offline Fixture J" });
      for (const [id, old] of beforeRows) {
        const now = row(db, id);
        expect({ title: now.title, authors: now.authors, journal: now.journal, year: now.year, citekey: now.citekey, doi: now.doi, pmid: now.pmid })
          .toEqual({ title: old.title, authors: old.authors, journal: old.journal, year: old.year, citekey: old.citekey, doi: old.doi, pmid: old.pmid });
        if ([complete, wrongTitle, noIdentifier].includes(id)) expect(now).toEqual(old);
        else expect(now.updatedAt.getTime()).toBeGreaterThan(old.updatedAt.getTime());
      }

      const afterFirst = new Map([...beforeRows.keys()].map((id) => [id, row(db, id)]));
      const again = referenceCompletionSchema.parse(await (await request(app, "POST", route + "/references/complete")).json());
      expect(again.results.flatMap(({ filled }) => filled)).toEqual([]);
      for (const [id, old] of afterFirst) expect(row(db, id)).toEqual(old);
      for (const log of logs) {
        const logged = JSON.stringify(log.mock.calls);
        expect(logged).not.toContain("Offline fixture");
        expect(logged).not.toContain("900000000001");
      }
    });
  });

  it("leaves a paper unchanged when its lookup fails, and still completes the others", async () => {
    await withReader(async (db, directory) => {
      const failing = vi.fn<PubMedProvider["byPmid"]>(async (pmid, signal) => {
        if (pmid === "900000000002") throw new Error("PubMed is down");
        return fakePubMed().byPmid(pmid, signal);
      });
      const app = createApp(db, directory, { getPubMed: () => ({ ...fakePubMed(), byPmid: failing }) });
      const fails = addPaper(db, "Offline fixture record 02", { pmid: "900000000002" });
      const works = addPaper(db, "Offline fixture record 01 with inline markup & escaped text", { pmid: "900000000001" });
      const route = await project(app, [fails, works]);
      const old = row(db, fails);
      const result = referenceCompletionSchema.parse(await (await request(app, "POST", route + "/references/complete")).json());
      expect(result.results.find(({ paperId }) => paperId === fails)).toMatchObject({ filled: [], problem: "failed" });
      expect(result.results.find(({ paperId }) => paperId === works)?.filled).toHaveLength(4);
      expect(row(db, fails)).toEqual(old);
    });
  });

  it("uses the DOI when PubMed is not set up, and says so when neither can be asked", async () => {
    await withReader(async (db, directory) => {
      const byDoi = vi.fn<CrossrefProvider["byDoi"]>(fakeCrossref().byDoi);
      const app = createApp(db, directory, { getPubMed: () => null, getCrossref: () => ({ byDoi }) });
      const both = addPaper(db, "Beta fixture trial of blood pressure targets", { pmid: "900000000009", doi: betaDoi });
      const pmidOnly = addPaper(db, "Offline fixture record 01", { pmid: "900000000001" });
      const route = await project(app, [both, pmidOnly]);
      const result = referenceCompletionSchema.parse(await (await request(app, "POST", route + "/references/complete")).json());
      expect(result.results.find(({ paperId }) => paperId === both)?.filled).toEqual(["volume", "issue", "pages", "journalAbbrev"]);
      expect(result.results.find(({ paperId }) => paperId === pmidOnly)).toMatchObject({ filled: [], problem: "unavailable" });
      expect(row(db, pmidOnly).volume).toBeNull();
    });
  });

  it("returns 404 for an unknown project", async () => {
    await withReader(async (db, directory) => {
      const app = createApp(db, directory, { getPubMed: fakePubMed, getCrossref: fakeCrossref });
      expect((await request(app, "POST", `/api/projects/${ulid()}/references/complete`)).status).toBe(404);
      expect((await request(app, "POST", "/api/projects/not-an-id/references/complete")).status).toBe(404);
    });
  });
});

describe("Migration 0019", () => {
  it("adds four empty columns to a copy of an owner-shaped library and rewrites no row", async () => {
    const root = await mkdtemp(join(tmpdir(), "reader-m52-migration-"));
    try {
      const folder = join(root, "old-migrations");
      await cp(migrationsFolder, folder, { recursive: true });
      const journalPath = join(folder, "meta/_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number }[] };
      // A library from before M52: no migration from 0019 on (later ones are newer still).
      journal.entries = journal.entries.filter(({ idx }) => idx < 19);
      await writeFile(journalPath, JSON.stringify(journal));

      const oldDirectory = join(root, "old");
      await mkdir(oldDirectory);
      const old = new Database(join(oldDirectory, "library.sqlite"));
      migrate(drizzle(old), { migrationsFolder: folder });
      const insert = old.prepare(`INSERT INTO papers (id,title,authors,journal,year,doi,pmid,citekey,read_status,ai_policy,has_text_layer,page_count,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (let index = 0; index < 33; index += 1) {
        insert.run(ulid(), `Paper ${index}`, JSON.stringify([`Author ${index}`]), "Circulation", 2020, null, index < 31 ? String(1000 + index) : null,
          index === 0 ? "estrella2021estimated" : null, "queued", "local_only", 1, 3, 1_700_000_000_000 + index, 1_700_000_100_000 + index);
      }
      const snapshot = () => old.prepare("SELECT * FROM papers ORDER BY id").all();
      const oldRows = snapshot();
      old.close();

      const copy = join(root, "copy");
      await mkdir(copy);
      await copyFile(join(oldDirectory, "library.sqlite"), join(copy, "library.sqlite"));
      const migrated = openDatabase(copy);
      try {
        const rows = migrated.db.$client.prepare("SELECT * FROM papers ORDER BY id").all() as Record<string, unknown>[];
        expect(rows).toHaveLength(33);
        // Later migrations add their own columns; 0023 (M63) marks no old paper as an accepted manuscript.
        expect(rows.map(({ volume, issue, pages, journal_abbrev, accepted_manuscript, ...rest }) => {
          expect([volume, issue, pages, journal_abbrev, accepted_manuscript]).toEqual([null, null, null, null, 0]);
          return rest;
        })).toEqual(oldRows);
      } finally {
        migrated.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("The completion report's headline", () => {
  const project = { papers: [{ id: "a", title: "Alpha paper" }, { id: "b", title: "Beta paper" }] } as unknown as ProjectDetails;
  const report = (results: ReturnType<typeof referenceCompletionSchema.parse>["results"]) =>
    renderToStaticMarkup(createElement(CompletionReport, { project, result: { results }, entries: [] }));

  it("does not say there is nothing new to fill when every lookup failed", () => {
    const html = report([
      { paperId: "a", filled: [], problem: "failed" },
      { paperId: "b", filled: [], problem: "unavailable" },
    ]);
    expect(html).toContain("Nothing was filled.");
    expect(html).not.toContain("Nothing new to fill.");
    expect(html).toContain("Alpha paper: the lookup failed; try again later");
  });

  it("says nothing was filled when one paper could not be looked up", () => {
    const html = report([{ paperId: "a", filled: [], problem: null }, { paperId: "b", filled: [], problem: "no_identifier" }]);
    expect(html).toContain("Nothing was filled.");
  });

  it("says there is nothing new to fill only when every lookup succeeded", () => {
    expect(report([{ paperId: "a", filled: [], problem: null }])).toContain("Nothing new to fill.");
    expect(report([])).toContain("Nothing new to fill.");
  });

  it("counts what it filled whatever else went wrong", () => {
    const html = report([{ paperId: "a", filled: ["volume", "pages"], problem: null }, { paperId: "b", filled: [], problem: "failed" }]);
    expect(html).toContain("Filled 2 details in 1 paper.");
  });
});
