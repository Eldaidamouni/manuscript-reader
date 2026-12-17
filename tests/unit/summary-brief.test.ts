import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect, it, vi } from "vitest";
import { defaultEvidenceKeys, evidenceColumns, evidenceProgressSchema, evidenceRowSchema } from "../../src/shared/evidence";
import { paperSummarySchema, summaryFieldLabels, summaryFieldsSchema, type SummaryFields } from "../../src/shared/projects";
import type { LlmProvider, LlmStreamInput } from "../../src/server/adapters/llm";
import { claudeConfig, costMicros } from "../../src/server/ai-prices";
import { createApp } from "../../src/server/app";
import { openDatabase, type ReaderDatabase } from "../../src/server/database";
import { pages, papers, paperSummaries } from "../../src/server/schema";
import { verifyAbstractSuggestions, verifySummarySuggestions } from "../../src/server/summary-api";
import { readPaperSummary } from "../../src/server/summary-store";

const origin = "http://127.0.0.1";
const printed = "In the fully adjusted model, the HR was 1.42 (95% CI 1.10-1.83) per SD of NT-proBNP among 924 patients.";
const value = "HR 1.42 (95% CI, 1.10-1.83) per SD of NT-proBNP in the fully adjusted model";
const quoted = [{ quote: printed, pageNumber: 1 }];

function seed(db: ReaderDatabase, fields?: SummaryFields) {
  const id = ulid();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.insert(papers).values({
    id, title: "A cohort study", authors: ["Jiaman Hu"], year: 2024, readStatus: "queued", aiPolicy: "cloud_ok", hasTextLayer: true,
    pageCount: 1, fileSha256: id, ...times,
  }).run();
  db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text: printed, ...times }).run();
  if (fields) db.insert(paperSummaries).values({ id: ulid(), paperId: id, fields, ...times }).run();
  return id;
}

async function withApp(run: (tools: {
  db: ReaderDatabase; call: (method: string, path: string, body?: unknown) => Promise<Response>;
}) => Promise<void>, stream: LlmProvider["stream"] = async function* () { throw new Error("Unexpected request."); }) {
  const directory = await mkdtemp(join(tmpdir(), "reader-m48-"));
  const { db, close } = openDatabase(directory);
  const provider: LlmProvider = {
    name: "anthropic", model: "claude-opus-5-5", baseUrl: new URL("https://api.anthropic.com"), maxOutputTokens: 64_000, stream,
  };
  const app = createApp(db, directory, { getProvider: () => provider });
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { "Content-Type": "application/json", Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await run({ db, call });
  } finally {
    close();
    await rm(directory, { recursive: true, force: true });
  }
}

const reply = (fields: object[]) => JSON.stringify({ fields });
const effect = (brief: string) => ({ key: "effect", notReported: false, value, brief, evidence: quoted });
const verified = (fields: object[]) => verifySummarySuggestions(reply(fields), ["effect", "competingRisks"], [{ pageNumber: 1, text: printed }]);

it("keeps a short form only when it is 160 characters or fewer and every number in it is in the value", () => {
  // The plan's own example, written with an en dash where the value has a hyphen.
  expect(verified([effect("HR 1.42 (1.10–1.83) per SD, fully adjusted")]).effect)
    .toMatchObject({ text: value, brief: "HR 1.42 (1.10–1.83) per SD, fully adjusted" });
  // A number the value does not state: the short form goes, the value stays.
  const wrong = verified([effect("HR 1.24 (1.10–1.83) per SD")]).effect;
  expect(wrong).toMatchObject({ text: value, status: "ai_suggested" });
  expect(wrong).not.toHaveProperty("brief");
  // 924 is in the paper and the quote, but not in the value, so it cannot be in the short form.
  expect(verified([effect("HR 1.42 in 924 patients")]).effect).not.toHaveProperty("brief");
  const long = verified([effect(`HR 1.42 per SD ${"x".repeat(160)}`)]).effect;
  expect(long).toMatchObject({ text: value });
  expect(long).not.toHaveProperty("brief");
  const edge = `HR 1.42 per SD${" ".repeat(0)}${"y".repeat(160 - "HR 1.42 per SD".length)}`;
  expect(edge).toHaveLength(160);
  expect(verified([effect(edge)]).effect).toHaveProperty("brief", edge);
  expect(verified([effect("  ")]).effect).not.toHaveProperty("brief");
  // "Not reported" has nothing to shorten.
  const absent = verified([{ key: "competingRisks", notReported: true, value: "", brief: "Not reported in 2024", evidence: [] }]).competingRisks;
  expect(absent).toMatchObject({ text: "Not reported" });
  expect(absent).not.toHaveProperty("brief");
});

