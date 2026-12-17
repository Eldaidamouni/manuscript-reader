import { z } from "zod";
import { endpointFor, parseEvent, providerEvents } from "./stream";
import { LlmProviderError, outputLimit, type LlmProvider, type LlmUsage, type RemoteLlmConfig } from "./types";

const chunkSchema = z.object({
  choices: z.array(z.object({
    delta: z.object({ content: z.string().nullish() }).optional(),
    finish_reason: z.string().nullish(),
  })).optional(),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
  }).nullish(),
  error: z.unknown().optional(),
});

interface OpenAiRequestOptions {
  tokenField: "max_tokens" | "max_completion_tokens";
  systemRole: "system" | "developer";
}

export function openAiCompatible(config: RemoteLlmConfig, options: OpenAiRequestOptions): LlmProvider {
  const endpoint = endpointFor(config.baseUrl, "chat/completions");
  const headers = new Headers({ accept: "text/event-stream", "content-type": "application/json" });
  if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);

  return {
    name: "openai_compatible",
    model: config.model,
    get baseUrl() { return new URL(config.baseUrl); },
    maxOutputTokens: config.maxOutputTokens,
    async *stream(input) {
      const events = providerEvents(endpoint, headers, {
        model: config.model,
        messages: [
          { role: options.systemRole, content: input.context ? `${input.system}\n\n${input.context}` : input.system },
          ...(input.history ?? []).flatMap(({ question, answer }) => [
            { role: "user", content: question }, { role: "assistant", content: answer },
          ]),
          { role: "user", content: input.prompt },
        ],
        stream: true,
        stream_options: { include_usage: true },
        [options.tokenField]: outputLimit(input, config.maxOutputTokens),
      }, config.timeoutMs, input.signal, config.retryDelayMs);
      let usage: LlmUsage | undefined;
      let finished = false;
      for await (const message of events) {
        if (message.data === "[DONE]" && message.event !== "error") {
          finished = true;
          break;
        }
        const chunk = parseEvent(message, chunkSchema);
        if (chunk.error != null) throw new LlmProviderError();
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) yield { type: "text", text: choice.delta.content };
        if (choice?.finish_reason) finished = true;
        if (chunk.usage) {
          usage = { type: "usage", inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
        }
      }
      if (!finished) throw new LlmProviderError("The AI provider ended the response early.");
      if (usage) yield usage;
    },
  };
}
