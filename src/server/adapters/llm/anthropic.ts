import { z } from "zod";
import { endpointFor, parseEvent, providerEvents } from "./stream";
import { LlmProviderError, outputLimit, type LlmProvider, type LlmStreamInput, type LlmUsage, type RemoteLlmConfig } from "./types";

const tokenCount = z.number().int().nonnegative().optional();
const usage = z.object({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  cache_creation_input_tokens: tokenCount,
  cache_read_input_tokens: tokenCount,
});
const eventTypeSchema = z.object({ type: z.string() }).passthrough();
const messageStartSchema = z.object({ message: z.object({ usage }) });
const messageDeltaSchema = z.object({ usage, delta: z.object({ stop_reason: z.string().nullish() }).optional() });
const textDeltaSchema = z.object({ delta: z.object({ type: z.string(), text: z.string().optional() }) });

// Older models reject the effort setting, and some of them a required answer format.
const outputModels = /^claude-(?:opus|sonnet|haiku|fable)-5(?:-|$)/;

function usageEvent(tokens: z.infer<typeof usage>): LlmUsage {
  return {
    type: "usage",
    inputTokens: (tokens.input_tokens ?? 0) + (tokens.cache_creation_input_tokens ?? 0) + (tokens.cache_read_input_tokens ?? 0),
    outputTokens: tokens.output_tokens ?? 0,
    ...(tokens.cache_creation_input_tokens ? { cacheWriteTokens: tokens.cache_creation_input_tokens } : {}),
    ...(tokens.cache_read_input_tokens ? { cacheReadTokens: tokens.cache_read_input_tokens } : {}),
  };
}

/** The unchanging source opens the conversation, so Anthropic can reuse it for the next question. */
function messages({ context, history = [], prompt }: LlmStreamInput) {
  const turns = [
    ...history.flatMap(({ question, answer }) => [{ role: "user", content: question }, { role: "assistant", content: answer }]),
    { role: "user", content: prompt },
  ];
  if (!context) return turns;
  const [first, ...rest] = turns;
  return [{ role: "user", content: [
    { type: "text", text: context, cache_control: { type: "ephemeral" } },
    { type: "text", text: first.content },
  ] }, ...rest];
}

export function anthropic(config: RemoteLlmConfig & { apiKey: string }): LlmProvider {
  const endpoint = endpointFor(config.baseUrl, "messages");
  const headers = {
    accept: "text/event-stream",
    "content-type": "application/json",
    "anthropic-version": "2026-10-21",
    "x-api-key": config.apiKey,
  };

  return {
    name: "anthropic",
    model: config.model,
    get baseUrl() { return new URL(config.baseUrl); },
    maxOutputTokens: config.maxOutputTokens,
    thinkingTokens: config.thinkingTokens,
    cachesContext: true,
    async *stream(input) {
      const events = providerEvents(endpoint, headers, {
        model: config.model,
        system: input.system,
        messages: messages(input),
        max_tokens: outputLimit(input, config.maxOutputTokens) + (config.thinkingTokens ?? 0),
        stream: true,
        ...((input.effort || input.schema) && outputModels.test(config.model) ? { output_config: {
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.schema ? { format: { type: "json_schema", schema: input.schema } } : {}),
        } } : {}),
      }, config.timeoutMs, input.signal, config.retryDelayMs);
      let tokens: z.infer<typeof usage> = {};
      let stopped = false;
      let stopReason: string | null | undefined;
      for await (const message of events) {
        const event = parseEvent(message, eventTypeSchema);
        switch (event.type) {
          case "message_start": {
            const initial = messageStartSchema.safeParse(event);
            if (!initial.success) throw new LlmProviderError("The AI provider sent an invalid streaming response.");
            tokens = initial.data.message.usage;
            if (tokens.input_tokens !== undefined) yield { ...usageEvent(tokens), partial: true };
            break;
          }
          case "content_block_delta": {
            const delta = textDeltaSchema.safeParse(event);
            if (!delta.success) throw new LlmProviderError("The AI provider sent an invalid streaming response.");
            if (delta.data.delta.type === "text_delta" && delta.data.delta.text) {
              yield { type: "text", text: delta.data.delta.text };
            }
            break;
          }
          case "message_delta": {
            const updated = messageDeltaSchema.safeParse(event);
            if (!updated.success) throw new LlmProviderError("The AI provider sent an invalid streaming response.");
            tokens = { ...tokens, ...updated.data.usage };
            stopReason = updated.data.delta?.stop_reason ?? stopReason;
            break;
          }
          case "error":
            throw new LlmProviderError();
          case "message_stop":
            stopped = true;
            break;
        }
        if (stopped) break;
      }
      if (!stopped) throw new LlmProviderError("The AI provider ended the response early.");
      if (tokens.input_tokens !== undefined && tokens.output_tokens !== undefined) {
        yield usageEvent(tokens);
      }
      if (stopReason === "refusal") {
        throw new LlmProviderError("Claude declined this request. Try rewording it or choose another model.");
      }
      if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded") {
        throw new LlmProviderError("The AI answer was cut off at its length limit. Try again, or ask for less at once.");
      }
    },
  };
}
