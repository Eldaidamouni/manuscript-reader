import { readFileSync } from 'node:fs'
import { z } from 'zod'

import { maxRanked } from '../shared/literature'
import type { LlmProvider } from './adapters/llm'
import { isLocalProviderUrl } from './adapters/llm'

const rate = { input: z.number().nonnegative(), cacheRead: z.number().nonnegative(), output: z.number().nonnegative() }
const taskSchema = z.object({
  maxOutputTokens: z.number().int().positive(),
  effort: z.literal('low').optional(),
  expectedOutputTokens: z.number().int().positive(),
})
const configSchema = z.object({
  apiBaseUrl: z.url(),
  defaultModel: z.string(),
  checkedOn: z.string(),
  cacheWriteMultiplier: z.number().min(1),
  /** Limits for each AI task, and the output a read is priced at before it runs. */
  tasks: z.object({
    paper_summary: taskSchema,
    /** A paper without searchable text, read from its abstract. */
    paper_summary_abstract: taskSchema,
    /** Quotes for numbers a value states but its quotes do not hold, from the pages that print them (M76). */
    paper_quotes: taskSchema,
    /** Review (M78): plan the themes, write each, read each again, and sum up. */
    review_plan: taskSchema,
    review_section: taskSchema,
    review_critique: taskSchema,
    review_summary: taskSchema,
    /** Follow citations (M82): judge the cited papers' fit to a question from their titles and abstracts. */
    rank_citations: taskSchema,
  }),
  models: z.array(z.object({
    id: z.string(), name: z.string(), offered: z.boolean(), ...rate,
    longPrompt: z.object({ above: z.number().int().positive(), ...rate }).optional(),
  })),
})

export const claudeConfig = configSchema.parse(JSON.parse(
  readFileSync(new URL('../../config/model-prices.json', import.meta.url), 'utf8'),
))

export type CachedTokens = { cacheWriteTokens?: number; cacheReadTokens?: number }

/**
 * Cost in millionths of a dollar, or null when the model has no known price.
 * Cached tokens are part of inputTokens and replace the normal input price for their share.
 */
export function costMicros(
  provider: Pick<LlmProvider, 'name' | 'model' | 'baseUrl'>, inputTokens: number, outputTokens: number,
  { cacheWriteTokens = 0, cacheReadTokens = 0 }: CachedTokens = {},
) {
  if (inputTokens === 0 && outputTokens === 0) return 0
  if (provider.name === 'fake') return 0
  if (provider.name !== 'anthropic') return isLocalProviderUrl(provider.baseUrl) ? 0 : null
  const model = claudeConfig.models.find(({ id }) => id === provider.model)
  if (!model) return null
  const price = model.longPrompt && inputTokens > model.longPrompt.above ? model.longPrompt : model
  // A dollar per million tokens equals one micro-dollar per token.
  const uncached = Math.max(0, inputTokens - cacheWriteTokens - cacheReadTokens)
  return Math.round(uncached * price.input + cacheWriteTokens * price.input * claudeConfig.cacheWriteMultiplier
    + cacheReadTokens * price.cacheRead + outputTokens * price.output)
}

/** Likely cost of ranking. An abstract takes about 1,150 tokens, and the list and its reasons about 2,000. */
export function rankingCost(getProvider: () => LlmProvider | null, count: number) {
  try {
    const provider = getProvider()
    return provider && costMicros(provider, Math.min(count, maxRanked) * 1150 + 300, 2000)
  } catch {
    return null
  }
}

/** Likely cost of reading pasted citations (M68): about a token per four characters in, and 70 tokens a citation out. */
export function citationReadingCost(getProvider: () => LlmProvider | null, entries: string[]) {
  if (!entries.length) return 0
  try {
    const provider = getProvider()
    const characters = entries.reduce((sum, entry) => sum + entry.length + 8, 0)
    return provider && costMicros(provider, Math.ceil(characters / 4) + 400, entries.length * 70 + 100)
  } catch {
    return null
  }
}
