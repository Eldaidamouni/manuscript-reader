export interface LlmExchange {
  question: string;
  answer: string;
}

export interface LlmStreamInput {
  system: string;
  prompt: string;
  /** Source text that stays the same between questions. Providers may cache it. */
  context?: string;
  /** Earlier exchanges in this conversation, oldest first. */
  history?: LlmExchange[];
  signal?: AbortSignal;
  maxOutputTokens?: number;
  /** Ask for less deliberation on extraction tasks. Providers without this control ignore it. */
  effort?: "low";
  /** JSON Schema for the answer. Providers that cannot enforce it ignore it, so check the answer too. */
  schema?: Record<string, unknown>;
}

export interface LlmUsage {
  type: "usage";
  /** Reported at the start of an answer. A final report replaces it. */
  partial?: boolean;
  inputTokens: number;
  outputTokens: number;
  /** Shares of inputTokens that were stored for reuse or reused. */
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
}

export type LlmEvent = { type: "text"; text: string } | LlmUsage;

export interface LlmProvider {
  name: string;
  model: string;
  baseUrl: URL | null;
  maxOutputTokens?: number;
  /** Extra output the model may spend on thinking before its visible answer. */
  thinkingTokens?: number;
  /** True when the provider charges extra to store context for reuse. */
  cachesContext?: boolean;
  stream(input: LlmStreamInput): AsyncIterable<LlmEvent>;
}

export interface RemoteLlmConfig {
  baseUrl: URL;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
  thinkingTokens?: number;
  /** The first wait before sending a request again that never reached the provider. */
  retryDelayMs?: number;
}

export class LlmConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmConfigurationError";
  }
}

export class LlmProviderError extends Error {
  /** False when the provider rejected the request before doing billable work. */
  readonly billable: boolean;

  constructor(message = "The AI provider could not complete the request.", { billable = true } = {}) {
    super(message);
    this.name = "LlmProviderError";
    this.billable = billable;
  }
}

export function outputLimit(input: LlmStreamInput, configured: number): number {
  const requested = input.maxOutputTokens;
  if (requested === undefined) return configured;
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw new LlmProviderError("The AI request has an invalid output token limit.");
  }
  return Math.min(requested, configured);
}