it("asks for every value that is not checked or removed, including what the paper studies, with the limits from configuration", async () => {
  const requests: LlmStreamInput[] = [];
  const stream: LlmProvider["stream"] = async function* (input) {
    requests.push(input);
    yield { type: "text", text: reply([{ ...effect("HR 1.42 per SD"), key: "sampleSize", value: "924 patients", brief: "924" }]) };
  };
  await withApp(async ({ db, call }) => {
    const suggested = (text: string) => ({ text, status: "ai_suggested" as const, pageNumber: 1, evidence: quoted });
    const id = seed(db, {
      studyDesign: { text: "Cohort", status: "confirmed", pageNumber: 1 },
      comparator: { ...suggested("Lowest tertile"), status: "dismissed" },
      sampleSize: suggested("My earlier suggestion"),
      exposure: suggested("NT-proBNP"),
    });
    const { id: projectId } = await (await call("POST", "/api/projects", { name: "P", targetJournal: null, cslStyle: "ama" })).json() as { id: string };
    expect((await call("PUT", `/api/projects/${projectId}/papers`, { paperIds: [id] })).ok).toBe(true);
    expect((await call("POST", "/api/evidence/fill", { projectId, paperIds: [id] })).status).toBe(202);
    await vi.waitFor(async () => expect(evidenceProgressSchema.parse(await (await call("GET", "/api/evidence/fill")).json()))
      .toMatchObject({ running: false, done: 1, failures: [] }));

    expect(requests).toHaveLength(1);
    const asked = Object.keys(JSON.parse(/^Requested fields: (.*)$/m.exec(requests[0].prompt)?.[1] ?? "{}") as object);
    expect(asked).toEqual([
      "aim", "cohort", "sampleSize", "population", "exposure", "outcome", "followUp", "effect", "adjustment", "competingRisks", "missingData", "limitations",
    ]);
    expect(requests[0].prompt).toMatch(/"aim":"The research question in one sentence"/);
    expect(requests[0].prompt).toMatch(/"effect":"[^"]*primary outcome, most-adjusted model first/);
    expect(requests[0].system).toMatch(/one quote for each statement that carries a number/);
    expect(requests[0].system).toMatch(/quote the table row as printed/);
    expect(requests[0].system).toMatch(/up to eight/);
    expect(requests[0].system).toMatch(/brief/);
    expect(requests[0].system).toMatch(/160 characters/);
    expect(requests[0]).toMatchObject({ maxOutputTokens: 8000, effort: "low" });
    expect(claudeConfig.tasks.paper_summary).toEqual({ maxOutputTokens: 8000, effort: "low", expectedOutputTokens: 5000 });

    // Claude's earlier unchecked value is replaced; the checked and the removed ones stay.
    const { fields } = readPaperSummary(db, id);
    expect(fields.sampleSize).toMatchObject({ text: "924 patients", status: "ai_suggested", brief: "924" });
    expect(fields.studyDesign).toMatchObject({ text: "Cohort", status: "confirmed" });
    expect(fields.comparator).toMatchObject({ text: "Lowest tertile", status: "dismissed" });
    expect(fields.exposure).toMatchObject({ text: "NT-proBNP" });

    // The table shows the short form, and prices a read at the larger output, with a follow-up for missed quotes (M76):
    // about a quarter of the text again, and its reply.
    const [row] = evidenceRowSchema.array().parse(await (await call("GET", `/api/evidence?projectId=${projectId}`)).json());
    expect(row.cells.sampleSize).toMatchObject({ text: "924 patients", brief: "924" });
    const provider = { name: "anthropic", model: "claude-opus-5-5", baseUrl: new URL("https://api.anthropic.com") };
    expect(row.costMicros).toBe(costMicros(provider, Math.ceil(printed.length / 2.1) + 1000 + Math.ceil(printed.length / 4 / 2.1) + 1000, 5000 + 800));

    // The fill no longer takes a list of columns: every read is a full read.
    expect((await call("POST", "/api/evidence/fill", { projectId, paperIds: [id], fields: ["studyDesign"] })).status).toBe(400);
  }, stream);
});

