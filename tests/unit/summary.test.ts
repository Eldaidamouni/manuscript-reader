import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect, it, vi } from "vitest";
import { paperSummarySchema } from "../../src/shared/projects";
import type { AiPolicy } from "../../src/shared/library";
import type { LlmProvider } from "../../src/server/adapters/llm";
import { setLimits } from "../../src/server/ai-store";
import { createApp } from "../../src/server/app";
import { openDatabase, type ReaderDatabase } from "../../src/server/database";
import { pages, papers } from "../../src/server/schema";
import { recheckSummaries, verifySummarySuggestions } from "../../src/server/summary-api";
import { readConfirmedSummary, readPaperSummary, savePaperSummary, saveSummarySuggestions } from "../../src/server/summary-store";

const first = "This was a retrospective cohort study of 31 participants.";
const second = "The investigators fitted a Cox regression.";
const evidence = [{ pageNumber: 1, text: first }, { pageNumber: 2, text: second }];
const summaryPath = (id: string) => `/api/papers/${id}/summary`;
const confirmed = (text: string, pageNumber: number | null = null) => ({ text, status: "confirmed", pageNumber });

function summaryReply(fields: object) {
  return JSON.stringify({ fields });
}

function seed(db: ReaderDatabase, aiPolicy: AiPolicy = "local_only", hasTextLayer = true) {
  const id = ulid();
  const now = new Date();
  const timestamps = { createdAt: now, updatedAt: now };
  db.insert(papers).values({
    id, title: "Summary fixture", authors: [], readStatus: "reading", aiPolicy, hasTextLayer, pageCount: 2, ...timestamps,
  }).run();
  db.insert(pages).values(evidence.map((page) => ({ ...page, paperId: id, id: ulid(), ...timestamps }))).run();
  return id;
}

