import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { ulid } from "ulid";
import { expect, it, vi } from "vitest";
import type { AiPolicy } from "../../src/shared/library";
import type { SummaryFields } from "../../src/shared/projects";
import { synthesisViewSchema } from "../../src/shared/synthesis";
import type { LlmProvider } from "../../src/server/adapters/llm";
import { claudeConfig } from "../../src/server/ai-prices";
import { createApp } from "../../src/server/app";
import { openDatabase, type ReaderDatabase } from "../../src/server/database";
import { draftEvidence, loadProject } from "../../src/server/project-store";
import { aiOperations, notes, pages, papers, paperSummaries, projectPapers, projects, projectSyntheses } from "../../src/server/schema";
import { projectStudyFacts } from "../../src/server/study-facts";
import { verifySynthesis } from "../../src/server/synthesis";

const origin = "http://127.0.0.1";
const migrationsFolder = new URL("../../drizzle", import.meta.url).pathname;
const pageText = "PAGE-TEXT-MARKER. This was a retrospective cohort study of 3,413 adults. The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD.";

const suggested = (text: string, quotes: string[], extra: Partial<NonNullable<SummaryFields["aim"]>> = {}) => ({
  text, status: "ai_suggested" as const, pageNumber: 1, evidence: quotes.map((quote) => ({ quote, pageNumber: 1 })), ...extra,
});
const notReported = { text: "Not reported", status: "ai_suggested" as const, pageNumber: null, evidence: [], warning: "Claude found no mention of this." };

type Seed = { author: string; year: number; aiPolicy?: AiPolicy; fields: SummaryFields };

function seedPaper(db: ReaderDatabase, { author, year, aiPolicy = "cloud_ok", fields }: Seed) {
  const id = ulid();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.insert(papers).values({
    id, title: `A paper by ${author}`, authors: [author], year, readStatus: "queued", aiPolicy,
    hasTextLayer: true, pageCount: 1, fileSha256: id, ...times,
  }).run();
  db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text: pageText, ...times }).run();
  db.insert(paperSummaries).values({ id: ulid(), paperId: id, fields, ...times }).run();
  return id;
}

function seedProject(db: ReaderDatabase, paperIds: string[], leftOut: string[] = []) {
  const id = ulid();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  db.insert(projects).values({ id, name: "Lp(a) review", cslStyle: "ama", ...times }).run();
  for (const paperId of paperIds) {
    db.insert(projectPapers).values({ id: ulid(), projectId: id, paperId, ...times, leftOutAt: leftOut.includes(paperId) ? new Date() : null }).run();
  }
  return id;
}

/** Four papers in the table and one left out: A and B may be sent, C has AI turned off, D is left out of the table. */
function seedReview(db: ReaderDatabase) {
  const a = seedPaper(db, { author: "Ann Able", year: 2020, fields: {
    studyDesign: suggested("Retrospective cohort study of 3,413 adults", ["a retrospective cohort study of 3,413 adults"]),
    effect: suggested("HR 1.42 (1.10-1.83) per SD", ["The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD"], { brief: "HR 1.42 per SD" }),
    comparator: { ...suggested("Lowest tertile REMOVED-VALUE", ["lowest tertile"]), status: "dismissed" },
    competingRisks: notReported,
    relevance: { text: "OWNER-OWN-JUDGMENT for my introduction", status: "confirmed", pageNumber: null },
  } });
  const b = seedPaper(db, { author: "Ben Baker", year: 2021, fields: {
    aim: { ...suggested("Whether lipoprotein(a) predicts stroke", ["lipoprotein(a) may predict stroke"]), pageNumber: null,
      evidence: [{ quote: "lipoprotein(a) may predict stroke", pageNumber: null }], source: "abstract", warning: "From the abstract only. Check against the full paper." },
    studyDesign: { text: "Prospective cohort study", status: "confirmed", pageNumber: 1, evidence: [{ quote: "a prospective cohort", pageNumber: 1 }] },
    effect: suggested("HR 1.65 (1.20-2.27) per SD", ["hazard ratio 1.65 (1.20-2.27)"]),
    cohort: { text: "Not in the abstract", status: "ai_suggested", pageNumber: null, evidence: [], source: "abstract", warning: "The abstract does not mention this." },
    competingRisks: notReported,
  } });
  const c = seedPaper(db, { author: "Cara Cole", year: 2022, aiPolicy: "no_ai", fields: {
    studyDesign: suggested("Retrospective cohort SECRET-NO-AI", ["retrospective cohort"]),
  } });
  const d = seedPaper(db, { author: "Dan Dove", year: 2023, fields: {
    studyDesign: suggested("Case-control LEFT-OUT-DESIGN", ["case-control"]),
  } });
  const projectId = seedProject(db, [a, b, c, d], [d]);
  return { a, b, c, d, projectId };
}

