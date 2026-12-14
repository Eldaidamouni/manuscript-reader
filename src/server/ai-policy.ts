import type { AiPolicy } from '../shared/library'
import { isLocalProviderUrl, type LlmProvider } from './adapters/llm'

export function providerIsLocal(provider: LlmProvider) {
  // Claude runs at Anthropic even when a proxy on this computer relays the request.
  if (provider.name === 'anthropic') return false
  return isLocalProviderUrl(provider.baseUrl) || (provider.name === 'fake' && provider.baseUrl === null)
}

export function aiPolicyError(policy: AiPolicy, provider?: LlmProvider | null) {
  if (policy === 'no_ai') return 'AI is disabled for this paper.'
  if (policy === 'local_only' && provider && !providerIsLocal(provider)) {
    return 'This paper allows only an AI provider on localhost.'
  }
  return null
}

export function estimateInputTokens(prompt: string, system: string) {
  // Count UTF-8 bytes and framing overhead conservatively for unknown tokenizers.
  return Buffer.byteLength(prompt) + Buffer.byteLength(system) + 256
}

/** Replace a partial report with at least the text that arrived before an answer was interrupted. */
export function interruptedOutputTokens(reported: number, text: string) {
  return Math.max(reported, Math.ceil(text.length / 4))
}

export function normalizeSelection(value: string) {
  return value.normalize('NFKC').replace(/[\s\u00ad\u200b]+/g, '')
}