async function withDb(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "reader-summary-test-"));
  const database = openDatabase(directory);
  try {
    await run(database);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function request(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) {
  return app.request("http://127.0.0.1" + path, {
    method, headers: { "content-type": "application/json", origin: "http://127.0.0.1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function fake(stream: LlmProvider["stream"], baseUrl: URL | null = null): LlmProvider {
  return { name: baseUrl ? "remote" : "fake", model: "recorded", baseUrl, stream };
}

const suggestion = (value: string, quote: string, pageNumber: number) => ({ value, evidence: [{ quote, pageNumber }] });
const stored = (text: string, quote: string, pageNumber: number) =>
  ({ text, pageNumber, status: "ai_suggested", evidence: [{ quote, pageNumber }] });

it("keeps only suggestions supported on the cited page, and only the quotes that are there", () => {
  const response = summaryReply({
    studyDesign: { value: "Retrospective cohort study", evidence: [
      { quote: "retrospective cohort study", pageNumber: 1 }, { quote: "an invented passage", pageNumber: 1 },
    ] },
    adjustment: suggestion("Cox regression", second, 1),
    cohort: suggestion("31 participants", first, 3),
    outcome: { value: "No evidence given", evidence: [] },
    inventedField: suggestion("31 participants", first, 1),
  });
  expect(verifySummarySuggestions(response, ["studyDesign", "adjustment", "cohort", "outcome"], evidence))
    .toEqual({ studyDesign: stored("Retrospective cohort study", "retrospective cohort study", 1) });
});

it("points out numbers that the quotes do not contain", () => {
  const elsewhere = { pageNumber: 2, text: "AtheroGene enrolled 3413 people. Evidence was self-reported." };
  const pages = [{ pageNumber: 1, text: "HR (95% CI) = 0.37 (0.18\u20130.74) for the 3rd vs. 1st tertile among 12 292 participants, of whom 1,250 died." }, elsewhere];
  const check = (value: string) => verifySummarySuggestions(summaryReply({ effect: suggestion(value, pages[0].text, 1) }), ["effect"], pages).effect?.warning;
  expect(check("3rd versus 1st tertile: HR 0.37 (95% CI, 0.18-0.74); 12,292 participants and 1250 deaths")).toBeUndefined();
  expect(check("HR 0.73 (95% CI, 0.18-0.74)")).toBe("Not found anywhere in the paper: 0.73. Check before confirming.");
  expect(check("HR 0.37 in 12,929 participants")).toMatch(/12929/);
  expect(check("HR 0.37 among 3413 people")).toBe("In the paper, but not in the quotes below: 3413. Check before confirming.");
  expect(check("HR 0.370 in model 2, tertile 3")).toBeUndefined();
});

it("reads the list form that Claude is held to", () => {
  const field = { key: "outcome", notReported: false, value: "31 participants", evidence: [{ quote: first, pageNumber: 1 }] };
  const reply = JSON.stringify({ fields: [field, { key: "competingRisks", notReported: true, value: "", evidence: [] }] });
  const fields = verifySummarySuggestions(reply, ["outcome", "competingRisks"], evidence);
  expect(fields).toMatchObject({ outcome: { text: "31 participants" }, competingRisks: { text: "Not reported" } });
});

it("checks saved suggestions again without changing their text or confirmed values", () => withDb(async ({ db }) => {
  const id = seed(db);
  const stale = { ...stored("31 participants", first, 1), status: "ai_suggested" as const, warning: "Not found anywhere in the paper: 31. Check before confirming." };
  const kept = { text: "999 people", pageNumber: 1, status: "confirmed" as const, evidence: stale.evidence };
  savePaperSummary(db, id, 2, { population: kept });
  saveSummarySuggestions(db, id, { sampleSize: stale, effect: { ...stale, text: "HR 7.77", warning: undefined } }, ["sampleSize", "effect"]);
  recheckSummaries(db);
  const { fields } = readPaperSummary(db, id);
  expect(fields.sampleSize).toEqual(stored("31 participants", first, 1));
  expect(fields.effect).toMatchObject({ text: "HR 7.77", warning: expect.stringContaining("7.77") });
  expect(fields.population).toMatchObject({ text: "999 people", status: "confirmed" });
}));

it("rejoins words split by line breaks without joining real compounds", () => {
  const pages = [{ pageNumber: 1, text: "The evi-\ndence was self-\nreported. Other evidence agreed." }];
  const { limitations } = verifySummarySuggestions(summaryReply({ limitations: suggestion("Self-report", "The evi-dence was self-reported.", 1) }), ["limitations"], pages);
  expect(limitations?.evidence).toEqual([{ quote: "The evidence was self-reported.", pageNumber: 1 }]);
});

it("reports an absent method as a claim to check", () => {
  const { competingRisks } = verifySummarySuggestions(summaryReply({ competingRisks: { notReported: true } }), ["competingRisks"], evidence);
  expect(competingRisks).toMatchObject({ text: "Not reported", pageNumber: null, status: "ai_suggested", evidence: [] });
  expect(competingRisks?.warning).toMatch(/no mention/);
});

it("replaces unconfirmed suggestions, keeps confirmed values with their quotes, and never suggests relevance", () =>
  withDb(async ({ db, dataDirectory }) => {
    const id = seed(db);
    let reply = {};
    const stream = vi.fn<LlmProvider["stream"]>(async function* () { yield { type: "text", text: summaryReply(reply) }; });
    const app = createApp(db, dataDirectory, { getProvider: () => fake(stream) });
    const suggest = async () => paperSummarySchema.parse(await (await request(app, "POST", summaryPath(id) + "/suggest")).json()).fields;
    reply = { studyDesign: suggestion("Cohort", first, 1), sampleSize: suggestion("31 people", first, 1), relevance: suggestion("Guess", first, 1) };
    expect(Object.keys(await suggest())).toEqual(["studyDesign", "sampleSize"]);
    await request(app, "PUT", summaryPath(id), { fields: { studyDesign: confirmed("Retrospective cohort", 1) } });
    reply = { studyDesign: suggestion("Changed", first, 1), sampleSize: suggestion("31 participants", first, 1) };
    expect(await suggest()).toEqual({
      studyDesign: { ...confirmed("Retrospective cohort", 1), evidence: [{ quote: first, pageNumber: 1 }] },
      sampleSize: stored("31 participants", first, 1),
    });
    reply = {};
    expect(await suggest()).toHaveProperty("sampleSize.text", "31 participants");
  }));

it("suggests unconfirmed fields using both pages, stores usage, and exposes only confirmed fields to drafting", () =>
  withDb(async ({ db, dataDirectory }) => {
    const id = seed(db);
    const stream = vi.fn<LlmProvider["stream"]>(async function* () {
      yield {
        type: "text",
        text: summaryReply({
          studyDesign: suggestion("retrospective cohort study", first, 1),
          sampleSize: suggestion("31 participants", first, 1),
          adjustment: suggestion("Cox regression", second, 2),
        }),
      };
      yield { type: "usage", inputTokens: 42, outputTokens: 21 };
    });
    const app = createApp(db, dataDirectory, { getProvider: () => fake(stream) });
    expect(paperSummarySchema.parse(await (await request(app, "GET", summaryPath(id))).json()).fields).toEqual({});
    const updated = await request(app, "PUT", summaryPath(id), { fields: { sampleSize: confirmed("Reviewed count", 1) } });
    expect(updated.status).toBe(200);
    const generated = await request(app, "POST", summaryPath(id) + "/suggest");
    expect(generated.status).toBe(200);
    const { fields } = paperSummarySchema.parse(await generated.json());
    expect(fields).toEqual({
      sampleSize: confirmed("Reviewed count", 1),
      studyDesign: stored("retrospective cohort study", first, 1),
      adjustment: stored("Cox regression", second, 2),
    });
    const prompt = stream.mock.calls[0][0].prompt;
    expect(prompt.startsWith("TASK: PAPER_SUMMARY")).toBe(true);
    expect(prompt).toContain("[p.1]\n" + first);
    expect(prompt).toContain("[p.2]\n" + second);
    expect(prompt.split("\n").find((line) => line.startsWith("Requested fields:"))).not.toContain("sampleSize");
    expect(readConfirmedSummary(db, id)).toEqual({ sampleSize: "Reviewed count" });

    await request(app, "PUT", summaryPath(id), { fields: { ...fields, studyDesign: confirmed("retrospective cohort study", 1) } });
    expect(readConfirmedSummary(db, id)).toEqual({ sampleSize: "Reviewed count", studyDesign: "retrospective cohort study" });
    const settings = await request(app, "GET", "/api/ai/settings");
    expect(await settings.json()).toMatchObject({ usedTokens: 63, estimated: false });
  }));

it("blocks disabled, nonlocal, scanned and over-budget requests before invoking AI", () =>
  withDb(async ({ db, dataDirectory }) => {
    const disabled = seed(db, "no_ai");
    const local = seed(db, "local_only");
    const scan = seed(db, "cloud_ok", false);
    const permitted = seed(db, "cloud_ok");
    const stream = vi.fn<LlmProvider["stream"]>();
    const provider = vi.fn(() => fake(stream, new URL("https://remote.example/v1")));
    const app = createApp(db, dataDirectory, { getProvider: provider });
    expect((await request(app, "POST", summaryPath(disabled) + "/suggest")).status).toBe(403);
    expect(provider).not.toHaveBeenCalled();
    expect((await request(app, "POST", summaryPath(local) + "/suggest")).status).toBe(403);
    expect((await request(app, "POST", summaryPath(scan) + "/suggest")).status).toBe(422);
    setLimits(db, { monthlyCap: 1 });
    expect((await request(app, "POST", summaryPath(permitted) + "/suggest")).status).toBe(429);
    expect(stream).not.toHaveBeenCalled();
  }));

it("preserves a confirmation made while generation is in progress and refuses user-created model states", () =>
  withDb(async ({ db, dataDirectory }) => {
    const id = seed(db);
    let started!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const waiting = new Promise<void>((resolve) => { resume = resolve; });
    const provider = fake(async function* () {
      started();
      await waiting;
      yield { type: "text", text: summaryReply({
        studyDesign: suggestion("retrospective cohort study", first, 1),
      }) };
    });
    const app = createApp(db, dataDirectory, { getProvider: () => provider });
    expect((await request(app, "PUT", summaryPath(id), { fields: {
      studyDesign: { text: "invented", pageNumber: 1, status: "ai_suggested" },
    } })).status).toBe(400);
    expect((await request(app, "PUT", summaryPath(id), { fields: { studyDesign: confirmed("Wrong page", 3) } })).status)
      .toBe(400);

    const running = request(app, "POST", summaryPath(id) + "/suggest");
    await entered;
    await request(app, "PUT", summaryPath(id), { fields: { studyDesign: confirmed("Reviewed design", 1) } });
    resume();
    const saved = paperSummarySchema.parse(await (await running).json());
    expect(saved.fields.studyDesign).toEqual(confirmed("Reviewed design", 1));
  }));
