import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app";
import { openDatabase } from "../../src/server/database";
import { aiOperations, pages, papers } from "../../src/server/schema";
import { createLibraryArchive } from "../../src/server/storage-archive";

const key = "sk-ant-api03-fixture-secret-value-WXYZ";
const paperId = "01K00000000000000000000000";
let directory: string;
let library: ReturnType<typeof openDatabase>;
let anthropic: Server;
let reply: { status: number; type?: string; body: string };
let received: { url?: string; key?: unknown; body: string }[];

function stream(stopReason: string, text = "A supported answer [p.1].") {
  const event = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
  return [
    event("message_start", { message: { usage: { input_tokens: 1000, output_tokens: 1 } } }),
    event("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "" } }),
    event("content_block_delta", { index: 1, delta: { type: "text_delta", text } }),
    event("message_delta", { delta: { stop_reason: stopReason }, usage: { output_tokens: 200 } }),
    event("message_stop", {}),
  ].join("");
}

const json = (method: string, body: object): RequestInit => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const app = () => createApp(library.db, directory);
async function ask() {
  const response = await app().request(`/api/papers/${paperId}/ask`, json("POST", { question: "What?", scope: "paper" }));
  return response.text();
}
const usage = async () => (await app().request("/api/usage")).json();

beforeEach(async () => {
  for (const name of ["LLM_PROVIDER", "LLM_MODEL", "LLM_API_KEY"]) vi.stubEnv(name, "");
  directory = await mkdtemp(join(tmpdir(), "reader-connection-"));
  library = openDatabase(directory);
  const now = new Date();
  library.db.insert(papers).values({
    id: paperId, title: "Fixture paper", authors: [], readStatus: "queued", aiPolicy: "cloud_ok",
    hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run();
  library.db.insert(pages).values({
    id: "01K00000000000000000000001", paperId, pageNumber: 1, text: "A supported answer.", createdAt: now, updatedAt: now,
  }).run();
  received = [];
  reply = { status: 200, type: "text/event-stream", body: stream("end_turn") };
  anthropic = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ url: request.url, key: request.headers["x-api-key"], body: Buffer.concat(chunks).toString() });
    if (request.url?.startsWith("/v1/models")) {
      const valid = request.headers["x-api-key"] === key;
      response.writeHead(valid ? 200 : 401, { "content-type": "application/json" })
        .end(valid ? JSON.stringify({ data: [{ id: "claude-opus-5-5", type: "model" }], has_more: false }) : "{}");
      return;
    }
    response.writeHead(reply.status, { "content-type": reply.type ?? "application/json" }).end(reply.body);
  });
  await new Promise<void>((resolve) => anthropic.listen(0, "127.0.0.1", resolve));
  const address = anthropic.address();
  if (!address || typeof address === "string") throw new Error("No address");
  vi.stubEnv("READER_ANTHROPIC_URL", `http://127.0.0.1:${address.port}/v1`);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  anthropic.closeAllConnections();
  await new Promise((resolve) => anthropic.close(resolve));
  library.close();
  await rm(directory, { recursive: true, force: true });
});

const connect = (model = "claude-opus-5-5") => app().request("/api/ai/connection", json("PUT", { apiKey: key, model }));

describe("Claude connection", () => {
  it("keeps the key in a private file and out of responses, logs, SQLite, and archives", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const saved = await connect();
    expect(saved.status).toBe(200);
    const visible = await saved.text() + await (await app().request("/api/ai/settings")).text() + await ask()
      + JSON.stringify(await usage());
    expect(visible).not.toContain(key);
    expect(visible).toContain("WXYZ");
    expect((await stat(join(directory, "ai-credentials.json"))).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(key);

    library.db.$client.pragma("wal_checkpoint(TRUNCATE)");
    expect((await readFile(join(directory, "library.sqlite"))).includes(key)).toBe(false);
    const { gunzipSync } = await import("node:zlib");
    const archive = await createLibraryArchive(library.db.$client, directory);
    expect(gunzipSync(await readFile(archive.path)).includes(key)).toBe(false);
    await archive.cleanup();
    expect((await readdir(directory)).filter((name) => name.includes("credentials"))).toEqual(["ai-credentials.json"]);
  });

  it("tests a key without sending paper text, then applies and removes it without a restart", async () => {
    const good = await app().request("/api/ai/connection/test", json("POST", { apiKey: key }));
    expect(await good.json()).toEqual({ models: ["claude-opus-5-5"] });
    expect(received).toEqual([{ url: "/v1/models?limit=1000", key, body: "" }]);
    const bad = await app().request("/api/ai/connection/test", json("POST", { apiKey: "sk-ant-wrong" }));
    expect(bad.status).toBe(502);
    expect(await bad.text()).toMatch(/rejected the API key/);

    const reader = app();
    await reader.request("/api/ai/connection", json("PUT", { apiKey: key, model: "claude-opus-5-5" }));
    expect(await (await reader.request("/api/ai/settings")).json()).toMatchObject({ provider: "anthropic", connection: { source: "saved", keyHint: "WXYZ" } });
    await reader.request("/api/ai/connection", json("PUT", { model: "claude-sonnet-5-5" }));
    expect(await (await reader.request("/api/ai/settings")).json()).toMatchObject({ model: "claude-sonnet-5-5", connection: { keyHint: "WXYZ" } });
    await reader.request("/api/ai/connection", { method: "DELETE" });
    expect(await (await reader.request("/api/ai/settings")).json()).toMatchObject({ provider: null, connection: { source: null } });
  });

  it("never sends a local-only paper to Claude, even through a local address", async () => {
    await connect();
    await app().request(`/api/papers/${paperId}`, json("PATCH", { aiPolicy: "local_only" }));
    expect(await ask()).toMatch(/only an AI provider on localhost/);
    expect(received).toHaveLength(0);
  });

  it("reports a malformed request as the sender's error", async () => {
    const response = await app().request("/api/ai/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{bad" });
    expect(response.status).toBe(400);
  });

  it("gives the environment priority and refuses to replace it", async () => {
    vi.stubEnv("LLM_PROVIDER", "fake");
    expect((await connect()).status).toBe(409);
    expect(await (await app().request("/api/ai/settings")).json()).toMatchObject({ provider: "fake", connection: { source: "environment" } });
  });
});

