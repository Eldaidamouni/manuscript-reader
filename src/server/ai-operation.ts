import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { LlmProviderError, type LlmProvider } from './adapters/llm'
import { costMicros, type CachedTokens } from './ai-prices'
import { estimateInputTokens, interruptedOutputTokens } from './ai-policy'
import { AiBudgetError, reserveBudget } from './ai-store'
import type { ReaderDatabase } from './database'
import { aiOperations } from './schema'

type TokenUsage = { inputTokens: number; outputTokens: number } & CachedTokens

export { AiBudgetError }

/** A task's output allowance when it names none, under the provider's ceiling (16,000 for a saved Claude key since 0.2.16). */
export const defaultOutputTokens = 8192

export async function runAiOperation(
  db: ReaderDatabase,
  provider: LlmProvider,
  options: {
    task: string
    paperId?: string
    system: string
    prompt: string
    /** Sources that stay the same between calls, which a provider may cache. */
    context?: string
    maxOutputTokens?: number
    effort?: 'low'
    schema?: Record<string, unknown>
    signal?: AbortSignal
    authorize?: () => void
  },
) {
  const { task, system, prompt, signal, authorize } = options
  const providerLimit = provider.maxOutputTokens ?? 2048
  const maxOutputTokens = Math.min(providerLimit, options.maxOutputTokens ?? defaultOutputTokens)
  const inputTokens = estimateInputTokens(prompt + (options.context ?? ''), system)
  const id = ulid()
  db.transaction((tx) => {
    const now = new Date()
    const budget = reserveBudget(tx, provider, inputTokens, maxOutputTokens, now)
    tx.insert(aiOperations).values({
      ...budget, id, task, provider: provider.name, model: provider.model, paperId: options.paperId,
      estimated: true, createdAt: now, updatedAt: now,
    }).run()
  }, { behavior: 'immediate' })

  const settle = ({ inputTokens, outputTokens, ...cached }: TokenUsage, estimated: boolean) => {
    db.update(aiOperations).set({ inputTokens, outputTokens, costMicros: costMicros(provider, inputTokens, outputTokens, cached), estimated, updatedAt: new Date() })
      .where(eq(aiOperations.id, id)).run()
  }
  try {
    signal?.throwIfAborted()
    authorize?.()
  } catch (error) {
    settle({ inputTokens: 0, outputTokens: 0 }, false)
    throw error
  }

  let text = ''
  let reported: TokenUsage | undefined
  let partial = false
  try {
    for await (const event of provider.stream({ system, prompt, context: options.context, signal, maxOutputTokens, effort: options.effort, schema: options.schema })) {
      if (event.type === 'usage') {
        if (Number.isSafeInteger(event.inputTokens) && event.inputTokens >= 0 &&
            Number.isSafeInteger(event.outputTokens) && event.outputTokens >= 0) {
          partial = event.partial ?? false
          reported = {
            inputTokens: event.inputTokens, outputTokens: event.outputTokens,
            cacheWriteTokens: event.cacheWriteTokens, cacheReadTokens: event.cacheReadTokens,
          }
        }
      } else {
        text += event.text
        if (text.length > 500_000) throw new Error('AI output exceeded the response size limit.')
      }
    }
    if (!text.trim()) throw new Error('AI returned no output.')
  } catch (error) {
    if (reported && partial) settle({ ...reported, outputTokens: interruptedOutputTokens(reported.outputTokens, text) }, true)
    else if (reported) settle(reported, false)
    else if (error instanceof LlmProviderError && !error.billable) settle({ inputTokens: 0, outputTokens: 0 }, false)
    throw error
  }

  if (partial) reported = undefined
  settle(reported ?? { inputTokens, outputTokens: Buffer.byteLength(text) }, !reported)
  return text.trim()
}
