import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app";
import { openDatabase } from "../../src/server/database";
import { pages, papers } from "../../src/server/schema";
import { createLibraryArchive } from "../../src/server/storage-archive";

const ncbiKey = "0123456789abcdef0123456789abcdef0a1b";
const paperId = "01K00000000000000000000000";
let directory: string;
let library: ReturnType<typeof openDatabase>;
let services: Server;
let received: { url: string; body: string; authorization?: string }[];
let pubmedStatus: number;
let modelsAnswer: { status: number; body: string };
let origin: string;

const json = (method: string, body: object): RequestInit => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const app = () => createApp(library.db, directory);
const get = async (path: string) => (await app().request(path)).json();
const count = () => app().request("/api/literature/count", json("POST", { query: "heart failure" }));
const lookup = () => app().request("/api/references/resolve", json("POST", { source: "doi", identifier: "10.1000/example" }));
const ask = async () => (await app().request(`/api/papers/${paperId}/ask`, json("POST", { question: "What?", scope: "paper" }))).text();
const openAiStream = [
  { choices: [{ delta: { content: "A supported answer [p.1]." } }] },
  { choices: [{ delta: {}, finish_reason: "stop" }] },
  { choices: [], usage: { prompt_tokens: 500, completion_tokens: 20 } },
].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";

