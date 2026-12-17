import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect, it, vi } from "vitest";
import { evidenceCoverageSchema, evidenceProgressSchema, evidenceRowSchema } from "../../src/shared/evidence";
import { paperSummarySchema, type SummaryFields } from "../../src/shared/projects";
import type { LlmProvider } from "../../src/server/adapters/llm";
import { createApp } from "../../src/server/app";
import { openDatabase, type ReaderDatabase } from "../../src/server/database";
import { pages, papers, paperSummaries } from "../../src/server/schema";
import { paperNumbers, quotesToFind } from "../../src/server/summary-api";
import { readPaperSummary } from "../../src/server/summary-store";

// M76: when a value states a number the paper prints but its quotes do not hold, Reader asks Claude once for the quotes.
const paperPages = [
  { pageNumber: 1, text: "This was a cohort study of 5381 adults followed for a median of 7 years." },
  { pageNumber: 2, text: "In the fully adjusted model the hazard ratio was 1.42 (1.10 to 1.83). Of these adults, 63% had a missing blood sample." },
  { pageNumber: 3, text: "Table 3 lists 0.85 for the second tertile." },
];
const first = "This was a cohort study of 5381 adults followed for a median of 7 years.";
const origin = "http://127.0.0.1";

function seed(db: ReaderDatabase, fields?: SummaryFields) {
  const id = ulid();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.insert(papers).values({
    id, title: "Quote fixture", authors: ["Ana Example"], year: 2024, readStatus: "reading", aiPolicy: "cloud_ok", hasTextLayer: true,
    pageCount: 3, fileSha256: id, ...times,
  }).run();
  db.insert(pages).values(paperPages.map((page) => ({ ...page, id: ulid(), paperId: id, ...times }))).run();
  if (fields) db.insert(paperSummaries).values({ id: ulid(), paperId: id, fields, ...times }).run();
  return id;
}

type Reply = (prompt: string) => string;
async function withApp(reply: Reply, run: (tools: {
  db: ReaderDatabase; stream: ReturnType<typeof vi.fn<LlmProvider["stream"]>>; call: (method: string, path: string, body?: unknown) => Promise<Response>;
}) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "reader-quotes-test-"));
  const { db, close } = openDatabase(directory);
  const stream = vi.fn<LlmProvider["stream"]>(async function* ({ prompt }) { yield { type: "text", text: reply(prompt) }; });
  const provider: LlmProvider = { name: "anthropic", model: "claude-opus-5-5", baseUrl: new URL("https://api.anthropic.com"), stream };
  const app = createApp(db, directory, { getProvider: () => provider });
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { "content-type": "application/json", origin }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await run({ db, stream, call });
  } finally {
    close();
    await rm(directory, { recursive: true, force: true });
  }
}

const read = JSON.stringify({ fields: [{
  key: "missingData", notReported: false, value: "63% of 5381 adults lacked a blood sample", brief: "",
  evidence: [{ quote: first, pageNumber: 1 }],
}] });
const quotes = (items: { key: string; number: string; quote: string; pageNumber: number }[]) => JSON.stringify({ quotes: items });
const missingQuote = "Of these adults, 63% had a missing blood sample.";

it("asks Claude once for the missing quotes, sends only the pages that print those numbers, and keeps only quotes it can check", () =>
  withApp((prompt) => prompt.startsWith("TASK: PAPER_QUOTES") ? quotes([
    { key: "missingData", number: "63", quote: "63% had a missing blood sample", pageNumber: 2 },
    // Not on its page, without the number, for another field, and for a number the value does not lack.
    { key: "missingData", number: "63", quote: "63% of all adults were invented", pageNumber: 2 },
    { key: "missingData", number: "63", quote: "In the fully adjusted model", pageNumber: 2 },
    { key: "effect", number: "1.42", quote: "the hazard ratio was 1.42", pageNumber: 2 },
    { key: "missingData", number: "5381", quote: "Table 3 lists 0.85", pageNumber: 3 },
  ]) : read, async ({ db, stream, call }) => {
    const id = seed(db);
    const response = await call("POST", `/api/papers/${id}/summary/suggest`);
    expect(response.status).toBe(200);
    expect(stream).toHaveBeenCalledTimes(2);
    const followUp = stream.mock.calls[1][0].prompt;
    expect(followUp.startsWith("TASK: PAPER_QUOTES\n")).toBe(true);
    expect(followUp).toContain("[p.2]");
    expect(followUp).not.toContain("[p.1]");
    expect(followUp).not.toContain("[p.3]");
    expect(followUp).toContain("63% of 5381 adults lacked a blood sample");
    const { fields } = paperSummarySchema.parse(await response.json());
    expect(fields.missingData).toEqual({
      text: "63% of 5381 adults lacked a blood sample", pageNumber: 1, status: "ai_suggested",
      evidence: [{ quote: first, pageNumber: 1 }, { quote: "63% had a missing blood sample", pageNumber: 2 }],
    });
    expect(fields.effect).toBeUndefined();
  }));