it("keeps the short form when a value is confirmed unchanged, drops it on an edit, and always keeps where the value came from", () =>
  withApp(async ({ db, call }) => {
    const suggested = (text: string, brief: string) =>
      ({ text, status: "ai_suggested" as const, pageNumber: 1, evidence: quoted, brief, source: "abstract" as const });
    const id = seed(db, { effect: suggested(value, "HR 1.42 per SD"), sampleSize: suggested("924 patients", "924") });
    const put = async (fields: object) => {
      const response = await call("PUT", `/api/papers/${id}/summary`, { fields });
      expect(response.ok).toBe(true);
      return paperSummarySchema.parse(await response.json()).fields;
    };
    expect((await put({ effect: { text: value, status: "confirmed", pageNumber: 1 } })).effect)
      .toEqual({ text: value, status: "confirmed", pageNumber: 1, evidence: quoted, brief: "HR 1.42 per SD", source: "abstract" });
    const edited = (await put({ sampleSize: { text: "925 patients", status: "confirmed", pageNumber: 1 } })).sampleSize;
    expect(edited).toEqual({ text: "925 patients", status: "confirmed", pageNumber: 1, evidence: quoted, source: "abstract" });
    // The reader cannot write either key: only Claude's read does.
    const typed = (await put({ population: { text: "Adults", status: "confirmed", pageNumber: null, brief: "Made up 7", source: "pdf" } })).population;
    expect(typed).toEqual({ text: "Adults", status: "confirmed", pageNumber: null });
  }));

it("reads a value saved before short forms, and adds 'What it studies' to the default columns", () => {
  const older = { studyDesign: { text: "Cohort", status: "ai_suggested", pageNumber: 1, evidence: [{ quote: "a cohort", pageNumber: 1 }] } };
  expect(summaryFieldsSchema.parse(older)).toEqual(older);
  expect(summaryFieldLabels.aim).toBe("What it studies");
  expect(evidenceColumns.aim).toBe("What it studies");
  expect(Object.keys(summaryFieldLabels)[0]).toBe("aim");
  expect(defaultEvidenceKeys).toEqual(["aim", "studyDesign", "sampleSize", "exposure", "outcome", "effect"]);
});

it("drops a short form that leaves out a minus sign, so the cell shows the value and its sign", () => {
  const read = (value: string, brief: string) => {
    const page = `The result was ${value}.`;
    const field = { key: "effect", notReported: false, value, brief, evidence: [{ quote: page, pageNumber: 1 }] };
    const fromPdf = verifySummarySuggestions(reply([field]), ["effect"], [{ pageNumber: 1, text: page }]).effect;
    const fromAbstract = verifyAbstractSuggestions(reply([field]), ["effect"], page).effect;
    expect(fromPdf).toMatchObject({ text: value });
    expect(fromAbstract).toMatchObject({ text: value });
    return [fromPdf?.brief ?? null, fromAbstract?.brief ?? null];
  };
  const dropped = [null, null];
  // The review's cases: a minus sign written as U+2212, and as a hyphen.
  expect(read("Mean difference −0.12 (−0.20 to −0.04) mmol/L", "MD 0.12 (0.20 to 0.04)")).toEqual(dropped);
  expect(read("beta -1.5 per SD", "beta 1.5 per SD")).toEqual(dropped);
  // A minus sign written as an en dash, or apart from its number.
  expect(read("beta –1.5 per SD", "beta 1.5 per SD")).toEqual(dropped);
  expect(read("beta - 1.5 per SD", "beta 1.5 per SD")).toEqual(dropped);
  // One number of three that loses its sign is enough.
  expect(read("MD −0.12 (−0.20 to −0.04)", "MD −0.12 (−0.20 to 0.04)")).toEqual(dropped);
  // Kept: the sign as the value has it, a range, and a hyphen after a letter, which is not a minus sign.
  expect(read("Mean difference −0.12 (−0.20 to −0.04) mmol/L", "MD −0.12 (−0.20 to −0.04)")).toEqual(Array(2).fill("MD −0.12 (−0.20 to −0.04)"));
  expect(read("beta -1.5 per SD", "β -1.5 per SD")).toEqual(Array(2).fill("β -1.5 per SD"));
  expect(read("HR 1.42 (1.10-1.83)", "HR 1.42 (1.10 to 1.83)")).toEqual(Array(2).fill("HR 1.42 (1.10 to 1.83)"));
  expect(read("HR 1.42 per SD of IL-6 in COVID-19", "HR 1.42 per SD IL 6, COVID 19")).toEqual(Array(2).fill("HR 1.42 per SD IL 6, COVID 19"));
});
