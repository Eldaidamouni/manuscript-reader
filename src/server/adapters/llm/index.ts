import { anthropic } from "./anthropic";
import { fakeLlm } from "./fake";
import { openAiCompatible } from "./openai-compatible";
import { LlmConfigurationError, type LlmProvider } from "./types";

export type { LlmEvent, LlmExchange, LlmProvider, LlmStreamInput, LlmUsage } from "./types";
export { LlmConfigurationError, LlmProviderError } from "./types";

export function isLocalProviderUrl(url: URL | null): boolean {
  return !!url && (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username && !url.password && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function positiveSetting(env: NodeJS.ProcessEnv, name: string, fallback: number, maximum: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new LlmConfigurationError(`${name} must be a positive integer no greater than ${maximum}.`);
  }
  return value;
}

function configuredUrl(raw: string | undefined): URL {
  let url: URL;
  try {
    url = new URL(raw?.trim() ?? "");
  } catch {
    throw new LlmConfigurationError("Set LLM_BASE_URL to the provider’s HTTP or HTTPS base URL.");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username || url.password || url.search || url.hash) {
    throw new LlmConfigurationError("LLM_BASE_URL must use HTTP or HTTPS without credentials, a query, or a fragment.");
  }
  return url;
}

export function getConfiguredProvider(env: NodeJS.ProcessEnv = process.env): LlmProvider | null {
  const provider = env.LLM_PROVIDER?.trim();
  if (!provider) return null;
  const maxOutputTokens = positiveSetting(env, "LLM_MAX_OUTPUT_TOKENS", 2048, 128_000);
  const model = env.LLM_MODEL?.trim();
  if (provider === "fake") return fakeLlm(model || "fixture", maxOutputTokens);
  if (provider !== "openai_compatible" && provider !== "anthropic") {
    throw new LlmConfigurationError("LLM_PROVIDER must be openai_compatible, anthropic, or fake.");
  }
  if (!model) throw new LlmConfigurationError("Set LLM_MODEL to the configured provider’s model name.");

  const baseUrl = configuredUrl(env.LLM_BASE_URL);
  const apiKey = env.LLM_API_KEY?.trim();
  if (apiKey && !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new LlmConfigurationError("LLM_API_KEY must contain printable ASCII characters without spaces.");
  }
  const timeoutMs = positiveSetting(env, "LLM_TIMEOUT_MS", 120_000, 600_000);
  const thinkingTokens = env.LLM_THINKING_TOKENS?.trim()
    ? positiveSetting(env, "LLM_THINKING_TOKENS", 1, 64_000) : undefined;
  const retryDelayMs = positiveSetting(env, "LLM_RETRY_DELAY_MS", 1_000, 60_000);
  const config = { baseUrl, apiKey, model, timeoutMs, maxOutputTokens, thinkingTokens, retryDelayMs };
  if (provider === "anthropic") {
    if (!apiKey) throw new LlmConfigurationError("Set LLM_API_KEY to use the Anthropic adapter.");
    return anthropic({ ...config, apiKey });
  }

  const tokenField = env.LLM_OPENAI_TOKEN_FIELD?.trim() ||
    (isLocalProviderUrl(baseUrl) ? "max_tokens" : "max_completion_tokens");
  if (tokenField !== "max_tokens" && tokenField !== "max_completion_tokens") {
    throw new LlmConfigurationError("LLM_OPENAI_TOKEN_FIELD must be max_tokens or max_completion_tokens.");
  }
  const systemRole = env.LLM_OPENAI_SYSTEM_ROLE?.trim() || "system";
  if (systemRole !== "system" && systemRole !== "developer") {
    throw new LlmConfigurationError("LLM_OPENAI_SYSTEM_ROLE must be system or developer.");
  }
  return openAiCompatible(config, { tokenField, systemRole });
}