it("keeps the read and its warning when the follow-up fails", () =>
  withApp((prompt) => prompt.startsWith("TASK: PAPER_QUOTES") ? "not json" : read, async ({ db, stream, call }) => {
    const id = seed(db);
    expect((await call("POST", `/api/papers/${id}/summary/suggest`)).status).toBe(200);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(readPaperSummary(db, id).fields.missingData).toMatchObject({
      text: "63% of 5381 adults lacked a blood sample", warning: "63 is on p.2, not in these quotes. Check before confirming.",
    });
  }));

it("asks nothing more when the quotes hold every number", () =>
  withApp(() => JSON.stringify({ fields: [{
    key: "sampleSize", notReported: false, value: "5381 adults", brief: "", evidence: [{ quote: first, pageNumber: 1 }],
  }] }), async ({ db, stream, call }) => {
    const id = seed(db);
    expect((await call("POST", `/api/papers/${id}/summary/suggest`)).status).toBe(200);
    expect(stream).toHaveBeenCalledTimes(1);
  }));

it("finds missing quotes for saved values from the table, and never changes a value the reader confirmed meanwhile", () =>
  withApp((prompt) => quotes(prompt.includes("63%")
    ? [{ key: "missingData", number: "63", quote: missingQuote, pageNumber: 2 }]
    : [{ key: "effect", number: "1.42", quote: "the hazard ratio was 1.42 (1.10 to 1.83)", pageNumber: 2 }]),
  async ({ db, stream, call }) => {
    const flagged = (text: string, warning: string) => ({
      text, pageNumber: 1, status: "ai_suggested" as const, evidence: [{ quote: first, pageNumber: 1 }], warning,
    });
    const a = seed(db, {
      missingData: flagged("63% of 5381 adults", "63 is on p.2, not in these quotes. Check before confirming."),
      sampleSize: { text: "5381 adults", pageNumber: 1, status: "ai_suggested", evidence: [{ quote: first, pageNumber: 1 }] },
    });
    const b = seed(db, { effect: flagged("HR 1.42 (1.10 to 1.83) in 5381 adults", "1.42, 1.10 and 1.83 are on p.2, not in these quotes. Check before confirming.") });
    const done = seed(db, { sampleSize: { text: "5381 adults", pageNumber: 1, status: "ai_suggested", evidence: [{ quote: first, pageNumber: 1 }] } });
    const { id: projectId } = await (await call("POST", "/api/projects", { name: "P", targetJournal: null, cslStyle: "ama" })).json() as { id: string };
    await call("PUT", `/api/projects/${projectId}/papers`, { paperIds: [a, b, done] });

    const coverage = evidenceCoverageSchema.parse(await (await call("GET", `/api/projects/${projectId}/evidence/coverage`)).json());
    expect(coverage.quotes.values).toBe(2);
    expect(coverage.quotes.paperIds.toSorted()).toEqual([a, b].toSorted());
    expect(coverage.quotes.costMicros).toBeGreaterThan(0);
    expect(stream).not.toHaveBeenCalled();

    // The reader confirms b's value before Claude's quotes arrive, so b stays as the reader left it.
    await call("PUT", `/api/papers/${b}/summary`, { fields: { effect: { text: "HR 1.42", status: "confirmed", pageNumber: 2 } } });
    const started = await call("POST", `/api/projects/${projectId}/evidence/quotes`, { paperIds: [a, b] });
    expect(started.status).toBe(202);
    const state = await vi.waitFor(async () => {
      const progress = evidenceProgressSchema.parse(await (await call("GET", "/api/evidence/fill")).json());
      expect(progress.running).toBe(false);
      return progress;
    });
    expect(state).toMatchObject({ kind: "quotes", total: 2, done: 2, failures: [] });
    expect(stream).toHaveBeenCalledTimes(1);
    expect(readPaperSummary(db, a).fields.missingData).toEqual({
      text: "63% of 5381 adults", pageNumber: 1, status: "ai_suggested", evidence: [{ quote: first, pageNumber: 1 }, { quote: missingQuote, pageNumber: 2 }],
    });
    expect(readPaperSummary(db, b).fields.effect).toMatchObject({ text: "HR 1.42", status: "confirmed" });
    const after = evidenceCoverageSchema.parse(await (await call("GET", `/api/projects/${projectId}/evidence/coverage`)).json());
    expect(after.quotes.values).toBe(0);
    // Only papers in this project's table.
    expect((await call("POST", `/api/projects/${projectId}/evidence/quotes`, { paperIds: [ulid()] })).status).toBe(400);
  }));

