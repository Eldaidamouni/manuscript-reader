import { z } from "zod";
import { endpointFor } from "./stream";
import { LlmProviderError } from "./types";

const modelsSchema = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });

/** The models an OpenAI-compatible server on this computer offers, such as Ollama's. Sends no paper text. */
export async function listLocalModels(baseUrl: URL, signal?: AbortSignal): Promise<string[]> {
  const timeout = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await fetch(endpointFor(baseUrl, "models"), {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new LlmProviderError("Nothing answered at this address. Start Ollama or your model app, then try again.", { billable: false });
  }
  const parsed = modelsSchema.safeParse(response.ok ? await response.json().catch(() => undefined) : undefined);
  if (!parsed.success) {
    throw new LlmProviderError("Something answered at this address, but not with a list of models. Check the address, which for Ollama ends in /v1.", { billable: false });
  }
  return parsed.data.data.map(({ id }) => id);
}