async function withApp(
  run: (tools: { db: ReaderDatabase; call: (method: string, path: string, body?: unknown) => Promise<Response> }) => Promise<void>,
  provider: () => LlmProvider | null = () => null,
) {
  const directory = await mkdtemp(join(tmpdir(), "reader-synthesis-test-"));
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
  yield { type: "usage", inputTokens: 900, outputTokens: 300 };
});
const view = async (response: Response) => {
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return synthesisViewSchema.parse(await response.json());
};
const comparisons = (db: ReaderDatabase) => db.select({ id: projectSyntheses.id }).from(projectSyntheses).all().length;
const texts = (items: { text: string }[] | undefined) => items?.map(({ text }) => text);

/** The scripted reply: two agreements and one difference that hold, and every kind of statement Reader must drop. */
function scriptedReply({ a, b, c, d }: { a: string; b: string; c: string; d: string }) {
  const both = (field: string) => [{ paperId: a, field }, { paperId: b, field }];
  return {
    overview: "The cohorts reported hazard ratios of 1.42 and 987654.",
    agree: [
      { text: "Both used a cohort design.", cites: both("studyDesign") },
      { text: "Higher lipoprotein(a) went with more events, with a hazard ratio of 1.42 per SD in one cohort.", cites: both("effect") },
      { text: "Both studied adults.", cites: [{ paperId: a, field: "studyDesign" }, { paperId: ulid(), field: "studyDesign" }] },
      { text: "Both enrolled 987654 adults.", cites: both("studyDesign") },
      { text: "The design and the result agree.", cites: [{ paperId: a, field: "studyDesign" }, { paperId: a, field: "effect" }] },
      { text: "Both compared with the lowest group.", cites: [{ paperId: a, field: "comparator" }, { paperId: b, field: "studyDesign" }] },
      { text: "Neither handled competing risks.", cites: both("competingRisks") },
      { text: "Both were retrospective.", cites: [{ paperId: a, field: "studyDesign" }, { paperId: c, field: "studyDesign" }] },
      { text: "Every paper is relevant.", cites: [] },
      { text: "Both drew on one data source.", cites: [{ paperId: a, field: "studyDesign" }, { paperId: b, field: "cohort" }] },
      { text: "Both were case-control studies.", cites: [{ paperId: a, field: "studyDesign" }, { paperId: d, field: "studyDesign" }] },
    ],
    differ: [
      { text: "The estimates differed in size.", reason: "One cohort was prospective and the other retrospective.", cites: both("effect") },
      { text: "One estimate was larger.", reason: "", cites: [{ paperId: b, field: "effect" }] },
      { text: "The estimates differed.", reason: "Follow-up lasted 987654 years in one cohort.", cites: both("effect") },
    ],
  };
}

