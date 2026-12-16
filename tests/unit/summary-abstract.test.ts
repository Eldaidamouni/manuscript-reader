import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { expect, it, vi } from "vitest";
import { evidenceCoverageSchema, evidenceRowSchema } from "../../src/shared/evidence";
import type { AiPolicy } from "../../src/shared/library";
import { paperSummarySchema, suggestionLabel, type SummaryFields } from "../../src/shared/projects";
import { rowsToFill } from "../../src/client/evidenceView";
import type { LlmProvider } from "../../src/server/adapters/llm";
import { claudeConfig } from "../../src/server/ai-prices";
import { createApp } from "../../src/server/app";
import { openDatabase, type ReaderDatabase } from "../../src/server/database";
import { evidenceWorkbook, evidenceDocument } from "../../src/server/evidence-export";
import { pages, papers, paperSummaries } from "../../src/server/schema";
import { recheckSummaries } from "../../src/server/summary-api";
import { readConfirmedSummary, readPaperSummary } from "../../src/server/summary-store";

const origin = "http://127.0.0.1";
const abstract = [
  "Background: Lipoprotein(a) may predict stroke.",
  "Methods: This was a retrospective cohort study of 3,413 adults followed for a median of 8.2 years.",
  "Results: The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD, and 0.85 in women.",
].join(" ");
const abstractNote = "From the abstract only. Check against the full paper.";
const pageText = "This was a retrospective cohort study of 3,413 adults. The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD.";

type Seed = { aiPolicy?: AiPolicy; abstract?: string | null; fields?: SummaryFields; withPdf?: boolean; scanned?: boolean };

function seed(db: ReaderDatabase, { aiPolicy = "cloud_ok", abstract: text = abstract, fields, withPdf = false, scanned = false }: Seed = {}) {
  const id = ulid();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.insert(papers).values({
    id, title: "An abstract-only paper", authors: ["Ann Zed"], year: 2024, readStatus: "queued", aiPolicy, abstract: text,
    hasTextLayer: withPdf, pageCount: withPdf || scanned ? 1 : 0, fileSha256: withPdf || scanned ? id : null, ...times,
  }).run();
  // A scanned PDF has pages, but no text on them.
  if (scanned) db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text: "", ...times }).run();
  if (withPdf) db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text: pageText, ...times }).run();
  if (fields) db.insert(paperSummaries).values({ id: ulid(), paperId: id, fields, ...times }).run();
  return id;
}

/** A PDF arrives for a paper that had none. */
function attach(db: ReaderDatabase, id: string) {
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.update(papers).set({ fileSha256: id, hasTextLayer: true, pageCount: 1 }).where(eq(papers.id, id)).run();
  db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text: pageText, ...times }).run();
}

async function withApp(
  run: (tools: { db: ReaderDatabase; call: (method: string, path: string, body?: unknown) => Promise<Response> }) => Promise<void>,
  provider: () => LlmProvider | null = () => null,
) {
  const directory = await mkdtemp(join(tmpdir(), "reader-abstract-test-"));
  const { db, close } = openDatabase(directory);
  const app = createApp(db, directory, { getProvider: provider });
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { "content-type": "application/json", origin }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await run({ db, call });
  } finally {
    close();
    await rm(directory, { recursive: true, force: true });
  }
}

const cloud = (stream: LlmProvider["stream"]): LlmProvider =>
  ({ name: "anthropic", model: "claude-opus-5-5", baseUrl: new URL("https://api.anthropic.com"), maxOutputTokens: 16_000, stream });
const replying = (reply: () => unknown) => vi.fn<LlmProvider["stream"]>(async function* () {
  yield { type: "text", text: JSON.stringify(reply()) };
});
const suggest = async (call: (method: string, path: string) => Promise<Response>, id: string) => {
  const response = await call("POST", `/api/papers/${id}/summary/suggest`);
  return { status: response.status, body: await response.json() as unknown };
};

