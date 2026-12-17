import { readFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { setImmediate } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getConfiguredProvider,
  isLocalProviderUrl,
  LlmConfigurationError,
  LlmProviderError,
  type LlmEvent,
  type LlmProvider,
  type LlmStreamInput,
} from "../../src/server/adapters/llm";

let origin: string;
const received: { path: string | undefined; headers: IncomingHttpHeaders; body: unknown }[] = [];

const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  received.push({ path: request.url, headers: request.headers, body: body ? JSON.parse(body) : null });

  if (request.url === "/redirect/chat/completions") {
    response.writeHead(307, { location: `${origin}/redirect-target` }).end();
    return;
  }
  if (request.url === "/timeout/chat/completions") return;
  // A connection the far side drops before answering: always, or only the first two times.
  if (request.url === "/drop-always/v1/messages" || (request.url === "/drop-twice/v1/messages" && received.length <= 2)) {
    request.socket.destroy();
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  if (request.url === "/bad/messages") {
    response.end('event: error\ndata: {"type":"error","error":{"message":"private upstream details"}}\n\n');
    return;
  }
  if (request.url === "/partial/chat/completions") {
    response.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    return;
  }

  const fixture = request.url?.endsWith("/v1/messages") ? "anthropic" : "openai";
  const recorded = await readFile(new URL(`../fixtures/llm/${fixture}.sse`, import.meta.url), "utf8");
  const bytes = Buffer.from(recorded.replaceAll("\n", "\r\n"));
  const splitPoints = [bytes.indexOf("\r") + 1, bytes.indexOf(Buffer.from("é")) + 1]
    .filter((point) => point > 0);
  let offset = 0;
  for (const point of splitPoints) {
    response.write(bytes.subarray(offset, point));
    offset = point;
    await setImmediate();
  }
  response.end(bytes.subarray(offset));
});

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The adapter test server did not bind.");
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});
beforeEach(() => { received.length = 0; });

function configured(overrides: NodeJS.ProcessEnv): LlmProvider {
  const provider = getConfiguredProvider({ LLM_PROVIDER: "openai_compatible", LLM_MODEL: "fixture-model", ...overrides });
  if (!provider) throw new Error("The test provider was not configured.");
  return provider;
}

const input: LlmStreamInput = { system: "System instruction", prompt: "User question" };
async function collect(provider: LlmProvider, request = input): Promise<LlmEvent[]> {
  const events: LlmEvent[] = [];
  for await (const event of provider.stream(request)) events.push(event);
  return events;
}

