import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it, vi } from "vitest";
import type { AiPolicy } from "../../src/shared/library";
import type { SummaryFields } from "../../src/shared/projects";
import { reviewViewSchema, type ReviewView } from "../../src/shared/review";
import { fakeLlm } from "../../src/server/adapters/llm/fake";
import { LlmProviderError, type LlmProvider, type LlmStreamInput } from "../../src/server/adapters/llm";
import { createApp } from "../../src/server/app";
import { setLimits } from "../../src/server/ai-store";
import { contextLimit } from "../../src/server/review";
import { openDatabase, type ReaderDatabase } from "../../src/server/database";
import { aiOperations, pages, papers, paperSummaries, projectPapers, projectReviews, projects } from "../../src/server/schema";

const origin = "http://127.0.0.1";
const migrationsFolder = new URL("../../drizzle", import.meta.url).pathname;
// Neutral words: cohorts of a cardiac marker.
const firstText = "Methods. This was a retrospective cohort study of 3,413 adults followed for heart failure. The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD.";
const secondText = "Results. In a registry of 2,100 patients, troponin predicted death (HR 1.21, 95% CI 1.05-1.40).";

const suggested = (text: string, quotes: string[]) => ({
  text, status: "ai_suggested" as const, pageNumber: 1, evidence: quotes.map((quote) => ({ quote, pageNumber: 1 })),
});
const notReported = { text: "Not reported", status: "ai_suggested" as const, pageNumber: null, evidence: [], warning: "Claude found no mention of this." };

type Seed = { author: string; year: number; text: string; aiPolicy?: AiPolicy; fields: SummaryFields };

function seedPaper(db: ReaderDatabase, { author, year, text, aiPolicy = "cloud_ok", fields }: Seed) {
  const id = ulid();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.insert(papers).values({
    id, title: `Cohort paper ${year}`, authors: [author], year, readStatus: "queued", aiPolicy,
    hasTextLayer: true, pageCount: 1, fileSha256: id, ...times,
  }).run();
  db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text, ...times }).run();
  db.insert(paperSummaries).values({ id: ulid(), paperId: id, fields, ...times }).run();
  return id;
}

/** A and B may be sent; C has AI turned off; D is left out of the table. */
function seed(db: ReaderDatabase) {
  const a = seedPaper(db, { author: "Ann Able", year: 2020, text: firstText, fields: {
    studyDesign: suggested("Retrospective cohort study of 3,413 adults", ["a retrospective cohort study of 3,413 adults"]),
    effect: suggested("HR 1.42 (1.10-1.83) per SD", ["The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD"]),
    competingRisks: notReported,
    relevance: { text: "OWNER-OWN-JUDGMENT for my introduction", status: "confirmed", pageNumber: null },
  } });
  const b = seedPaper(db, { author: "Ben Baker", year: 2021, text: secondText, fields: {
    studyDesign: suggested("Registry cohort", ["In a registry of 2,100 patients"]),
    competingRisks: notReported,
  } });
  const c = seedPaper(db, { author: "Cara Cole", year: 2022, text: "SECRET-NO-AI page text with 77 adults.", aiPolicy: "no_ai", fields: {
    studyDesign: suggested("Cohort SECRET-NO-AI", ["Cohort"]),
  } });
  const d = seedPaper(db, { author: "Dan Dove", year: 2023, text: "LEFT-OUT-PAGE text of 55 adults.", fields: {
    studyDesign: suggested("Case-control LEFT-OUT-DESIGN", ["Case-control"]),
  } });
  const projectId = ulid();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.insert(projects).values({ id: projectId, name: "Marker review", cslStyle: "ama", ...times }).run();
  for (const paperId of [a, b, c, d]) {
    db.insert(projectPapers).values({ id: ulid(), projectId, paperId, ...times, leftOutAt: paperId === d ? new Date() : null }).run();
  }
  return { a, b, c, d, projectId };
}

type Call = (method: string, path: string, body?: unknown) => Promise<Response>;