it("keeps only statements that cite at least two papers that were sent, with every number in the values they cite", () => {
  let ids = { a: "", b: "", c: "", d: "" };
  const stream = replying(() => scriptedReply(ids));
  return withApp(async ({ db, call }) => {
    const { projectId, ...papersOf } = seedReview(db);
    ids = papersOf;
    const result = await view(await call("POST", `/api/projects/${projectId}/synthesis`));
    expect(stream).toHaveBeenCalledTimes(1);
    const comparison = result.comparison!;
    expect(texts(comparison.agree)).toEqual([
      "Both used a cohort design.",
      "Higher lipoprotein(a) went with more events, with a hazard ratio of 1.42 per SD in one cohort.",
    ]);
    expect(texts(comparison.differ)).toEqual(["The estimates differed in size."]);
    expect(comparison.differ[0].reason).toBe("One cohort was prospective and the other retrospective.");
    // Nine agreements, two differences and the overview could not be checked against the table.
    expect(comparison.overview).toBeNull();
    expect(comparison.dropped).toBe(12);
    expect(comparison.agree[0].cites).toEqual([
      { paperId: ids.a, field: "studyDesign", study: "Able 2020" }, { paperId: ids.b, field: "studyDesign", study: "Baker 2021" },
    ]);
    // Able's design is not checked yet; Baker's is.
    expect(comparison.agree[0]).toMatchObject({ checked: false, abstractOnly: false });
    expect(comparison.papers).toBe(2);
    expect(comparison.counts).toEqual({ checked: 1, unchecked: 4, abstract: 1 });
    expect(comparison.stale).toBe(false);
    expect(result.compare.skipped).toEqual([{ paperId: ids.c, study: "Cole 2022", reason: "AI is disabled for this paper." }]);
  }, () => cloud(stream));
});

it("sends only the values of papers it may send, with their quotes, and never page text, removed values or the reader's own judgment", () => {
  let ids = { a: "", b: "", c: "", d: "" };
  const stream = replying(() => scriptedReply(ids));
  return withApp(async ({ db, call }) => {
    const { projectId, ...papersOf } = seedReview(db);
    ids = papersOf;
    await view(await call("POST", `/api/projects/${projectId}/synthesis`));
    const [input] = stream.mock.calls[0];
    expect(input.prompt.startsWith("TASK: PROJECT_SYNTHESIS")).toBe(true);
    for (const absent of [ids.c, ids.d, "SECRET-NO-AI", "LEFT-OUT-DESIGN", "REMOVED-VALUE", "OWNER-OWN-JUDGMENT", "Not reported", "Not in the abstract",
      "PAGE-TEXT-MARKER", "[p.", "Able", "Baker"]) {
      expect(input.prompt).not.toContain(absent);
    }
    for (const present of [ids.a, ids.b, "Retrospective cohort study of 3,413 adults", "The hazard ratio was 1.42 (95% CI 1.10-1.83) per SD",
      "Whether lipoprotein(a) predicts stroke"]) {
      expect(input.prompt).toContain(present);
    }
    const cite = (input.schema as { properties: Record<string, { items: { properties: { cites: { items: { properties: Record<string, { enum: string[] }> } } } } }> })
      .properties.agree.items.properties.cites.items.properties;
    expect([...cite.paperId.enum].sort()).toEqual([ids.a, ids.b].sort());
    expect([...cite.field.enum].sort()).toEqual(["aim", "effect", "studyDesign"]);
    expect(input.maxOutputTokens).toBe(claudeConfig.tasks.project_synthesis.maxOutputTokens);
    expect(db.select({ task: aiOperations.task }).from(aiOperations).all()).toEqual([{ task: "project-synthesis" }]);
  }, () => cloud(stream));
});