describe("recorded LLM streaming adapters", () => {
  it("uses a loopback-compatible request and emits OpenAI text and final usage", async () => {
    const provider = configured({ LLM_BASE_URL: origin, LLM_MAX_OUTPUT_TOKENS: "1000" });
    expect(isLocalProviderUrl(provider.baseUrl)).toBe(true);
    await expect(collect(provider, { ...input, maxOutputTokens: 144 })).resolves.toEqual([
      { type: "text", text: "A café " },
      { type: "text", text: "example." },
      { type: "usage", inputTokens: 21, outputTokens: 9 },
    ]);
    expect(received).toHaveLength(1);
    expect(received[0].path).toBe("/v1/chat/completions");
    expect(received[0].headers.authorization).toBeUndefined();
    expect(received[0].body).toEqual({
      model: "fixture-model",
      messages: [{ role: "system", content: input.system }, { role: "user", content: input.prompt }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 144,
    });
  });

  it("sends Anthropic auth and token limit and collects cumulative usage", async () => {
    const provider = configured({
      LLM_PROVIDER: "anthropic", LLM_BASE_URL: `${origin}/anthropic/v1/`,
      LLM_API_KEY: "anthropic-fixture-key", LLM_MAX_OUTPUT_TOKENS: "1000",
    });
    await expect(collect(provider, { ...input, maxOutputTokens: 3000 })).resolves.toEqual([
      expect.objectContaining({ type: "usage", partial: true }),
      { type: "text", text: "First " },
      { type: "text", text: "answer." },
      { type: "usage", inputTokens: 21, outputTokens: 7, cacheReadTokens: 4 },
    ]);
    expect(received[0].path).toBe("/anthropic/v1/messages");
    expect(received[0].headers["x-api-key"]).toBe("anthropic-fixture-key");
    expect(received[0].headers["anthropic-version"]).toBe("2026-10-21");
    expect(received[0].body).toEqual({
      model: "fixture-model", system: input.system,
      messages: [{ role: "user", content: input.prompt }], max_tokens: 1000, stream: true,
    });
  });

  it("sends the effort setting and the answer format only to models that accept it", async () => {
    for (const [model, expected] of [["claude-opus-5-5", { effort: "low", format: { type: "json_schema", schema: { type: "object" } } }], ["claude-haiku-4-5", undefined]] as const) {
      const provider = configured({
        LLM_PROVIDER: "anthropic", LLM_BASE_URL: `${origin}/anthropic/v1/`, LLM_API_KEY: "anthropic-fixture-key", LLM_MODEL: model,
      });
      await collect(provider, { ...input, effort: "low", schema: { type: "object" } });
      expect((received.at(-1)?.body as { output_config?: object }).output_config).toEqual(expected);
    }
  });

  it("supports the modern OpenAI token field, developer messages, and bearer authentication", async () => {
    const provider = configured({
      LLM_BASE_URL: `${origin}/v1`, LLM_API_KEY: "openai-fixture-key",
      LLM_OPENAI_TOKEN_FIELD: "max_completion_tokens",
      LLM_OPENAI_SYSTEM_ROLE: "developer",
    });
    await collect(provider);
    expect(received[0].headers.authorization).toBe("Bearer openai-fixture-key");
    expect(received[0].body).toMatchObject({
      max_completion_tokens: 2048,
      messages: [{ role: "developer", content: input.system }, { role: "user", content: input.prompt }],
    });
    expect(received[0].body).not.toHaveProperty("max_tokens");
  });

  it("rejects redirects without requesting the redirect target", async () => {
    const provider = configured({ LLM_BASE_URL: `${origin}/redirect` });
    await expect(collect(provider)).rejects.toBeInstanceOf(LlmProviderError);
    expect(received.map(({ path }) => path)).toEqual(["/redirect/chat/completions"]);
  });

  it("sanitizes upstream errors and rejects an interrupted completion", async () => {
    const anthropic = configured({ LLM_PROVIDER: "anthropic", LLM_BASE_URL: `${origin}/bad`, LLM_API_KEY: "fixture-key" });
    await expect(collect(anthropic)).rejects.toThrow("The AI provider could not complete the request.");
    const partial = configured({ LLM_BASE_URL: `${origin}/partial` });
    await expect(collect(partial)).rejects.toThrow("The AI provider ended the response early.");
  });

  it("sends a request again after a wait when the connection drops before any answer, three times at most", async () => {
    const anthropic = (path: string) => configured({
      LLM_PROVIDER: "anthropic", LLM_BASE_URL: `${origin}/${path}/v1/`, LLM_API_KEY: "fixture-key", LLM_RETRY_DELAY_MS: "5",
    });
    await expect(collect(anthropic("drop-twice"))).resolves.toContainEqual({ type: "text", text: "answer." });
    expect(received).toHaveLength(3);
    expect(new Set(received.map(({ body }) => JSON.stringify(body))).size).toBe(1);

    received.length = 0;
    const started = Date.now();
    // The message names the network error's code, never its text.
    await expect(collect(anthropic("drop-always"))).rejects.toThrow(/^Reader could not reach the AI provider \([A-Z_]+\)\. Check your connection\.$/);
    expect(received).toHaveLength(4);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5 * (1 + 4 + 10));

    // A stop during a wait ends it at once, without another request.
    received.length = 0;
    const stop = new AbortController();
    const slow = configured({ LLM_PROVIDER: "anthropic", LLM_BASE_URL: `${origin}/drop-always/v1/`, LLM_API_KEY: "fixture-key", LLM_RETRY_DELAY_MS: "60000" });
    const run = collect(slow, { ...input, signal: stop.signal });
    while (received.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    stop.abort();
    await expect(run).rejects.toThrow("The AI request was canceled.");
    expect(received).toHaveLength(1);
  });

  it("enforces request timeouts and does not call HTTP for an already aborted input", async () => {
    const provider = configured({ LLM_BASE_URL: `${origin}/timeout`, LLM_TIMEOUT_MS: "50" });
    await expect(collect(provider)).rejects.toThrow("The AI provider did not respond before the timeout.");
    const count = received.length;
    await expect(collect(provider, { ...input, signal: AbortSignal.abort() })).rejects.toThrow("The AI request was canceled.");
    expect(received).toHaveLength(count);
  });

  it("scripts grounded and fabricated fake responses without making any HTTP request", async () => {
    const fake = configured({ LLM_PROVIDER: "fake" });
    const prompt = "Question: What does it say?\n\n[p.1]\non long-term prognosis of elderly";
    const grounded = await collect(fake, { ...input, prompt });
    expect(grounded).toEqual([
      { type: "text", text: "The " },
      { type: "text", text: 'paper states "on long-term prognosis of elderly" [p.1].' },
      expect.objectContaining({ type: "usage" }),
    ]);
    expect((await collect(fake, { ...input, prompt: prompt.replace("What does it say?", "Show a fabricated quote") }))[1])
      .toMatchObject({ type: "text", text: 'paper states "purple bicycles predict cardiac survival" [p.1].' });
    expect(received).toHaveLength(0);
  });

  it("rejects ambiguous configurations, keeps configured secrets out of validation errors, and matches loopback exactly", () => {
    expect(getConfiguredProvider({})).toBeNull();
    expect(() => configured({ LLM_BASE_URL: "https://private-password@localhost/v1" }))
      .toThrow(LlmConfigurationError);
    expect(() => configured({ LLM_BASE_URL: origin, LLM_API_KEY: "private\npassword" }))
      .toThrow("LLM_API_KEY must contain printable ASCII characters without spaces.");
    expect(isLocalProviderUrl(new URL("http://[::1]:11434/v1"))).toBe(true);
    expect(isLocalProviderUrl(new URL("https://localhost.example/v1"))).toBe(false);
    expect(isLocalProviderUrl(new URL("https://user@localhost/v1"))).toBe(false);
  });
});
