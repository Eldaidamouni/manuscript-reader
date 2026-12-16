import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect, it, vi } from "vitest";
import { numberPointers, type SummaryFields } from "../../src/shared/projects";
import { openDatabase, type ReaderAppDatabase as ReaderDatabase } from "../../src/server/database";
import { pages, papers } from "../../src/server/schema";
import { recheckSummaries, verifySummarySuggestions } from "../../src/server/summary-api";
import { readPaperSummary, savePaperSummary, saveSummarySuggestions } from "../../src/server/summary-store";

// A recheck must never reach a provider: any call would fail this file.
const providerCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/server/adapters/llm", async (original) => {
  const actual = await original<typeof import("../../src/server/adapters/llm")>();
  return { ...actual, getConfiguredProvider: () => { providerCalls.count += 1; throw new Error("No provider in this test."); } };
});

// The number 0.85 is printed only on p.2; 1.42 only on p.3; the quote is on p.1.
const paperPages = [
  { pageNumber: 1, text: "Higher troponin was associated with death (HR 1.10)." },
  { pageNumber: 2, text: "In the fully adjusted model the hazard ratio was 0.85 among women." },
  { pageNumber: 3, text: "Table 2. Men: 1.42 (1.10 to 1.83). Women: 0.85." },
];
const quote = "Higher troponin was associated with death (HR 1.10).";

