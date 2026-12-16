import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConfiguredProvider, type LlmProvider } from "../../src/server/adapters/llm";
import { createApp } from "../../src/server/app";
import { openDatabase } from "../../src/server/database";
import { manuscriptSchema, ownTextConsentSchema, projectSchema } from "../../src/shared/projects";

const origin = "http://127.0.0.1";
let directory: string;
let database: ReturnType<typeof openDatabase>;
let app: ReturnType<typeof createApp>;
/** The AI provider in use; a test can switch it or take it away. */
let provider: LlmProvider | null;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "reader-own-text-"));
  database = openDatabase(directory);
  provider = getConfiguredProvider({ LLM_PROVIDER: "fake" });
  app = createApp(database.db, directory, { getProvider: () => provider });
});
afterEach(async () => {
  vi.restoreAllMocks();
  database.close();
  await rm(directory, { recursive: true, force: true });
});

function request(method: "GET" | "POST" | "PUT", path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { "Content-Type": "application/json", Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
}

async function createProject(name: string) {
  return projectSchema.parse(await (await request("POST", "/api/projects", { name })).json());
}

const row = (id: string) => database.db.$client
  .prepare("SELECT own_text_ai AS allowed, own_text_ai_at AS at, own_text_ai_provider AS provider, updated_at AS updated FROM projects WHERE id = ?")
  .get(id) as { allowed: number; at: number | null; provider: string | null; updated: number };

describe("M58 consent for Claude to read the author's own text", () => {
  it("is off and unanswered at first, and an answer is stored with its time and provider", async () => {
    const project = await createProject("Heart study");
    const older = await createProject("Newer");
    const route = `/api/projects/${project.id}/own-text-consent`;
    const listed = async () => projectSchema.array().parse(await (await request("GET", "/api/projects")).json()).map(({ name }) => name);
    const before = await listed();
    const updated = row(project.id).updated;
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];

    expect(ownTextConsentSchema.parse(await (await request("GET", route)).json())).toEqual({ allowed: false, provider: "fake", answeredAt: null });

    const allowed = await request("PUT", route, { allow: true });
    expect(allowed.status).toBe(200);
    const answer = ownTextConsentSchema.parse(await allowed.json());
    expect(answer.allowed).toBe(true);
    expect(Number.isNaN(Date.parse(answer.answeredAt ?? ""))).toBe(false);
    expect(answer.provider).toBe("fake");
    expect(row(project.id)).toMatchObject({ allowed: 1, provider: "fake" });
    expect(row(project.id).at).toBe(Date.parse(answer.answeredAt ?? ""));
    expect(manuscriptSchema.parse(await (await request("GET", `/api/projects/${project.id}/manuscript`)).json()).ownTextAi).toBe(true);
    expect(row(older.id)).toMatchObject({ allowed: 0, at: null, provider: null });

    // A yes holds for the provider it was given to: with another provider in use it reads as no until asked again.
    provider = getConfiguredProvider({ LLM_PROVIDER: "anthropic", LLM_BASE_URL: "https://api.anthropic.invalid", LLM_API_KEY: "test-key-not-real", LLM_MODEL: "fixture-model" });
    expect(ownTextConsentSchema.parse(await (await request("GET", route)).json())).toMatchObject({ allowed: false, provider: "anthropic" });
    // The page's answer follows the same rule, never the stored flag alone.
    expect(manuscriptSchema.parse(await (await request("GET", `/api/projects/${project.id}/manuscript`)).json()).ownTextAi).toBe(false);
    provider = getConfiguredProvider({ LLM_PROVIDER: "fake" });
    expect(ownTextConsentSchema.parse(await (await request("GET", route)).json()).allowed).toBe(true);
    expect(manuscriptSchema.parse(await (await request("GET", `/api/projects/${project.id}/manuscript`)).json()).ownTextAi).toBe(true);

    const off = ownTextConsentSchema.parse(await (await request("PUT", route, { allow: false })).json());
    expect(off.allowed).toBe(false);
    expect(off.answeredAt).not.toBeNull();
    expect(row(project.id)).toMatchObject({ allowed: 0, provider: null });
    expect(manuscriptSchema.parse(await (await request("GET", `/api/projects/${project.id}/manuscript`)).json()).ownTextAi).toBe(false);

    // Answering does not move the project in the list.
    expect(await listed()).toEqual(before);
    expect(row(project.id).updated).toBe(updated);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("refuses anything but a yes or no, and an unknown project", async () => {
    const project = await createProject("Heart study");
    const route = `/api/projects/${project.id}/own-text-consent`;
    expect((await request("PUT", route, { allow: "yes" })).status).toBe(400);
    expect((await request("PUT", route, { allow: true, provider: "other" })).status).toBe(400);
    expect((await request("PUT", route, { allowed: true })).status).toBe(400);
    expect((await request("PUT", route, {})).status).toBe(400);
    expect(row(project.id)).toMatchObject({ allowed: 0, at: null, provider: null });
    expect((await request("GET", "/api/projects/01J00000000000000000000000/own-text-consent")).status).toBe(404);
    expect((await request("PUT", "/api/projects/01J00000000000000000000000/own-text-consent", { allow: true })).status).toBe(404);
    expect((await request("GET", "/api/projects/not-an-id/own-text-consent")).status).toBe(404);

    // With no AI provider set up there is nothing to allow; no is still kept.
    provider = null;
    const refused = await request("PUT", route, { allow: true });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "Set up Claude in Settings first." });
    expect(row(project.id)).toMatchObject({ allowed: 0, at: null, provider: null });
    expect(ownTextConsentSchema.parse(await (await request("PUT", route, { allow: false })).json())).toMatchObject({ allowed: false, provider: null });
  });
});