it("reads a paper without a PDF from its abstract, keeps only quotes that are in it, and marks every value", () => {
  let reply: unknown = {};
  const stream = replying(() => reply);
  return withApp(async ({ db, call }) => {
    const id = seed(db, { fields: { exposure: { text: "Lipoprotein(a)", status: "confirmed", pageNumber: null } } });
    reply = { fields: [
      { key: "studyDesign", notReported: false, value: "Retrospective cohort study of 3,413 adults", brief: "Retrospective cohort",
        evidence: [{ quote: "This was a retrospective cohort study of 3,413 adults" }, { quote: "a randomised trial of purple bicycles" }] },
      { key: "effect", notReported: false, value: "HR 1.42 (1.10-1.83) per SD; 0.85 in women; 2.71 in men", brief: "",
        evidence: [{ quote: "The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD" }] },
      { key: "outcome", notReported: false, value: "Stroke", brief: "", evidence: [{ quote: "an invented passage about stroke" }] },
      { key: "cohort", notReported: true, value: "", brief: "", evidence: [] },
    ] };
    const { status, body } = await suggest(call, id);
    expect(status).toBe(200);
    const { fields } = paperSummarySchema.parse(body);

    // The fabricated quote is dropped, and the value keeps the real one, with no page.
    expect(fields.studyDesign).toEqual({
      text: "Retrospective cohort study of 3,413 adults", status: "ai_suggested", pageNumber: null, source: "abstract",
      brief: "Retrospective cohort", evidence: [{ quote: "This was a retrospective cohort study of 3,413 adults", pageNumber: null }],
      warning: abstractNote,
    });
    // A number in the abstract but not in the quotes, and one that is nowhere in it.
    expect(fields.effect?.warning).toBe(`Not found anywhere in the abstract: 2.71. 0.85 is in the abstract, not in these quotes. ${abstractNote}`);
    expect(suggestionLabel(fields.effect?.warning)).toBe("Number not found");
    expect(suggestionLabel(fields.studyDesign?.warning)).toBe("From the abstract");
    // A value whose only quote is not in the abstract is not kept.
    expect(fields).not.toHaveProperty("outcome");
    // An abstract that says nothing about a field does not mean the paper doesn't.
    expect(fields.cohort).toMatchObject({ text: "Not in the abstract", status: "ai_suggested", pageNumber: null, source: "abstract", evidence: [] });
    expect(fields.cohort?.warning).toContain("full paper");
    expect(fields.exposure).toEqual({ text: "Lipoprotein(a)", status: "confirmed", pageNumber: null });

    // Only the abstract is sent, under its own task, for the fields an abstract can answer.
    const { prompt, maxOutputTokens, schema } = stream.mock.calls[0][0];
    expect(prompt.startsWith("TASK: PAPER_SUMMARY_ABSTRACT\n")).toBe(true);
    expect(prompt).toContain(abstract);
    expect(prompt).not.toContain("[p.");
    const requested = Object.keys(JSON.parse(prompt.split("\n").find((line) => line.startsWith("Requested fields: "))!.slice(18)) as object);
    expect(requested).toEqual(["aim", "studyDesign", "cohort", "sampleSize", "population", "outcome", "followUp", "effect"]);
    expect(maxOutputTokens).toBe(claudeConfig.tasks.paper_summary_abstract.maxOutputTokens);
    expect(JSON.stringify(schema)).not.toContain("pageNumber");
  }, () => cloud(stream));
});

it("reads a scanned PDF's abstract, since its pages have no text", () => {
  const stream = replying(() => ({ fields: [] }));
  return withApp(async ({ db, call }) => {
    const scanned = seed(db, { scanned: true });
    expect((await suggest(call, scanned)).status).toBe(200);
    expect(stream.mock.calls[0][0].prompt.startsWith("TASK: PAPER_SUMMARY_ABSTRACT\n")).toBe(true);
    // Without an abstract it cannot be read.
    expect((await suggest(call, seed(db, { scanned: true, abstract: null }))).status).toBe(422);
    const id = await project(call, [scanned]);
    const [row] = evidenceRowSchema.array().parse(await (await call("GET", `/api/evidence?projectId=${id}`)).json());
    expect(row).toMatchObject({ readsAbstract: true, hasFile: true, blocked: null });
  }, () => cloud(stream));
});

it("refuses to send an abstract that the paper's AI access does not allow, without asking AI", () => {
  const stream = vi.fn<LlmProvider["stream"]>();
  const provider = vi.fn(() => cloud(stream));
  return withApp(async ({ db, call }) => {
    expect((await suggest(call, seed(db, { aiPolicy: "no_ai" }))).status).toBe(403);
    expect(provider).not.toHaveBeenCalled();
    expect((await suggest(call, seed(db, { aiPolicy: "local_only" }))).status).toBe(403);
    // Without a PDF or an abstract there is nothing to read.
    expect((await suggest(call, seed(db, { abstract: null }))).status).toBe(422);
    expect((await suggest(call, seed(db, { abstract: "   " }))).status).toBe(422);
    expect(stream).not.toHaveBeenCalled();
  }, provider);
});