it("shows each paper in one line and what papers do not report, without asking AI, and says when the table has changed", () => {
  let ids = { a: "", b: "", c: "", d: "" };
  const stream = replying(() => scriptedReply(ids));
  return withApp(async ({ db, call }) => {
    const { projectId, ...papersOf } = seedReview(db);
    ids = papersOf;
    const get = async () => view(await call("GET", `/api/projects/${projectId}/synthesis`));
    const before = await get();
    expect(stream).not.toHaveBeenCalled();
    expect(before.comparison).toBeNull();
    expect(before.capsules.map(({ study }) => study)).toEqual(["Able 2020", "Baker 2021", "Cole 2022"]);
    expect(before.capsules[0]).toMatchObject({ read: true, checked: false, abstractOnly: false, parts: [{ key: "effect", text: "HR 1.42 per SD" }] });
    expect(before.capsules[1]).toMatchObject({ read: true, checked: false, abstractOnly: true });
    expect(before.capsules[1].parts.map(({ key }) => key)).toEqual(["aim", "effect"]);
    // Cole has values, but none of the four in a line.
    expect(before.capsules[2]).toMatchObject({ read: true, parts: [] });
    // "Not in the abstract" is not a gap: the full paper may report it.
    expect(before.gaps).toEqual([{ key: "competingRisks", papers: [{ paperId: ids.a, study: "Able 2020" }, { paperId: ids.b, study: "Baker 2021" }] }]);
    expect(before.compare).toMatchObject({ papers: 2, blocked: null });
    expect(stream).not.toHaveBeenCalled();

    const compare = () => call("POST", `/api/projects/${projectId}/synthesis`);
    await compare();
    expect((await get()).comparison?.stale).toBe(false);
    // Checking a value does not make the comparison out of date, and its statements now read as checked.
    const confirm = (paperId: string, key: string, text: string) =>
      call("PUT", `/api/papers/${paperId}/summary`, { fields: { [key]: { text, status: "confirmed", pageNumber: 1 } } });
    expect((await confirm(ids.a, "studyDesign", "Retrospective cohort study of 3,413 adults")).status).toBe(200);
    const checked = await get();
    expect(checked.comparison?.stale).toBe(false);
    expect(checked.comparison?.agree[0]).toMatchObject({ checked: true });

    // Removing a value does.
    expect((await call("PUT", `/api/papers/${ids.a}/summary`, { fields: { effect: { text: "", status: "dismissed", pageNumber: 1 } } })).status).toBe(200);
    expect((await get()).comparison?.stale).toBe(true);
    await compare();
    expect((await get()).comparison?.stale).toBe(false);
    // So does an edit.
    expect((await confirm(ids.b, "effect", "HR 1.70 (1.20-2.27) per SD")).status).toBe(200);
    expect((await get()).comparison?.stale).toBe(true);
    await compare();
    expect((await get()).comparison?.stale).toBe(false);
    // And so does leaving a paper out of the table.
    expect((await call("PUT", `/api/projects/${projectId}/papers/${ids.c}`, { leftOut: true })).status).toBe(200);
    expect((await get()).comparison?.stale).toBe(true);
  }, () => cloud(stream));
});

