import { z } from "zod";
import { endpointFor, rejectionMessage } from "./stream";
import { LlmProviderError } from "./types";

const modelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** Confirm a key by listing its models. This sends no library text and uses no tokens. */
export async function listAnthropicModels(baseUrl: URL, apiKey: string, signal?: AbortSignal): Promise<string[]> {
  const endpoint = endpointFor(baseUrl, "models");
  endpoint.searchParams.set("limit", "1000");
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetch(endpoint, {
      headers: { "x-api-key": apiKey, "anthropic-version": "2026-10-21" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new LlmProviderError("Reader could not reach Anthropic. Check your internet connection.", { billable: false });
  }
  if (!response.ok) throw new LlmProviderError(await rejectionMessage(response), { billable: false });
  const parsed = modelsSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new LlmProviderError("Anthropic sent an unexpected response.", { billable: false });
  return parsed.data.data.map(({ id }) => id);
}