it("checks an abstract value's numbers against the abstract when Reader starts, and keeps its mark", () => withApp(async ({ db }) => {
  const quote = "The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD";
  const id = seed(db, { fields: {
    effect: {
      text: "HR 1.42 per SD; 0.85 in women", status: "ai_suggested", pageNumber: null, source: "abstract",
      evidence: [{ quote, pageNumber: null }], warning: "Not found anywhere in the paper: 0.85. Check before confirming.",
    },
    sampleSize: {
      text: "3,413 adults", status: "ai_suggested", pageNumber: null, source: "abstract",
      evidence: [{ quote: "a retrospective cohort study of 3,413 adults", pageNumber: null }], warning: abstractNote,
    },
  } });
  expect(recheckSummaries(db)).toEqual({ skipped: 0, updated: 1 });
  const { fields } = readPaperSummary(db, id);
  expect(fields.effect?.warning).toBe(`0.85 is in the abstract, not in these quotes. ${abstractNote}`);
  expect(fields.sampleSize?.warning).toBe(abstractNote);
  // Nothing changes the second time.
  expect(recheckSummaries(db)).toEqual({ skipped: 0, updated: 0 });
}));

it("after a PDF arrives, a new read replaces unchecked abstract values and keeps checked ones, still marked", () => {
  let reply: unknown = {};
  const stream = replying(() => reply);
  return withApp(async ({ db, call }) => {
    const fromAbstract = (text: string, quote: string) =>
      ({ text, status: "ai_suggested" as const, pageNumber: null, source: "abstract" as const, evidence: [{ quote, pageNumber: null }], warning: abstractNote });
    const id = seed(db, { fields: {
      studyDesign: fromAbstract("Retrospective cohort", "This was a retrospective cohort study"),
      sampleSize: { ...fromAbstract("3,413 adults", "3,413 adults"), status: "confirmed" },
      followUp: fromAbstract("Median 8.2 years", "followed for a median of 8.2 years"),
    } });
    const before = evidenceRowSchema.array().parse(await (await call("GET", `/api/evidence?projectId=${await project(call, [id])}`)).json())[0];
    expect(before).toMatchObject({ reading: "abstract", readsAbstract: true, hasFile: false, cells: { studyDesign: { source: "abstract" } } });

    attach(db, id);
    reply = { fields: [{ key: "studyDesign", notReported: false, value: "Retrospective cohort study", brief: "",
      evidence: [{ quote: "This was a retrospective cohort study", pageNumber: 1 }] }] };
    const { status, body } = await suggest(call, id);
    expect(status).toBe(200);
    const { fields } = paperSummarySchema.parse(body);
    expect(stream.mock.calls[0][0].prompt.startsWith("TASK: PAPER_SUMMARY\n")).toBe(true);
    expect(fields.studyDesign).toEqual({
      text: "Retrospective cohort study", status: "ai_suggested", pageNumber: 1, evidence: [{ quote: "This was a retrospective cohort study", pageNumber: 1 }],
    });
    expect(fields.sampleSize).toMatchObject({ text: "3,413 adults", status: "confirmed", source: "abstract" });
    // The full text gave no supported value for follow-up, so the abstract's stays, with its mark.
    expect(fields.followUp).toMatchObject({ source: "abstract", warning: abstractNote });
  }, () => cloud(stream));
});

it("offers a paper read only from its abstract again once its PDF arrives, and reads an abstract for its own columns only", () => withApp(async ({ db, call }) => {
  const unread = seed(db);
  const fromAbstract = seed(db, { fields: { studyDesign: {
    text: "Cohort", status: "ai_suggested", pageNumber: null, source: "abstract", evidence: [{ quote: "cohort", pageNumber: null }], warning: abstractNote,
  } } });
  const nothing = seed(db, { abstract: null });
  const id = await project(call, [unread, fromAbstract, nothing]);
  const coverage = async () => evidenceCoverageSchema.parse(await (await call("GET", `/api/projects/${id}/evidence/coverage`)).json());
  const rows = async () => evidenceRowSchema.array().parse(await (await call("GET", `/api/evidence?projectId=${id}`)).json());
  expect(await coverage()).toMatchObject({ total: 3, read: 1, withoutPdf: 3, withAbstract: 2, toRead: [unread] });
  const listed = new Map((await rows()).map((row) => [row.paperId, row]));
  expect(listed.get(unread)).toMatchObject({ blocked: null, reading: null, readsAbstract: true });
  expect(listed.get(nothing)?.blocked).toBe("This paper has no file or abstract.");
  // Adjustment is not asked of an abstract, so a blank adjustment cell does not offer it again.
  expect(rowsToFill([listed.get(fromAbstract)!], ["studyDesign", "adjustment"]).readable).toEqual([]);
  expect(rowsToFill([listed.get(fromAbstract)!], ["outcome"]).readable).toHaveLength(1);

  attach(db, fromAbstract);
  expect((await coverage()).toRead).toEqual(expect.arrayContaining([unread, fromAbstract]));
  const after = (await rows()).find(({ paperId }) => paperId === fromAbstract)!;
  expect(after).toMatchObject({ reading: "abstract", readsAbstract: false, hasFile: true });
  // Its cells are all filled, but the full text has not been read yet.
  expect(rowsToFill([after], ["studyDesign"]).readable).toEqual([after]);
}, () => cloud(vi.fn())));