it("leaves out papers that allow only a local AI, needs two papers, keeps one comparison, and removes a statement or the whole comparison", () => {
  let ids = { a: "", b: "", c: "", d: "" };
  const stream = replying(() => scriptedReply(ids));
  return withApp(async ({ db, call }) => {
    const { projectId, ...papersOf } = seedReview(db);
    ids = papersOf;
    const local = seedPaper(db, { author: "Lia Lund", year: 2019, aiPolicy: "local_only", fields: { studyDesign: suggested("Cohort LOCAL-ONLY", ["cohort"]) } });
    db.insert(projectPapers).values({ id: ulid(), projectId, paperId: local, createdAt: new Date(), updatedAt: new Date() }).run();
    const first = await view(await call("POST", `/api/projects/${projectId}/synthesis`));
    expect(stream.mock.calls[0][0].prompt).not.toContain("LOCAL-ONLY");
    expect(first.compare.skipped.map(({ study, reason }) => [study, reason])).toEqual([
      ["Cole 2022", "AI is disabled for this paper."], ["Lund 2019", "This paper allows only an AI provider on localhost."],
    ]);

    // A second comparison replaces the first.
    await view(await call("POST", `/api/projects/${projectId}/synthesis`));
    expect(comparisons(db)).toBe(1);

    const shown = (await view(await call("GET", `/api/projects/${projectId}/synthesis`))).comparison!;
    const removed = shown.agree[0].id;
    expect((await call("DELETE", `/api/projects/${projectId}/synthesis/items/${removed}`)).status).toBe(200);
    expect(texts((await view(await call("GET", `/api/projects/${projectId}/synthesis`))).comparison?.agree)).toEqual([shown.agree[1].text]);
    expect((await call("DELETE", `/api/projects/${projectId}/synthesis/items/${ulid()}`)).status).toBe(404);
    expect((await call("DELETE", `/api/projects/${projectId}/synthesis`)).status).toBe(204);
    expect((await view(await call("GET", `/api/projects/${projectId}/synthesis`))).comparison).toBeNull();

    // With one paper Claude may read, there is nothing to compare, and AI is not asked.
    const lonely = seedProject(db, [ids.a, ids.c]);
    const calls = stream.mock.calls.length;
    const refused = await call("POST", `/api/projects/${lonely}/synthesis`);
    expect(refused.status).toBe(422);
    expect(stream.mock.calls.length).toBe(calls);
    expect((await view(await call("GET", `/api/projects/${lonely}/synthesis`))).compare.blocked).toMatch(/at least 2 papers/);
  }, () => cloud(stream));
});

it("forgets the comparison with its project, and a project in Recently deleted has none to show", () => {
  let ids = { a: "", b: "", c: "", d: "" };
  const stream = replying(() => scriptedReply(ids));
  return withApp(async ({ db, call }) => {
    const { projectId, ...papersOf } = seedReview(db);
    ids = papersOf;
    await view(await call("POST", `/api/projects/${projectId}/synthesis`));
    expect((await call("DELETE", `/api/projects/${projectId}`)).status).toBe(204);
    expect((await call("GET", `/api/projects/${projectId}/synthesis`)).status).toBe(404);
    expect((await call("POST", `/api/projects/${projectId}/synthesis`)).status).toBe(404);
    expect(comparisons(db)).toBe(1);
    expect((await call("DELETE", `/api/deleted/projects/${projectId}`)).status).toBeLessThan(300);
    expect(comparisons(db)).toBe(0);
  }, () => cloud(stream));
});

it("drafting reads the same evidence with a comparison saved", () => {
  let ids = { a: "", b: "", c: "", d: "" };
  const stream = replying(() => scriptedReply(ids));
  return withApp(async ({ db, call }) => {
    const { projectId, ...papersOf } = seedReview(db);
    ids = papersOf;
    const noteId = ulid();
    db.insert(notes).values({ id: noteId, paperId: ids.a, bodyMd: "Lp(a) was linked to stroke.", noteType: "paper", createdAt: new Date(), updatedAt: new Date() }).run();
    const evidence = () => {
      const project = loadProject(db, projectId)!;
      return draftEvidence(db, project.papers, project.notes, [noteId]);
    };
    const before = evidence();
    await view(await call("POST", `/api/projects/${projectId}/synthesis`));
    expect(evidence()).toEqual(before);
    expect(projectStudyFacts(db, projectId).papers.map(({ paperId }) => paperId).sort()).toEqual([ids.a, ids.b, ids.c].sort());
  }, () => cloud(stream));
});