async function withApp(run: (tools: { db: ReaderDatabase; call: Call }) => Promise<void>, provider: () => LlmProvider | null) {
  const directory = await mkdtemp(join(tmpdir(), "reader-review-test-"));
  const { db, close } = openDatabase(directory);
  const app = createApp(db, directory, { getProvider: provider });
  const call: Call = async (method, path, body) => app.request(origin + path, {
    method, headers: { "content-type": "application/json", origin }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await run({ db, call });
  } finally {
    close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** The fake's replies, priced as Claude Opus so the button shows a price, with every request recorded. */
function recorded() {
  const fake = fakeLlm("fake-review", 16_000);
  const inputs: LlmStreamInput[] = [];
  const stream = vi.fn<LlmProvider["stream"]>((input) => {
    inputs.push(input);
    return fake.stream(input);
  });
  const provider: LlmProvider = { name: "anthropic", model: "claude-opus-5-5", baseUrl: new URL("https://api.anthropic.com"), maxOutputTokens: 16_000, cachesContext: true, stream };
  return { provider, stream, inputs };
}

/** A reply that is not JSON. */
const unreadable: LlmProvider["stream"] = async function* () {
  yield { type: "text", text: "not json" };
  yield { type: "usage", inputTokens: 10, outputTokens: 2 };
};

const view = async (response: Response): Promise<ReviewView> => {
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return reviewViewSchema.parse(await response.json());
};

async function finished(call: Call, projectId: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const current = await view(await call("GET", `/api/projects/${projectId}/review`));
    if (!current.progress.running) return current;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The review did not finish.");
}

const allSentences = (current: ReviewView) => [
  ...current.review?.bottomLine ?? [],
  ...current.review?.sections.flatMap(({ paragraphs }) => paragraphs.flat()) ?? [],
  ...current.review?.gaps ?? [],
];
const codesOf = (current: ReviewView) => allSentences(current).flatMap(({ issues }) => issues.map(({ code }) => code)).sort();

describe("M78 Review", () => {
  it("prices a review before it runs and names the papers left out for their AI access", async () => {
    const { provider, stream } = recorded();
    await withApp(async ({ db, call }) => {
      const { c, projectId } = seed(db);
      const before = await view(await call("GET", `/api/projects/${projectId}/review`));
      expect(before.review).toBeNull();
      expect(before.question).toBe("");
      expect(before.write.papers).toBe(2);
      expect(before.write.skipped.map(({ paperId }) => paperId)).toEqual([c]);
      expect(before.write.blocked).toBeNull();
      expect(before.write.costMicros).toBeGreaterThan(0);
      expect(before.progress).toMatchObject({ running: false, step: null, error: null });
      expect(before.reportingGaps).toEqual([{ key: "competingRisks", papers: expect.arrayContaining([expect.objectContaining({ study: "Able 2020" })]) }]);
      expect(stream).not.toHaveBeenCalled();
    }, () => provider);
  });

  it("writes a review in four steps, sends nothing it may not, and keeps every sentence with its problems", async () => {
    const { provider, inputs } = recorded();
    await withApp(async ({ db, call }) => {
      const { a, b, projectId } = seed(db);
      expect((await call("PUT", `/api/projects/${projectId}/review/question`, { question: "How does the marker relate to outcomes?" })).status).toBe(200);
      const started = await call("POST", `/api/projects/${projectId}/review`);
      expect(started.status).toBe(202);
      const done = await finished(call, projectId);
      expect(done.progress).toMatchObject({ running: false, error: null, done: 4, total: 4 });

      const prompts = inputs.map(({ prompt }) => prompt.split("\n", 1)[0]);
      expect(prompts).toEqual(["TASK: REVIEW_PLAN", "TASK: REVIEW_SECTION", "TASK: REVIEW_CRITIQUE", "TASK: REVIEW_SUMMARY"]);
      const sent = inputs.map(({ system, prompt, context }) => [system, prompt, context ?? ""].join("\n")).join("\n");
      for (const secret of ["SECRET-NO-AI", "LEFT-OUT", "OWNER-OWN-JUDGMENT", "Ann Able", "Ben Baker"]) expect(sent).not.toContain(secret);
      expect(sent).toContain("How does the marker relate to outcomes?");
      // The theme's sources are the same bytes for writing and the second reading, so they can be reused.
      expect(inputs[1].context).toBeTruthy();
      expect(inputs[2].context).toBe(inputs[1].context);
      expect(inputs[1].system).toBe(inputs[2].system);

      const review = done.review!;
      expect(review.papers).toBe(2);
      expect(review.stale).toBe(false);
      expect(review.sections).toHaveLength(1);
      expect(review.sections[0]).toMatchObject({ strength: "mixed", secondReading: true });
      expect(codesOf(done)).toEqual(["causal-wording", "no-quote", "number-not-found", "quote-not-found"]);
      const [clean] = review.sections[0].paragraphs[0];
      expect(clean.issues).toEqual([]);
      expect(clean.text).toContain(`[@${a}]`);
      expect(clean.cites[0]).toMatchObject({ paperId: a, quotes: [expect.objectContaining({ pageNumber: 1, found: true })] });
      expect(clean.concerns).toHaveLength(1);
      expect(review.bottomLine[0].issues).toEqual([]);
      expect(review.gaps[0]).toMatchObject({ cites: [], issues: [] });
      expect(done.studies).toMatchObject({ [a]: "Able 2020", [b]: "Baker 2021" });
      expect(db.select({ task: aiOperations.task }).from(aiOperations).all().map(({ task }) => task).sort())
        .toEqual(["review-critique", "review-plan", "review-section", "review-summary"]);
    }, () => provider);
  });

  it("refuses a second run while one is running, and needs two papers Claude may read", async () => {
    const { provider, stream } = recorded();
    await withApp(async ({ db, call }) => {
      const { projectId, b } = seed(db);
      // "slowly" makes each fake reply wait, so the first run is still going.
      await call("PUT", `/api/projects/${projectId}/review/question`, { question: "Answer slowly" });
      expect((await call("POST", `/api/projects/${projectId}/review`)).status).toBe(202);
      expect((await call("POST", `/api/projects/${projectId}/review`)).status).toBe(409);
      expect((await call("POST", `/api/projects/${projectId}/review/stop`)).status).toBe(200);
      const stopped = await finished(call, projectId);
      expect(stopped.review).toBeNull();
      expect(stopped.progress.error).toMatch(/stopped/i);

      db.update(projectPapers).set({ leftOutAt: new Date() }).where(eq(projectPapers.paperId, b)).run();
      stream.mockClear();
      const tooFew = await call("POST", `/api/projects/${projectId}/review`);
      expect(tooFew.status).toBe(422);
      expect(stream).not.toHaveBeenCalled();
    }, () => provider);
  });

  it("keeps the previous review when a later run stops or fails", async () => {
    const { provider, stream } = recorded();
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      await call("POST", `/api/projects/${projectId}/review`);
      const first = await finished(call, projectId);
      expect(first.review).not.toBeNull();

      // The plan fails twice (a retry included): nothing is saved and the first review stays.
      stream.mockImplementationOnce(unreadable).mockImplementationOnce(unreadable);
      expect((await call("POST", `/api/projects/${projectId}/review`)).status).toBe(202);
      const failed = await finished(call, projectId);
      expect(failed.progress.error).toBeTruthy();
      expect(failed.review?.createdAt).toBe(first.review?.createdAt);
      expect(allSentences(failed).map(({ id }) => id)).toEqual(allSentences(first).map(({ id }) => id));
    }, () => provider);
  });

  it("keeps a section's draft when only its second reading fails", async () => {
    const { provider, stream } = recorded();
    const real = stream.getMockImplementation()!;
    stream.mockImplementation((input) => input.prompt.startsWith("TASK: REVIEW_CRITIQUE")
      ? (async function* () { yield { type: "text" as const, text: "no json here" }; yield { type: "usage" as const, inputTokens: 5, outputTokens: 1 }; })()
      : real(input));
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      await call("POST", `/api/projects/${projectId}/review`);
      const done = await finished(call, projectId);
      expect(done.progress.error).toBeNull();
      expect(done.review?.sections[0].secondReading).toBe(false);
      expect(done.review?.sections[0].paragraphs.flat().every(({ concerns }) => concerns.length === 0)).toBe(true);
    }, () => provider);
  });

  it("keeps the question after Delete, says when the table changed, and goes with its project", async () => {
    const { provider } = recorded();
    await withApp(async ({ db, call }) => {
      const { a, projectId } = seed(db);
      await call("PUT", `/api/projects/${projectId}/review/question`, { question: "Which marker?" });
      await call("POST", `/api/projects/${projectId}/review`);
      expect((await finished(call, projectId)).review?.stale).toBe(false);

      const summary = db.select().from(paperSummaries).where(eq(paperSummaries.paperId, a)).get()!;
      db.update(paperSummaries).set({ fields: { ...summary.fields, effect: suggested("HR 1.50 per SD", ["The hazard ratio was 1.42"]) } })
        .where(eq(paperSummaries.paperId, a)).run();
      expect((await view(await call("GET", `/api/projects/${projectId}/review`))).review?.stale).toBe(true);

      expect((await call("DELETE", `/api/projects/${projectId}/review`)).status).toBe(204);
      const cleared = await view(await call("GET", `/api/projects/${projectId}/review`));
      expect(cleared.review).toBeNull();
      expect(cleared.question).toBe("Which marker?");

      db.delete(projects).where(eq(projects.id, projectId)).run();
      expect(db.select().from(projectReviews).all()).toEqual([]);
      expect((await call("GET", `/api/projects/${projectId}/review`)).status).toBe(404);
    }, () => provider);
  });

  it("tells Claude where a quote may come from and how long a section may be, and records how much of each paper it read", async () => {
    const { provider, inputs } = recorded();
    await withApp(async ({ db, call }) => {
      const { a, b, projectId } = seed(db);
      await call("POST", `/api/projects/${projectId}/review`);
      const done = await finished(call, projectId);
      expect(inputs[0].system).toContain("A quote must come from the study's supplied text, or be one of the quotes listed under a value, and never the value's own wording");
      expect(inputs[0].prompt).toContain("at most eight studies in a theme the role supports or contradicts");
      for (const input of [inputs[1], inputs[2]]) expect(input.prompt).toContain("at most two quotes per citation, each under 300 characters");
      expect(done.review?.sections[0].sources).toEqual([{ paperId: a, read: "whole" }, { paperId: b, read: "whole" }]);
    }, () => provider);
  });

  it("reads at most eight studies of a long theme, shortened to fit, and keeps every request under the limit", async () => {
    const { provider, inputs } = recorded();
    await withApp(async ({ db, call }) => {
      const sentence = "Results. In a cohort of 1,234 adults followed for heart failure the marker rose with age. ";
      const long = sentence.repeat(Math.ceil(50_000 / sentence.length)).slice(0, 50_000);
      const ids = Array.from({ length: 12 }, (_, index) => seedPaper(db, {
        author: `Writer${String.fromCharCode(65 + index)}`, year: 2000 + index, text: long,
        fields: { studyDesign: suggested("Prospective cohort", ["In a cohort of 1,234 adults"]) },
      }));
      const projectId = ulid();
      const times = { createdAt: new Date(), updatedAt: new Date() };
      db.insert(projects).values({ id: projectId, name: "Long theme", cslStyle: "ama", ...times }).run();
      for (const paperId of ids) db.insert(projectPapers).values({ id: ulid(), projectId, paperId, ...times }).run();

      await call("POST", `/api/projects/${projectId}/review`);
      const done = await finished(call, projectId);
      expect(done.progress.error).toBeNull();
      for (const { context } of inputs) if (context) expect(context.length).toBeLessThanOrEqual(contextLimit);
      const section = inputs.find(({ prompt }) => prompt.startsWith("TASK: REVIEW_SECTION"))!;
      const sources = JSON.parse(section.context!.slice("REVIEW SOURCES\n".length)) as { studies: { role: string; text?: string }[] };
      expect(sources.studies).toHaveLength(12);
      expect(sources.studies.filter(({ text }) => text !== undefined)).toHaveLength(8);
      expect(sources.studies.filter(({ role }) => role === "context")).toHaveLength(4);
      // A shortened text keeps its head and its tail.
      const shortened = sources.studies.find(({ text }) => text)!.text!;
      expect(shortened).toContain("\n[text cut]\n");
      expect(shortened.startsWith(`[p.1]\n${long.slice(0, 200)}`)).toBe(true);
      expect(shortened.endsWith(long.trim().slice(-200))).toBe(true);
      const read = done.review!.sections[0].sources;
      expect(read.map(({ paperId }) => paperId).sort()).toEqual([...ids].sort());
      expect(read.filter(({ read: kind }) => kind === "cut")).toHaveLength(8);
      expect(read.filter(({ read: kind }) => kind === "values")).toHaveLength(4);
    }, () => provider);
  });

  it("asks once more when a reply cannot be read or was cut off, and not a third time", async () => {
    const { provider, stream } = recorded();
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      stream.mockImplementationOnce(unreadable);
      await call("POST", `/api/projects/${projectId}/review`);
      const first = await finished(call, projectId);
      expect(first.progress.error).toBeNull();
      expect(first.review).not.toBeNull();
      expect(stream).toHaveBeenCalledTimes(5);
      expect(db.select({ task: aiOperations.task }).from(aiOperations).all().filter(({ task }) => task === "review-plan")).toHaveLength(2);

      stream.mockClear();
      stream.mockImplementationOnce(async function* () {
        yield* [];
        throw new LlmProviderError("The reply was cut off.");
      });
      await call("POST", `/api/projects/${projectId}/review`);
      expect((await finished(call, projectId)).progress.error).toBeNull();
      expect(stream).toHaveBeenCalledTimes(5);
    }, () => provider);
  });

  it("goes on from the plan and finished themes after a failure, without asking for them again", async () => {
    const { provider, stream } = recorded();
    const real = stream.getMockImplementation()!;
    const failing = (task: string) => stream.mockImplementation((input) => input.prompt.startsWith(task) ? unreadable(input) : real(input));
    const tasks = () => stream.mock.calls.map(([{ prompt }]) => prompt.split("\n", 1)[0]);
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      await call("PUT", `/api/projects/${projectId}/review/question`, { question: "How does the marker relate to outcomes?" });

      // The section fails twice: only the plan is done, so the next run starts at the section.
      failing("TASK: REVIEW_SECTION");
      await call("POST", `/api/projects/${projectId}/review`);
      const first = await finished(call, projectId);
      expect(first.progress.error).toMatch(/^Claude did not return a section Reader could read\. The previous review is kept\.$/);
      expect(first.review).toBeNull();

      // The summary fails twice: the theme is finished and kept, and the message says so.
      stream.mockClear();
      failing("TASK: REVIEW_SUMMARY");
      await call("POST", `/api/projects/${projectId}/review`);
      const second = await finished(call, projectId);
      expect(tasks()).toEqual(["TASK: REVIEW_SECTION", "TASK: REVIEW_CRITIQUE", "TASK: REVIEW_SUMMARY", "TASK: REVIEW_SUMMARY"]);
      expect(second.progress.error).toContain("The finished theme is kept: Write review goes on from there while Reader stays open.");
      expect(second.review).toBeNull();

      // Only the summary is asked for, and the saved review has the theme written before.
      stream.mockClear();
      stream.mockImplementation(real);
      await call("POST", `/api/projects/${projectId}/review`);
      const third = await finished(call, projectId);
      expect(third.progress).toMatchObject({ error: null, done: 4, total: 4 });
      expect(tasks()).toEqual(["TASK: REVIEW_SUMMARY"]);
      expect(third.review?.sections).toHaveLength(1);

      // Once saved, nothing is kept: the next run starts again from the plan.
      stream.mockClear();
      await call("POST", `/api/projects/${projectId}/review`);
      await finished(call, projectId);
      expect(tasks()[0]).toBe("TASK: REVIEW_PLAN");
    }, () => provider);
  });

  it("stops when the second reading never reaches Claude, and the next run writes that theme again", async () => {
    const { provider, stream } = recorded();
    const real = stream.getMockImplementation()!;
    const unreached: LlmProvider["stream"] = async function* () {
      yield* [];
      throw new LlmProviderError("Reader could not reach the AI provider (ECONNRESET). Check your connection.", { billable: false });
    };
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      stream.mockImplementation((input) => input.prompt.startsWith("TASK: REVIEW_CRITIQUE") ? unreached(input) : real(input));
      await call("POST", `/api/projects/${projectId}/review`);
      const failed = await finished(call, projectId);
      expect(failed.progress.error).toMatch(/^Reader could not reach the AI provider \(ECONNRESET\)\. Check your connection\. The previous review is kept\.$/);
      expect(failed.review).toBeNull();

      stream.mockClear();
      stream.mockImplementation(real);
      await call("POST", `/api/projects/${projectId}/review`);
      const done = await finished(call, projectId);
      expect(stream.mock.calls.map(([{ prompt }]) => prompt.split("\n", 1)[0])).toEqual(["TASK: REVIEW_SECTION", "TASK: REVIEW_CRITIQUE", "TASK: REVIEW_SUMMARY"]);
      expect(done.review?.sections[0].secondReading).toBe(true);
    }, () => provider);
  });

  it("starts again from the plan when the question changed since the failure", async () => {
    const { provider, stream } = recorded();
    const real = stream.getMockImplementation()!;
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      stream.mockImplementation((input) => input.prompt.startsWith("TASK: REVIEW_SUMMARY") ? unreadable(input) : real(input));
      await call("POST", `/api/projects/${projectId}/review`);
      expect((await finished(call, projectId)).progress.error).toContain("finished theme is kept");

      stream.mockClear();
      stream.mockImplementation(real);
      await call("PUT", `/api/projects/${projectId}/review/question`, { question: "A different question" });
      await call("POST", `/api/projects/${projectId}/review`);
      expect((await finished(call, projectId)).progress.error).toBeNull();
      expect(stream.mock.calls[0][0].prompt.split("\n", 1)[0]).toBe("TASK: REVIEW_PLAN");
    }, () => provider);
  });

  it("will not start a review that could cost more than is left of the month's dollar limit", async () => {
    const { provider, stream } = recorded();
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      setLimits(db, { monthlyCostCapMicros: 1_000 });
      const before = await view(await call("GET", `/api/projects/${projectId}/review`));
      expect(before.write.blocked).toMatch(/^This review could cost up to \$\d+\.\d\d, more than the \$0\.00 left in this month's limit\. Raise the limit in Settings, under AI and usage\.$/u);
      expect(before.write.costMicros).toBeGreaterThan(1_000);
      expect((await call("POST", `/api/projects/${projectId}/review`)).status).toBe(429);
      expect(stream).not.toHaveBeenCalled();
      setLimits(db, { monthlyCostCapMicros: null });
      expect((await view(await call("GET", `/api/projects/${projectId}/review`))).write.blocked).toBeNull();
    }, () => provider);
  });

  it("keeps the question a review answered when the question changes afterwards", async () => {
    const { provider } = recorded();
    await withApp(async ({ db, call }) => {
      const { projectId } = seed(db);
      await call("PUT", `/api/projects/${projectId}/review/question`, { question: "First question" });
      await call("POST", `/api/projects/${projectId}/review`);
      expect((await finished(call, projectId)).review?.question).toBe("First question");
      const changed = await view(await call("PUT", `/api/projects/${projectId}/review/question`, { question: "Second question" }));
      expect(changed.question).toBe("Second question");
      expect(changed.review?.question).toBe("First question");
    }, () => provider);
  });
});