describe("Claude usage", () => {
  it("leaves thinking room and records exact cost by feature, paper, model, and day", async () => {
    await connect();
    const answer = await ask();
    expect(answer).toContain('"costMicros":8000');
    // A chat answer keeps its 8,192 tokens and 8,192 of thinking, under the saved key's 16,000 ceiling.
    expect(JSON.parse(received.at(-1)?.body ?? "{}").max_tokens).toBe(16_384);
    expect(await usage()).toMatchObject({
      costMicros: 8000, unknownCostRequests: 0, inputTokens: 1000, outputTokens: 200, requests: 1,
      features: [{ key: "ask", costMicros: 8000, requests: 1 }],
      papers: [{ key: paperId, label: "Fixture paper", costMicros: 8000 }],
      models: [{ key: "claude-opus-5-5", costMicros: 8000 }],
      days: [{ costMicros: 8000 }],
    });
  });

  it("caches the paper and prices stored and reused text separately", async () => {
    await connect();
    const usageReply = (fields: object) => stream("end_turn").replace('"input_tokens":1000', JSON.stringify(fields).slice(1, -1));
    reply.body = usageReply({ input_tokens: 100, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 0 });
    // 100 x $4, 20,000 x $5 to store, and 200 x $20 per million.
    expect(await ask()).toContain('"costMicros":104400');
    const body = JSON.parse(received.at(-1)?.body ?? "{}");
    expect(body.messages[0].content[0]).toMatchObject({ text: expect.stringContaining("[p.1]"), cache_control: { type: "ephemeral" } });
    expect(body.messages[0].content[1].text).toContain("What?");
    reply.body = usageReply({ input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 20_000 });
    // 100 x $4, 20,000 x $0.20 to reuse, and 200 x $20 per million.
    expect(await ask()).toContain('"costMicros":8400');
    expect(await usage()).toMatchObject({ costMicros: 112_800, inputTokens: 40_200, requests: 2 });
  });

  it.each([
    [401, "{}", /rejected the API key/],
    [400, '{"error":{"message":"Your credit balance is too low to access the API."}}', /no credit/],
    [400, '{"error":{"message":"prompt is too long: private"}}', /too long/],
    [404, "{}", /model is not available/],
    [429, "{}", /rate limit/i],
    [529, "{}", /busy/],
  ])("explains HTTP %i and records no charge", async (status, body, message) => {
    await connect();
    reply = { status, body };
    const result = await ask();
    expect(result).toMatch(message);
    expect(result).not.toContain("private");
    expect(await usage()).toMatchObject({ costMicros: 0, requests: 0, inputTokens: 0, outputTokens: 0 });
  });

  it.each([["max_tokens", /cut off/], ["refusal", /declined/]])("explains a %s stop and keeps its cost", async (reason, message) => {
    await connect();
    reply.body = stream(reason);
    expect(await ask()).toMatch(message);
    expect(await usage()).toMatchObject({ costMicros: 8000, requests: 1 });
  });

  it("records nothing when Anthropic cannot be reached", async () => {
    await connect();
    vi.stubEnv("READER_ANTHROPIC_URL", "http://127.0.0.1:1/v1");
    expect(await ask()).toMatch(/could not reach the AI provider/);
    expect(await usage()).toMatchObject({ costMicros: 0, requests: 0 });
  });

  it("estimates an interrupted answer from the tokens already reported", async () => {
    await connect();
    reply.body = stream("end_turn").split("event: message_delta")[0];
    expect(await ask()).toMatch(/ended the response early/);
    const report = await usage();
    expect(report).toMatchObject({ inputTokens: 1000, requests: 1, estimated: true });
    expect(report.costMicros).toBeGreaterThanOrEqual(4000);
    expect(report.costMicros).toBeLessThan(6000);
  });

  it("enforces the dollar limit before contacting Anthropic", async () => {
    await connect();
    const saved = await app().request("/api/ai/settings", json("PATCH", { monthlyCostCapMicros: 10_000 }));
    expect(await saved.json()).toMatchObject({ monthlyCostCapMicros: 10_000, monthlyCap: null });
    expect(await ask()).toMatch(/monthly dollar limit/);
    expect(received).toHaveLength(0);
  });

  it("reports an unknown price instead of zero", async () => {
    const now = new Date();
    library.db.insert(aiOperations).values({
      id: "01K00000000000000000000009", task: "paper_summary", provider: "openai_compatible", model: "mystery",
      inputTokens: 10, outputTokens: 5, estimated: false, costMicros: null, paperId, createdAt: now, updatedAt: now,
    }).run();
    expect(await usage()).toMatchObject({ costMicros: 0, unknownCostRequests: 1, models: [{ key: "mystery", unknownCostRequests: 1 }] });
  });
});