beforeEach(async () => {
  for (const name of [
    "LLM_PROVIDER", "LLM_MODEL", "LLM_API_KEY", "LLM_BASE_URL", "NCBI_API_KEY", "NCBI_EMAIL", "CROSSREF_EMAIL",
    "LITERATURE_PROVIDER", "REFERENCES_PROVIDER", "READER_GATEWAY_SECRET", "READER_CREDENTIAL_KEY", "UNPAYWALL_EMAIL",
  ]) vi.stubEnv(name, "");
  directory = await mkdtemp(join(tmpdir(), "reader-services-"));
  library = openDatabase(directory);
  const now = new Date();
  library.db.insert(papers).values({
    id: paperId, title: "Fixture paper", authors: [], readStatus: "queued", aiPolicy: "local_only",
    hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run();
  library.db.insert(pages).values({
    id: "01K00000000000000000000001", paperId, pageNumber: 1, text: "A supported answer.", createdAt: now, updatedAt: now,
  }).run();
  received = [];
  pubmedStatus = 200;
  modelsAnswer = { status: 200, body: JSON.stringify({ object: "list", data: [{ id: "llama3.2" }, { id: "qwen3:8b" }] }) };
  services = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const url = request.url ?? "";
    received.push({ url, body: Buffer.concat(chunks).toString(), authorization: request.headers.authorization });
    if (url.startsWith("/eutils/")) {
      response.writeHead(pubmedStatus, { "content-type": "application/json" })
        .end(pubmedStatus === 200 ? JSON.stringify({ esearchresult: { count: "42", idlist: [] } }) : '{"error":"API key invalid"}');
    } else if (url.startsWith("/crossref/")) {
      response.writeHead(404).end();
    } else if (url === "/v1/models") {
      response.writeHead(modelsAnswer.status, { "content-type": "application/json" }).end(modelsAnswer.body);
    } else if (url === "/v1/chat/completions") {
      response.writeHead(200, { "content-type": "text/event-stream" }).end(openAiStream);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => services.listen(0, "127.0.0.1", resolve));
  const address = services.address();
  if (!address || typeof address === "string") throw new Error("No address");
  origin = `http://127.0.0.1:${address.port}`;
  vi.stubEnv("NCBI_EMAIL", "reader@example.test");
  vi.stubEnv("NCBI_BASE_URL", `${origin}/eutils/`);
  vi.stubEnv("CROSSREF_BASE_URL", `${origin}/crossref/`);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  services.closeAllConnections();
  await new Promise((resolve) => services.close(resolve));
  library.close();
  await rm(directory, { recursive: true, force: true });
});

const sentKey = () => new URLSearchParams(received.filter(({ url }) => url.startsWith("/eutils/")).at(-1)?.body).get("api_key");
const sentMailto = () => new URL(received.filter(({ url }) => url.startsWith("/crossref/")).at(-1)?.url ?? "", origin).searchParams.get("mailto");

describe("NCBI API key", () => {
  it("is used for PubMed but never shown, logged, or archived", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const saved = await app().request("/api/contact/ncbi-key", json("PUT", { apiKey: ` ${ncbiKey} ` }));
    expect(saved.status).toBe(200);
    const visible = await saved.text() + JSON.stringify(await get("/api/contact/services")) + JSON.stringify(await get("/api/contact"))
      + JSON.stringify(await get("/api/ai/settings")) + JSON.stringify(await get("/api/storage"));
    expect(visible).not.toContain(ncbiKey);
    expect(visible).not.toContain(ncbiKey.slice(-4));
    expect(await get("/api/contact/services")).toMatchObject({ ncbiKey: { source: "saved" } });

    expect(await (await count()).json()).toMatchObject({ count: 42 });
    expect(sentKey()).toBe(ncbiKey);
    expect(received.every(({ url }) => !url.includes(ncbiKey))).toBe(true);

    const file = join(directory, "ncbi-api-key.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(ncbiKey);
    library.db.$client.pragma("wal_checkpoint(TRUNCATE)");
    expect((await readFile(join(directory, "library.sqlite"))).includes(ncbiKey)).toBe(false);
    const archive = await createLibraryArchive(library.db.$client, directory);
    expect(gunzipSync(await readFile(archive.path)).includes(ncbiKey)).toBe(false);
    await archive.cleanup();
  });

  it("replaces the key in .env until it is removed", async () => {
    vi.stubEnv("NCBI_API_KEY", "fedcba9876543210fedcba9876543210ffff");
    expect(await get("/api/contact/services")).toMatchObject({ ncbiKey: { source: "environment" } });
    await count();
    expect(sentKey()).toBe("fedcba9876543210fedcba9876543210ffff");

    await app().request("/api/contact/ncbi-key", json("PUT", { apiKey: ncbiKey }));
    await count();
    expect(sentKey()).toBe(ncbiKey);

    const removed = await app().request("/api/contact/ncbi-key", json("PUT", { apiKey: null }));
    expect(await removed.json()).toMatchObject({ ncbiKey: { source: "environment" } });
    await count();
    expect(sentKey()).toBe("fedcba9876543210fedcba9876543210ffff");
    expect(await readdir(directory)).not.toContain("ncbi-api-key.json");
  });

  it("sends no key when none is set", async () => {
    expect(await get("/api/contact/services")).toMatchObject({ ncbiKey: { source: null } });
    await count();
    expect(sentKey()).toBeNull();
  });

  it.each(["", "short", "has spaces in the middle of it 1234", "x".repeat(200), "ünïcödé0123456789abcdef"])("refuses the malformed key %j", async (apiKey) => {
    const response = await app().request("/api/contact/ncbi-key", json("PUT", { apiKey }));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(apiKey || "\u0000");
    expect(await readdir(directory)).not.toContain("ncbi-api-key.json");
  });

  it("says that NCBI refused the key, without repeating it", async () => {
    await app().request("/api/contact/ncbi-key", json("PUT", { apiKey: ncbiKey }));
    pubmedStatus = 400;
    const response = await count();
    const text = await response.text();
    expect(response.status).toBe(502);
    expect(text).toMatch(/NCBI API key/);
    expect(text).toMatch(/Settings/);
    expect(text).not.toContain(ncbiKey);
  });

  it("is encrypted when Reader runs behind the shared sign-in", async () => {
    vi.stubEnv("READER_GATEWAY_SECRET", "gateway");
    vi.stubEnv("READER_CREDENTIAL_KEY", randomBytes(32).toString("base64"));
    expect((await app().request("/api/contact/ncbi-key", json("PUT", { apiKey: ncbiKey }))).status).toBe(200);
    expect((await readFile(join(directory, "ncbi-api-key.json"), "utf8")).includes(ncbiKey)).toBe(false);
    await count();
    expect(sentKey()).toBe(ncbiKey);
    // Another person's key cannot open it.
    vi.stubEnv("READER_CREDENTIAL_KEY", randomBytes(32).toString("base64"));
    expect(await get("/api/contact/services")).toMatchObject({ ncbiKey: { source: null } });
  });
});

describe("Crossref email", () => {
  it("is sent to Crossref, replaces .env, and gives way to it when removed", async () => {
    await lookup();
    expect(sentMailto()).toBeNull();
    vi.stubEnv("CROSSREF_EMAIL", "env@example.test");
    expect(await get("/api/contact/services")).toMatchObject({ crossref: { email: "env@example.test", source: "environment" } });

    const saved = await app().request("/api/contact/crossref", json("PUT", { email: "saved@example.test" }));
    expect(await saved.json()).toMatchObject({ crossref: { email: "saved@example.test", source: "saved" } });
    expect((await stat(join(directory, "crossref-email.json"))).mode & 0o777).toBe(0o600);
    await lookup();
    expect(sentMailto()).toBe("saved@example.test");

    await app().request("/api/contact/crossref", json("PUT", { email: null }));
    await lookup();
    expect(sentMailto()).toBe("env@example.test");
  });

  it("refuses an invalid email", async () => {
    const response = await app().request("/api/contact/crossref", json("PUT", { email: "not an email" }));
    expect(response.status).toBe(400);
    expect(await get("/api/contact/services")).toMatchObject({ crossref: { email: null, source: null } });
  });
});

describe("Local AI model", () => {
  const useModel = (baseUrl = `${origin}/v1`, model = "llama3.2") => app().request("/api/ai/local-model", json("PUT", { baseUrl, model }));

  it("answers a local-only paper through the model on this computer, at no cost", async () => {
    const saved = await useModel();
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      provider: "openai_compatible", model: "llama3.2", local: true,
      connection: { localModel: { baseUrl: `${origin}/v1`, model: "llama3.2" } },
    });
    expect((await stat(join(directory, "local-model.json"))).mode & 0o777).toBe(0o600);
    const answer = await ask();
    expect(answer).toContain("A supported answer");
    expect(answer).toContain('"costMicros":0');
    const request = JSON.parse(received.find(({ url }) => url === "/v1/chat/completions")?.body ?? "{}");
    expect(request.model).toBe("llama3.2");
    expect(request.max_tokens).toBe(8192);
  });

  it("is used instead of a saved Claude key, which returns when the local model is turned off", async () => {
    vi.stubEnv("READER_ANTHROPIC_URL", `${origin}/anthropic/v1`);
    await app().request("/api/ai/connection", json("PUT", { apiKey: "sk-ant-api03-fixture-key-ABCD", model: "claude-opus-5-5" }));
    await useModel();
    // Settings shows the saved Claude model, not the local one that is in use.
    expect(await get("/api/ai/settings")).toMatchObject({
      provider: "openai_compatible", model: "llama3.2", connection: { source: "saved", keyHint: "ABCD", claudeModel: "claude-opus-5-5" },
    });
    const off = await app().request("/api/ai/local-model", { method: "DELETE" });
    expect(await off.json()).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", local: false, connection: { localModel: null, claudeModel: "claude-opus-5-5" } });
    expect(await readdir(directory)).not.toContain("local-model.json");
  });

  it.each([
    "https://api.example.com/v1", "http://192.168.1.20:11434/v1", "http://user:secret@127.0.0.1:11434/v1",
    "file:///etc/passwd", "not an address",
  ])("refuses the address %s, which is not on this computer", async (baseUrl) => {
    const response = await useModel(baseUrl);
    expect(response.status).toBe(400);
    expect(await readdir(directory)).not.toContain("local-model.json");
  });

  it("ignores a saved file whose address was changed to another computer", async () => {
    await useModel();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(directory, "local-model.json"), JSON.stringify({ baseUrl: "https://api.example.com/v1", model: "x" }));
    expect(await get("/api/ai/settings")).toMatchObject({ provider: null, connection: { localModel: null } });
  });

  it("is refused behind the shared sign-in and when .env sets the provider", async () => {
    vi.stubEnv("READER_GATEWAY_SECRET", "gateway");
    expect((await useModel()).status).toBe(403);
    vi.stubEnv("READER_GATEWAY_SECRET", "");
    vi.stubEnv("LLM_PROVIDER", "fake");
    expect((await useModel()).status).toBe(409);
    expect(await get("/api/ai/settings")).toMatchObject({ provider: "fake", connection: { source: "environment", localModel: null } });
  });

  it("lists the models the address offers, and explains when nothing answers", async () => {
    const found = await app().request("/api/ai/local-model/test", json("POST", { baseUrl: `${origin}/v1` }));
    expect(await found.json()).toEqual({ models: ["llama3.2", "qwen3:8b"] });

    const nothing = await app().request("/api/ai/local-model/test", json("POST", { baseUrl: "http://127.0.0.1:1/v1" }));
    expect(nothing.status).toBe(502);
    expect(await nothing.text()).toMatch(/Nothing answered at this address/);

    modelsAnswer = { status: 200, body: "<html>not a model server</html>" };
    const wrong = await app().request("/api/ai/local-model/test", json("POST", { baseUrl: `${origin}/v1` }));
    expect(wrong.status).toBe(502);

    const away = await app().request("/api/ai/local-model/test", json("POST", { baseUrl: "https://api.example.com/v1" }));
    expect(away.status).toBe(400);
  });
});