it("prices an abstract read at the abstract's own output", () => withApp(async ({ db, call }) => {
  const id = await project(call, [seed(db)]);
  const [row] = evidenceRowSchema.array().parse(await (await call("GET", `/api/evidence?projectId=${id}`)).json());
  const { expectedOutputTokens } = claudeConfig.tasks.paper_summary_abstract;
  // Claude Opus 5.5: $4 input and $20 output per million tokens.
  expect(row.costMicros).toBe(Math.round((Math.ceil(abstract.length / 2.1) + 1000) * 4 + expectedOutputTokens * 20));
}, () => cloud(vi.fn())));

it("labels a checked abstract value for drafting, and marks abstract values in exports and notes", () => withApp(async ({ db, call }) => {
  const id = seed(db, { fields: {
    studyDesign: { text: "Retrospective cohort", status: "confirmed", pageNumber: null, source: "abstract", evidence: [{ quote: "retrospective cohort study", pageNumber: null }] },
    effect: { text: "HR 1.42", status: "ai_suggested", pageNumber: null, source: "abstract", evidence: [{ quote: "hazard ratio was 1.42", pageNumber: null }], warning: abstractNote },
    exposure: { text: "Lp(a)", status: "confirmed", pageNumber: 2 },
  } });
  expect(readConfirmedSummary(db, id)).toEqual({ studyDesign: "Retrospective cohort (from the abstract only)", exposure: "Lp(a)" });

  const rows = evidenceRowSchema.array().parse(await (await call("GET", `/api/evidence?projectId=${await project(call, [id])}`)).json())
    .map((row) => ({ ...row, fields: readPaperSummary(db, row.paperId).fields }));
  const content = { heading: "Evidence table: P", columns: ["studyDesign", "effect"] as const, rows, confirmedOnly: false };
  const sheet = ["sheet1", "sheet2"].map((name) => unzipped(evidenceWorkbook({ ...content, columns: [...content.columns] }), `xl/worksheets/${name}.xml`)).join("");
  expect(sheet).toContain("[Abstract only] Retrospective cohort");
  expect(sheet).toContain("[Not confirmed] [Abstract only] HR 1.42");
  // The Sources sheet says where each quote is: the abstract has no page.
  expect(sheet).toMatch(/<t xml:space="preserve">Abstract<\/t>/);
  const word = unzipped(evidenceDocument({ ...content, columns: [...content.columns] }), "word/document.xml");
  expect(word).toContain("[Abstract only] ");
  expect(word).toContain("marks a value Claude read from the abstract");

  const notes = await (await call("GET", `/api/papers/${id}/notes.md`)).text();
  expect(notes).toMatch(/### Study design\n\n\*From the abstract only\*\n\nRetrospective cohort/);
}));

/** One file of an exported workbook or document, read with the system's own unzip. */
function unzipped(bytes: Uint8Array, name: string) {
  const directory = mkdtempSync(join(tmpdir(), "reader-abstract-office-"));
  try {
    const file = join(directory, "file.zip");
    writeFileSync(file, bytes);
    return execFileSync("/usr/bin/unzip", ["-p", file, name], { encoding: "utf8" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function project(call: (method: string, path: string, body?: unknown) => Promise<Response>, paperIds: string[]) {
  const { id } = await (await call("POST", "/api/projects", { name: "P", targetJournal: null, cslStyle: "ama" })).json() as { id: string };
  expect((await call("PUT", `/api/projects/${id}/papers`, { paperIds })).ok).toBe(true);
  return id;
}
