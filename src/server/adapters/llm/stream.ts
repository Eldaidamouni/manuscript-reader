import type { ZodType } from "zod";
import { LlmProviderError } from "./types";

interface SseMessage {
  event: string;
  data: string;
}

const maxSseEventLength = 1024 * 1024;

export function endpointFor(baseUrl: URL, path: string): URL {
  const endpoint = new URL(baseUrl);
  const basePath = endpoint.pathname.replace(/\/+$/, "") || "/v1";
  endpoint.pathname = `${basePath}/${path}`;
  return endpoint;
}

export function parseEvent<T>(message: SseMessage, schema: ZodType<T>): T {
  if (message.event === "error") throw new LlmProviderError();
  let raw: unknown;
  try {
    raw = JSON.parse(message.data);
  } catch {
    throw new LlmProviderError("The AI provider sent an invalid streaming response.");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new LlmProviderError("The AI provider sent an invalid streaming response.");
  return parsed.data;
}

async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let dataLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let lineEnd = buffer.search(/[\r\n]/);
      while (lineEnd >= 0 && (done || lineEnd !== buffer.length - 1 || buffer[lineEnd] !== "\r")) {
        const line = buffer.slice(0, lineEnd);
        const delimiter = buffer.slice(lineEnd, lineEnd + 2) === "\r\n" ? 2 : 1;
        buffer = buffer.slice(lineEnd + delimiter);
        if (!line) {
          if (data.length) yield { event, data: data.join("\n") };
          event = "";
          data = [];
          dataLength = 0;
        } else if (line[0] !== ":") {
          const separator = line.indexOf(":");
          const field = separator < 0 ? line : line.slice(0, separator);
          const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
          if (field === "event") event = value;
          if (field === "data") {
            dataLength += value.length + 1;
            if (dataLength > maxSseEventLength) throw new LlmProviderError();
            data.push(value);
          }
        }
        lineEnd = buffer.search(/[\r\n]/);
      }
      if (buffer.length > maxSseEventLength) throw new LlmProviderError();
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function rejectionMessage(response: Response): Promise<string> {
  // Read the reason only to classify it. Provider text can repeat private input, so it is never shown.
  const reason = (await response.text().catch(() => "")).slice(0, 10_000).toLowerCase();
  if (response.status === 402 || reason.includes("credit balance")) {
    return "Your AI provider account has no credit. Add credit with the provider, then try again.";
  }
  if (response.status === 401) return "The AI provider rejected the API key. Check it in Settings.";
  if (response.status === 403) return "This API key does not have permission to use the AI model.";
  if (response.status === 404) return "This AI model is not available to your API key. Choose another in Settings.";
  if (response.status === 413 || reason.includes("too long")) return "This text is too long for the AI model.";
  if (response.status === 429) return "The AI provider’s rate limit was reached. Wait a minute, then try again.";
  if (response.status === 529 || response.status === 503) return "The AI provider is busy. Try again shortly.";
  return `The AI provider returned HTTP ${response.status}.`;
}

/** Waits before asking again when a request never reached the provider, as multiples of the configured delay. */
const reconnectSteps = [1, 4, 10];

/** The error's own code, such as ECONNRESET or UND_ERR_SOCKET: no text, so nothing private, but enough to say what failed. */
function networkCode(error: unknown): string | null {
  for (let cause = error, depth = 0; cause && typeof cause === "object" && depth < 4; cause = (cause as { cause?: unknown }).cause, depth += 1) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
  }
  return null;
}

/** Without a code, the innermost cause's class name (SocketError, say), so the message still says what failed. */
function failureName(error: unknown): string | null {
  const code = networkCode(error);
  if (code) return code;
  let name: string | null = null;
  for (let cause = error, depth = 0; cause instanceof Error && depth < 4; cause = cause.cause, depth += 1) {
    if (/^[A-Za-z]{2,40}$/.test(cause.name) && cause.name !== "Error" && cause.name !== "TypeError") name = cause.name;
  }
  return name;
}

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The provider's streamed events. A request that never got an answer (a dropped or refused connection) did no billable
 * work, so it is sent again after a wait, three times at most, as the provider's own client does.
 */
export async function* providerEvents(
  endpoint: URL,
  headers: HeadersInit,
  body: object,
  timeoutMs: number,
  signal?: AbortSignal,
  retryDelayMs = 1_000,
): AsyncGenerator<SseMessage> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const payload = JSON.stringify(body);
  let answered = false;
  try {
    let response: Response | undefined;
    for (let attempt = 0; !response; attempt += 1) {
      try {
        response = await fetch(endpoint, { method: "POST", headers, body: payload, redirect: "error", signal: requestSignal });
      } catch (error) {
        // Only a network failure is worth a second try; a refused redirect, say, would fail the same way again.
        if (requestSignal.aborted || attempt >= reconnectSteps.length || !networkCode(error)) throw error;
        await wait(retryDelayMs * reconnectSteps[attempt], requestSignal);
        if (requestSignal.aborted) throw error;
      }
    }
    answered = true;
    if (!response.ok) throw new LlmProviderError(await rejectionMessage(response), { billable: false });
    if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
      await response.body?.cancel().catch(() => undefined);
      throw new LlmProviderError("The AI provider did not return a streaming response.");
    }
    yield* readEvents(response.body);
  } catch (error) {
    if (error instanceof LlmProviderError) throw error;
    if (signal?.aborted) throw new LlmProviderError("The AI request was canceled.");
    if (timeout.aborted) throw new LlmProviderError("The AI provider did not respond before the timeout.");
    if (!answered) {
      const name = failureName(error);
      throw new LlmProviderError(`Reader could not reach the AI provider${name ? ` (${name})` : ""}. Check your connection.`, { billable: false });
    }
    throw new LlmProviderError();
  }
}