it("adds project_reviews without changing the rows already saved", async () => {
  const root = await mkdtemp(join(tmpdir(), "reader-m78-migration-"));
  try {
    const folder = join(root, "old-migrations");
    await cp(migrationsFolder, folder, { recursive: true });
    const journalPath = join(folder, "meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number; when: number }[] };
    const latest = Math.max(...journal.entries.map(({ when }) => when));
    journal.entries = journal.entries.filter(({ idx }) => idx <= 23);
    expect(latest).toBeGreaterThan(Math.max(...journal.entries.map(({ when }) => when)));
    await writeFile(journalPath, JSON.stringify(journal));
    const directory = join(root, "data");
    await mkdir(directory);
    const old = new Database(join(directory, "library.sqlite"));
    migrate(drizzle(old), { migrationsFolder: folder });
    old.prepare("INSERT INTO projects (id,name,csl_style,created_at,updated_at) VALUES (?,?,?,?,?)").run("P1", "Old project", "ama", 1, 1);
    old.prepare("INSERT INTO project_syntheses (id,project_id,input_hash,paper_ids,content,removed,provider,model,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("S1", "P1", "h", "[]", "{}", "[]", "fake", "m", 1, 1);
    old.close();

    const current = openDatabase(directory);
    try {
      const client = current.db.$client;
      expect(client.prepare("SELECT id, name FROM projects").all()).toEqual([{ id: "P1", name: "Old project" }]);
      expect(client.prepare("SELECT count(*) AS count FROM project_syntheses").get()).toEqual({ count: 1 });
      expect(client.prepare("SELECT count(*) AS count FROM project_reviews").get()).toEqual({ count: 0 });
    } finally {
      current.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