async function withDb(run: (db: ReaderDatabase) => void) {
  const directory = await mkdtemp(join(tmpdir(), "reader-pointer-test-"));
  const database = openDatabase(directory);
  try {
    run(database.db);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function seed(db: ReaderDatabase) {
  const id = ulid();
  const now = new Date();
  db.insert(papers).values({
    id, title: "Pointer fixture", authors: [], readStatus: "reading", aiPolicy: "local_only", hasTextLayer: true, pageCount: 3, createdAt: now, updatedAt: now,
  }).run();
  db.insert(pages).values(paperPages.map((page) => ({ ...page, paperId: id, id: ulid(), createdAt: now, updatedAt: now }))).run();
  return id;
}

const rawRow = (db: ReaderDatabase, paperId: string) => db.$client
  .prepare("SELECT fields, updated_at AS updatedAt FROM paper_summaries WHERE paper_id = ?").get(paperId) as { fields: string; updatedAt: number };

const reply = (value: string) => JSON.stringify({ fields: { effect: { value, evidence: [{ quote, pageNumber: 1 }] } } });
const warningFor = (value: string) => verifySummarySuggestions(reply(value), ["effect"], paperPages).effect?.warning;

it("names the page of a number that is printed only on p.2", () => {
  expect(warningFor("HR 1.10 overall and 0.85 in women")).toBe("0.85 is on p.2, not in these quotes. Check before confirming.");
});

it("groups numbers by the first page they are on, and lists them in the order the value states them", () => {
  expect(warningFor("HR 1.10; men 1.42; women 0.85")).toBe(
    "1.42 is on p.3, not in these quotes. 0.85 is on p.2, not in these quotes. Check before confirming.");
  expect(warningFor("HR 1.10; 1.83 and 1.42 in men")).toBe("1.83 and 1.42 are on p.3, not in these quotes. Check before confirming.");
});

it("still says when a number is absent, and still flags a small integer", () => {
  expect(warningFor("HR 1.10 and 0.73")).toBe("Not found anywhere in the paper: 0.73. Check before confirming.");
  expect(warningFor("HR 1.10 in 7 cohorts")).toBe("Not found anywhere in the paper: 7. Check before confirming.");
  expect(warningFor("HR 1.10, 0.73 and 0.85")).toBe(
    "Not found anywhere in the paper: 0.73. 0.85 is on p.2, not in these quotes. Check before confirming.");
});

it("reads the pages back out of a warning, for the links", () => {
  const warning = "Not found anywhere in the paper: 0.73. 1.83 and 1.42 are on p.3, not in these quotes. 0.85 is on p.12, not in these quotes. Check before confirming.";
  // start and end mark "p.3" and "p.12", which the page shows as links.
  expect(numberPointers(warning)).toEqual([
    { numbers: ["1.83", "1.42"], pageNumber: 3, start: warning.indexOf("p.3"), end: warning.indexOf("p.3") + 3 },
    { numbers: ["0.85"], pageNumber: 12, start: warning.indexOf("p.12"), end: warning.indexOf("p.12") + 4 },
  ]);
  expect(numberPointers("In the paper, but not in the quotes below: 0.85. Check before confirming.")).toEqual([]);
  expect(numberPointers(undefined)).toEqual([]);
});

it("keeps a long warning to whole sentences, so a page number is never cut", () => {
  const many = Array.from({ length: 200 }, (_, index) => `${index + 2000}`);
  const pages = [{ pageNumber: 1, text: quote }, ...many.map((number, index) => ({ pageNumber: index + 2, text: `n = ${number}` }))];
  const warning = verifySummarySuggestions(reply(`HR 1.10; ${many.join("; ")}`), ["effect"], pages).effect?.warning ?? "";
  expect(warning.length).toBeLessThanOrEqual(1_000);
  expect(warning).toMatch(/not in these quotes\. Check before confirming\.$/);
  for (const { numbers, pageNumber } of numberPointers(warning)) expect(pageNumber).toBe(Number(numbers[0]) - 1998);
});

it("rewrites old warnings at launch with a page pointer, on unchecked values only, and asks no provider", () => withDb((db) => {
  const id = seed(db);
  const evidence = [{ quote, pageNumber: 1 }];
  const old = "In the paper, but not in the quotes below: 0.85. Check before confirming.";
  // In the key order Reader writes, so the row's text can be compared byte for byte.
  const checked = { text: "HR 0.85 in women", status: "confirmed" as const, pageNumber: 2, evidence, warning: old };
  savePaperSummary(db, id, 3, { adjustment: { text: "Cox model", status: "confirmed", pageNumber: 1 } });
  saveSummarySuggestions(db, id, {
    effect: { text: "HR 1.10 overall and 0.85 in women", pageNumber: 1, status: "ai_suggested", evidence, warning: old },
    followUp: { text: "1.42 years", pageNumber: 1, status: "ai_suggested", evidence, warning: "In the paper, but not in the quotes below: 1.42. Check before confirming." },
  } satisfies SummaryFields, ["effect", "followUp"]);
  // A confirmed value with an old warning is written directly, as an older Reader could have left it.
  const stored = JSON.parse(rawRow(db, id).fields) as SummaryFields;
  db.$client.prepare("UPDATE paper_summaries SET fields = ? WHERE paper_id = ?").run(JSON.stringify({ ...stored, population: checked }), id);
  const confirmedBefore = JSON.stringify((JSON.parse(rawRow(db, id).fields) as SummaryFields).population);
  const adjustmentBefore = JSON.stringify((JSON.parse(rawRow(db, id).fields) as SummaryFields).adjustment);

  recheckSummaries(db);
  const { fields } = readPaperSummary(db, id);
  expect(fields.effect).toEqual({
    text: "HR 1.10 overall and 0.85 in women", pageNumber: 1, status: "ai_suggested", evidence,
    warning: "0.85 is on p.2, not in these quotes. Check before confirming.",
  });
  expect(fields.followUp?.warning).toBe("1.42 is on p.3, not in these quotes. Check before confirming.");
  const after = JSON.parse(rawRow(db, id).fields) as SummaryFields;
  expect(JSON.stringify(after.population)).toBe(confirmedBefore);
  expect(JSON.stringify(after.adjustment)).toBe(adjustmentBefore);
  expect(providerCalls.count).toBe(0);

  // A second launch writes nothing.
  const once = rawRow(db, id);
  recheckSummaries(db);
  expect(rawRow(db, id)).toEqual(once);
}));

it("leaves a suggestion the reader confirmed byte for byte as it was saved, while rewriting another note", () => withDb((db) => {
  const id = seed(db);
  const fields = verifySummarySuggestions(JSON.stringify({ fields: {
    effect: { value: "HR 1.10 overall and 0.85 in women", evidence: [{ quote, pageNumber: 1 }] },
    followUp: { value: "1.42 years", evidence: [{ quote, pageNumber: 1 }] },
  } }), ["effect", "followUp"], paperPages);
  saveSummarySuggestions(db, id, fields, ["effect", "followUp"]);
  savePaperSummary(db, id, 3, { effect: { text: "HR 1.10 overall and 0.85 in women", status: "confirmed", pageNumber: 1 } });
  const stored = JSON.parse(rawRow(db, id).fields) as SummaryFields;
  const old = "In the paper, but not in the quotes below: 1.42. Check before confirming.";
  db.$client.prepare("UPDATE paper_summaries SET fields = ? WHERE paper_id = ?")
    .run(JSON.stringify({ ...stored, followUp: { ...stored.followUp, warning: old } }), id);
  const confirmedBefore = JSON.stringify((JSON.parse(rawRow(db, id).fields) as SummaryFields).effect);
  expect(confirmedBefore).toContain("\"status\":\"confirmed\"");

  recheckSummaries(db);
  const after = JSON.parse(rawRow(db, id).fields) as SummaryFields;
  expect(after.followUp?.warning).toBe("1.42 is on p.3, not in these quotes. Check before confirming.");
  expect(JSON.stringify(after.effect)).toBe(confirmedBefore);
}));