it("confirms a paper's checked values only, and marks them in the table", () =>
  withApp(() => "", async ({ db, call }) => {
    const checked = { text: "5381 adults", pageNumber: 1, status: "ai_suggested" as const, evidence: [{ quote: first, pageNumber: 1 }], brief: "5381" };
    const id = seed(db, {
      sampleSize: checked,
      missingData: { ...checked, text: "63% of 5381 adults", warning: "63 is on p.2, not in these quotes. Check before confirming." },
      aim: { ...checked, text: "A cohort study", source: "abstract", warning: "From the abstract only. Check against the full paper." },
      competingRisks: { text: "Not reported", pageNumber: null, status: "ai_suggested", evidence: [], warning: "Claude found no mention of this." },
      // A value with no figure has nothing Reader compared, so it is not called checked.
      studyDesign: { ...checked, text: "Cohort study" },
    });
    const { id: projectId } = await (await call("POST", "/api/projects", { name: "P", targetJournal: null, cslStyle: "ama" })).json() as { id: string };
    await call("PUT", `/api/projects/${projectId}/papers`, { paperIds: [id] });
    const [row] = evidenceRowSchema.array().parse(await (await call("GET", `/api/evidence?projectId=${projectId}`)).json());
    expect(row.cells.sampleSize?.checked).toBe(true);
    expect(row.cells.missingData?.checked).toBe(false);
    expect(row.cells.aim?.checked).toBe(false);
    expect(row.cells.studyDesign?.checked).toBe(false);

    const response = await call("POST", `/api/papers/${id}/summary/confirm-checked`);
    expect(response.status).toBe(200);
    const { fields } = paperSummarySchema.parse(await response.json());
    expect(fields.sampleSize).toEqual({ text: "5381 adults", pageNumber: 1, status: "confirmed", evidence: [{ quote: first, pageNumber: 1 }], brief: "5381" });
    expect(fields.missingData?.status).toBe("ai_suggested");
    expect(fields.aim?.status).toBe("ai_suggested");
    expect(fields.competingRisks?.status).toBe("ai_suggested");
    expect(fields.studyDesign?.status).toBe("ai_suggested");
    expect((await call("POST", `/api/papers/${ulid()}/summary/confirm-checked`)).status).toBe(404);
  }));

it("never sends a reference list for missing quotes, and prefers a page the value already quotes", () => {
  const references = Array.from({ length: 8 }, (_, index) => `${index + 1}. Doe A, Roe B. A study. J Example. 2015;${10 + index}:63-70.`).join("\n");
  const pages = [
    { pageNumber: 1, text: "We studied 5381 adults in 2015." },
    { pageNumber: 2, text: "Of these adults, 63% had a missing blood sample." },
    { pageNumber: 3, text: "The 63 sites joined in 2015." },
    { pageNumber: 4, text: references },
  ];
  const field = { text: "63% missing, recruited in 2015", pageNumber: 2, status: "ai_suggested" as const, evidence: [{ quote: "Of these adults", pageNumber: 2 }] };
  // Page 4 prints both numbers but is a reference list; page 3 prints both too, but page 1 and 2 are not needed then.
  expect([...quotesToFind({ missingData: field }, paperNumbers(pages)).pageNumbers]).toEqual([3]);
  // Without page 3, the value's own page 2 is chosen for 63 before page 4, and page 1 for 2015.
  expect([...quotesToFind({ missingData: field }, paperNumbers(pages.filter(({ pageNumber }) => pageNumber !== 3))).pageNumbers].toSorted()).toEqual([1, 2]);
});

it("keeps no follow-up quote that is only a number (M77)", () =>
  withApp((prompt) => prompt.startsWith("TASK: PAPER_QUOTES") ? quotes([
    { key: "missingData", number: "63", quote: "63%", pageNumber: 2 },
  ]) : read, async ({ db, stream, call }) => {
    const id = seed(db);
    expect((await call("POST", `/api/papers/${id}/summary/suggest`)).status).toBe(200);
    expect(stream.mock.calls[1][0].system).toMatch(/never a number alone/);
    expect(readPaperSummary(db, id).fields.missingData).toMatchObject({
      evidence: [{ quote: first, pageNumber: 1 }], warning: "63 is on p.2, not in these quotes. Check before confirming.",
    });
  }));
