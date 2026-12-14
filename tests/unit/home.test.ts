import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { paperSchema, type Paper } from "../../src/shared/library";
import { papersInProgress } from "../../src/shared/home";
import { createApp } from "../../src/server/app";
import { openDatabase } from "../../src/server/database";

it("orders the papers that are being read", () => {
  const paper = (id: string, changes: Partial<Paper>) => ({ id, fileSha256: "x", readStatus: "queued", readingPosition: null, lastReadAt: null, ...changes }) as Paper;
  const ids = (papers: Paper[]) => papersInProgress(papers).map(({ id }) => id);
  expect(ids([
    paper("started", { readingPosition: 1.4 }), paper("never opened", {}), paper("page 6", { readingPosition: 6.2 }),
    paper("older", { lastReadAt: 10 }), paper("newest", { lastReadAt: 20, readingPosition: 1 }), paper("done", { lastReadAt: 30, readStatus: "done" }),
    paper("no file", { lastReadAt: 40, fileSha256: null }), paper("page 8", { readingPosition: 8 }),
  ])).toEqual(["newest", "older", "page 6", "page 8", "started"]);
});

it("records when a paper was opened and nothing else, and lists papers without a PDF", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reader-home-"));
  const database = openDatabase(directory);
  try {
    const app = createApp(database.db, directory);
    const origin = "http://127.0.0.1";
    const headers = { "Content-Type": "application/json", Origin: origin };
    const form = new FormData();
    form.set("file", new File([await readFile(new URL("../fixtures/cardiology.pdf", import.meta.url))], "cardiology.pdf", { type: "application/pdf" }));
    const paper = paperSchema.parse(await (await app.request(origin + "/api/papers/import", { method: "POST", headers: { Origin: origin }, body: form })).json());
    expect(paper.lastReadAt).toBeNull();
    const row = () => database.db.$client.prepare("SELECT * FROM papers WHERE id = ?").get(paper.id) as Record<string, unknown>;
    const before = row();
    await app.request(`${origin}/api/papers/${paper.id}`);
    expect(row()).toEqual(before);
    const started = Date.now();
    expect((await app.request(`${origin}/api/papers/${paper.id}/opened`, { method: "PUT", headers })).status).toBe(204);
    const after = row();
    expect(after).toEqual({ ...before, last_read_at: after.last_read_at });
    expect(after.last_read_at).toBeGreaterThanOrEqual(started);
    expect((await app.request(`${origin}/api/papers/01JZZZZZZZZZZZZZZZZZZZZZZZ/opened`, { method: "PUT", headers })).status).toBe(404);

    await app.request(origin + "/api/references", { method: "POST", headers, body: JSON.stringify({
      title: "Only a reference", authors: [], journal: null, year: 2020, doi: null, pmid: null, pmcid: null, abstract: null,
    }) });
    const titles = async (query: string) => paperSchema.array().parse(await (await app.request(`${origin}/api/papers?${query}`)).json()).map(({ title }) => title);
    expect(await titles("pdf=none")).toEqual(["Only a reference"]);
    expect(await titles("")).toHaveLength(2);
    expect((await app.request(`${origin}/api/papers?pdf=maybe`)).status).toBe(400);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