it("adds project_syntheses without changing a byte of the saved summaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "reader-m50-migration-"));
  try {
    const folder = join(root, "old-migrations");
    await cp(migrationsFolder, folder, { recursive: true });
    const journalPath = join(folder, "meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number; when: number }[] };
    const latest = Math.max(...journal.entries.map(({ when }) => when));
    journal.entries = journal.entries.filter(({ idx }) => idx <= 17);
    // The new migration runs after every earlier one.
    expect(latest).toBeGreaterThan(Math.max(...journal.entries.map(({ when }) => when)));
    await writeFile(journalPath, JSON.stringify(journal));
    const directory = join(root, "data");
    await mkdir(directory);
    const old = new Database(join(directory, "library.sqlite"));
    migrate(drizzle(old), { migrationsFolder: folder });
    const paperId = ulid();
    const stored = '{"studyDesign":{"text":"Cohort","status":"ai_suggested","pageNumber":1,"evidence":[{"quote":"cohort","pageNumber":1}],"brief":"Cohort"},"aim":{"text":"Lp(a)","status":"dismissed","pageNumber":null,"evidence":[{"quote":"Lp(a)","pageNumber":null}],"source":"abstract"}}';
    old.prepare("INSERT INTO papers (id,title,authors,read_status,ai_policy,has_text_layer,page_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(paperId, "Old paper", "[]", "queued", "cloud_ok", 1, 1, 1, 1);
    old.prepare("INSERT INTO paper_summaries (id,paper_id,fields,created_at,updated_at) VALUES (?,?,?,?,?)").run(ulid(), paperId, stored, 1, 1);
    old.close();

    const current = openDatabase(directory);
    try {
      const client = current.db.$client;
      expect(client.prepare("SELECT fields FROM paper_summaries").all()).toEqual([{ fields: stored }]);
      expect(client.prepare("SELECT count(*) AS count FROM project_syntheses").get()).toEqual({ count: 0 });
    } finally {
      current.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


it("drops a statement or an overview that leaves out a minus sign the cited values state", () => {
  const fact = (text: string) => ({ key: "effect" as const, text, status: "ai_suggested" as const, quotes: [`We found ${text}.`] });
  const sent = [
    { paperId: "a", study: "Able 2020", aiPolicy: "cloud_ok" as const, fields: { effect: fact("beta -1.5 per SD") } },
    { paperId: "b", study: "Baker 2021", aiPolicy: "cloud_ok" as const, fields: { effect: fact("Mean difference −0.12 (−0.20 to −0.04) mmol/L") } },
  ];
  const cites = [{ paperId: "a", field: "effect" }, { paperId: "b", field: "effect" }];
  const result = (overview: string, statements: string[], reasons: string[] = []) => verifySynthesis(JSON.stringify({
    overview,
    agree: statements.map((text) => ({ text, cites })),
    differ: reasons.map((reason) => ({ text: "The estimates differ.", reason, cites })),
  }), sent);
  const wrong = result("One cohort reported a beta of 1.5 per SD.", [
    "Both found a change, with a beta of 1.5 per SD in one.",
    "Both found a change, with a mean difference of 0.12 mmol/L in one.",
    "The mean difference was −0.12 (−0.20 to 0.04) mmol/L in one.",
  ], ["A beta of 1.5 came from a larger cohort."]);
  expect(wrong).toMatchObject({ overview: null, agree: [], differ: [], dropped: 5 });
  const right = result("One cohort reported a beta of −1.5 per SD.", [
    "Both found a change, with a beta of -1.5 per SD in one.",
    "The mean difference was −0.12 (−0.20 to −0.04) mmol/L in one.",
  ], ["A beta of −1.5 came from a larger cohort."]);
  expect(right.overview).toBe("One cohort reported a beta of −1.5 per SD.");
  expect(right.agree).toHaveLength(2);
  expect(right.differ).toHaveLength(1);
  expect(right.dropped).toBe(0);
  // A quote from a PDF can lose its minus sign, so only the values themselves can show a number without one.
  sent[0].fields.effect.quotes = ["We found beta 1.5 per SD."];
  expect(result("", ["Both found a change, with a beta of 1.5 per SD in one."])).toMatchObject({ agree: [], dropped: 1 });
});
